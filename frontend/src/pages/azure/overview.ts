import type { AzureSource } from './useAzureSources';
import type { requestSheet } from './Estimate';
import type { AzureVM } from '../../azure';
import { sessionGeneration } from '../../storage.ts';
import { candidates, idlePrice, type IdleVM } from './optimization.ts';
import { grantStatus, money } from './costSummary.ts';
import { typeExpired } from './quotaCache.ts';

function add(amounts: Map<string, number>, currency: string, amount: number) {
  amounts.set(currency, (amounts.get(currency) ?? 0) + amount);
}

export function formatAmounts(amounts: Map<string, number>) {
  return [...amounts].map(([currency, value]) => money(value, currency)).join(' · ') || '—';
}

function snapshot(source: AzureSource) {
  const { vm, idle, costs, plan } = source.lists;
  const list = vm.get(), scan = idle.get(), bill = costs.get(), type = plan.get();
  const report = bill.data;
  const kind = type.data?.kind ?? report?.kind;
  const grant = kind === 'student' ? report?.grant : undefined;
  const credit = grant && grantStatus(grant).remaining;
  const amounts = new Map<string, number>();
  for (const row of report?.rows ?? []) add(amounts, row.currency, row.cost);

  const inventory = !list.stale ? list.data : undefined;
  const checked = !scan.stale && !scan.error ? scan.data : undefined;
  const issues = checked?.errors;
  const preferScan = checked && !issues?.vm && !issues?.power && !issues?.unknown &&
    (!inventory || (scan.updatedAt ?? 0) > (list.updatedAt ?? 0));
  // A more recent idle scan can recover power states. Only carry addresses and
  // traffic across for the same VM identity, never for a recreated VM.
  const prior = new Map(inventory?.vms.map(v => [v.vm_id, v]));
  const machines: (IdleVM & Partial<AzureVM>)[] | undefined = preferScan ? checked.machines.map(v => {
    const match = v.vm_id ? prior.get(v.vm_id) : undefined;
    return { ...match, ...v };
  }) : inventory?.vms;
  const running = machines && !list.error && (preferScan || !inventory?.partial) &&
    machines.every(v => v.state && v.state !== 'unknown')
      ? machines.filter(v => v.state === 'running').length : undefined;
  const idleItems = checked ? candidates(checked) : [];
  const idleCount = checked && !list.error && !Object.keys(checked.errors).length
    ? idleItems.length : undefined;
  const error = !!(list.error || scan.error || bill.error || type.error || inventory?.partial ||
    inventory?.subscription_unavailable || (issues && Object.keys(issues).length) ||
    (list.stale && list.data) || (scan.stale && scan.data));
  return {
    source, running, machines, idleItems, idleCount, amounts, error, kind, grant, report,
    inventoryTime: preferScan ? scan.updatedAt : inventory ? list.updatedAt : undefined,
    freeEnd: inventory && !inventory.subscription_unavailable
      ? inventory.free_tier_end : report?.free_tier_end,
    credit: credit != null && grant ? { amount: credit, currency: grant.currency } : undefined,
    prices: checked?.monthly, billError: !!bill.error,
    times: [list.updatedAt, scan.updatedAt, bill.updatedAt],
    busy: list.loading || scan.loading || bill.loading || type.loading,
    old: [list.updatedAt, scan.updatedAt, bill.updatedAt].some(typeExpired),
  };
}

export type OverviewRow = ReturnType<typeof snapshot>;
export function azureRows(sources: AzureSource[]) {
  const rows = sources.map(snapshot);
  // Different service principals may expose the same subscription. Keep both
  // shortcuts, but count resources and charges only once in the totals.
  const unique = new Map<string, OverviewRow>();
  for (const row of rows) {
    const id = row.source.sub.id.toLowerCase();
    const previous = unique.get(id);
    if (!previous || (row.times[0] ?? 0) > (previous.times[0] ?? 0)) unique.set(id, row);
  }
  return { rows, selected: [...unique.values()] };
}

export function azureSummary(sources: AzureSource[]) {
  const { rows, selected } = azureRows(sources);
  const sum = (key: 'running' | 'idleCount') => selected.length && selected.every(r => r[key] != null)
    ? selected.reduce((n, r) => n + r[key]!, 0) : undefined;
  const costs = new Map<string, number>(), credits = new Map<string, number>();
  for (const row of selected) {
    if (!row.billError) {
      for (const [currency, value] of row.amounts) add(costs, currency, value);
      if (row.credit) add(credits, row.credit.currency, row.credit.amount);
    }
  }
  const machines = selected.flatMap(row => (row.machines ?? []).map(vm => ({ source: row.source, vm })));
  const idle = selected.flatMap(row => row.idleItems.map(item => ({
    source: row.source, candidate: item, monthly: row.prices?.[item.item.id],
  })));
  const idleCount = sum('idleCount');
  const monthly = idleCount != null && idle.every(i => i.monthly != null)
    ? idle.reduce((n, i) => n + i.monthly!, 0) : null;
  const billed = selected.filter(r => !r.billError && r.amounts.size).length;
  const credited = selected.filter(r => !r.billError && r.credit).length;
  const times = selected.flatMap(row => row.times[0] ? [row.times[0]] : []);
  return {
    rows, machines, idle, idleCount, monthly, credits, credited, costs, billed,
    running: sum('running'), subscriptions: selected.length, covered: times.length,
    oldest: times.length ? Math.min(...times) : undefined,
    busy: rows.some(r => r.busy), error: rows.some(r => r.error),
  };
}

async function limited<T>(items: T[], task: (item: T) => Promise<void>) {
  let index = 0;
  async function worker() {
    while (index < items.length) await task(items[index++]);
  }
  await Promise.all(Array.from({ length: Math.min(2, items.length) }, worker));
}

// Only the manual refresh action invokes this. Both other overview tabs are observers.
export async function refreshAzure(sources: AzureSource[], withCosts: boolean, sheet: typeof requestSheet) {
  const generation = sessionGeneration();
  await limited(sources, async ({ scope, lists, refreshOverview }) => {
    if (generation !== sessionGeneration()) return;
    const { idle, vm, costs, plan } = lists;
    const before = idle.revision();
    await Promise.all([
      refreshOverview(),
      withCosts ? costs.refresh() : plan.get().error ? plan.refresh() : plan.load(),
    ]);
    const revision = idle.revision();
    const { data, updatedAt, error, stale } = idle.get();
    if (vm.get().error || revision === before || !data || stale || error) return;
    const items = candidates(data);
    if (!items.length) return;
    const monthly: Record<string, number | null> = {};
    const groups = new Map<string, typeof items>();
    for (const row of items) {
      const key = row.kind + ':' + row.item.region;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(row);
    }
    await limited([...groups.values()], async group => {
      if (generation !== sessionGeneration() || idle.revision() !== revision) return;
      const { kind, item } = group[0];
      const prices = item.region ? await sheet(scope, item.region, kind === 'vm' ? 'compute' : kind) : null;
      for (const row of group) monthly[row.item.id] = idlePrice(row, prices) ?? null;
    });
    // A slow quote must not restore a scan invalidated by a resource operation.
    idle.seed({ ...data, monthly }, revision, updatedAt);
  });
}
