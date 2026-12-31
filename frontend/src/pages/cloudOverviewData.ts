import type { AccountSummary, OverviewSummaryResponse } from '../types';
import type { AzureSource } from './azure/useAzureSources';
import { byAccount, scopeOverview } from './overviewData.ts';
import { azureRows } from './azure/overview.ts';
import { money } from './azure/costSummary.ts';
import { spikes } from './azure/optimization.ts';
import { typeExpired } from './azure/quotaCache.ts';

export type Provider = 'AWS' | 'Azure';
export type Notice = 'spike' | 'expiry' | 'idle';
export type CloudItem = {
  id: string;
  cloud: Provider;
  account: string;
  subscription?: string;
  name: string;
  detail: string;
  searchText: string;
  running?: number;
  regions: Map<string, number>;
  idle?: number;
  credits?: string;
  expiresIn?: number;
  costs: Map<string, number>;
  dates: (number | undefined)[];
  error: boolean;
  alerts: string[];
  resources: string[];
};

function add(map: Map<string, number>, key: string, value: number) {
  map.set(key, (map.get(key) ?? 0) + value);
}

function expiresSoon(end?: string | null, now = Date.now()) {
  if (!end) return;
  const days = Math.ceil((Date.parse(end) - now) / 86400000);
  return days > 0 && days <= 14 ? days : undefined;
}

export function awsItems(accounts: AccountSummary[], data: OverviewSummaryResponse | null,
  staleAws: Set<string>, month: string) {
  const scoped = scopeOverview(accounts, data, staleAws, 'all', month);
  const cachedById = new Map(data?.accounts.map(row => [row.account_id, row]));
  const instancesById = byAccount(scoped.instances);
  const idleById = byAccount(scoped.idle);
  return scoped.rows.map<CloudItem>((snapshot, index) => {
    const account = accounts[index];
    const cached = cachedById.get(account.id);
    const stale = staleAws.has(account.id) || (!!cached && cached.region !== account.default_region);
    const stamp = cached && !stale && data?.fetched_at ? Date.parse(data.fetched_at) : undefined;
    const credits = snapshot.remaining_credits_usd;
    const cost = snapshot.mtd_cost_usd;
    const instances = instancesById.get(account.id) ?? [];
    const idle = idleById.get(account.id) ?? [];
    const running = snapshot.inventory_complete && typeof snapshot.ec2_running === 'number' &&
      typeof snapshot.lightsail_running === 'number'
      ? snapshot.ec2_running + snapshot.lightsail_running : undefined;
    return {
      cloud: 'AWS', id: 'aws:' + account.id, account: account.id, name: account.name,
      detail: [account.default_region, account.account_id].filter(Boolean).join(' · '),
      searchText: account.note ?? '',
      costs: new Map(typeof cost === 'number' ? [['USD', cost]] : []),
      running,
      regions: new Map(running ? [[account.default_region, running]] : []),
      idle: snapshot.idle_complete ? idle.length : undefined,
      credits: typeof credits === 'number' ? money(credits, 'USD') : undefined,
      expiresIn: credits === 0 ? undefined : expiresSoon(snapshot.credits_expiration),
      dates: [stamp, stamp, typeof cost === 'number' ? stamp : undefined],
      error: stale || (!!cached && (running === undefined || !snapshot.idle_complete ||
        !!snapshot.error || (!!data?.include_cost && typeof cost !== 'number'))),
      alerts: [],
      resources: [
        ...instances.map(i => [i.name, i.id, i.public_ip, i.region, i.spec].filter(Boolean).join(' · ')),
        ...idle.map(i => [i.label, i.resource_id, i.region].join(' · ')),
      ],
    };
  });
}

export function azureItems(sources: AzureSource[]) {
  const { rows, selected } = azureRows(sources);
  const unique = new Set(selected);
  const counted: CloudItem[] = [];
  const items = rows.map<CloudItem>(row => {
    const { source, grant, credit, report, billError, idleItems, running } = row;
    const { account, sub, lists } = source;
    const ip = lists.ip.get();
    const addresses = !ip.stale && !ip.error ? (ip.data ?? []) : [];
    const machines = row.machines ?? [];
    const regions = new Map<string, number>();
    for (const vm of machines) {
      if (running && vm.state === 'running' && vm.region) add(regions, vm.region.toLowerCase(), 1);
    }
    const item: CloudItem = {
      cloud: 'Azure', id: 'azure:' + account.id + ':' + sub.id,
      account: account.id, subscription: sub.id, name: account.name,
      detail: sub.name + ' · ' + sub.id.slice(-6), searchText: sub.id,
      running, regions, idle: row.idleCount,
      credits: !billError && credit ? money(credit.amount, credit.currency) : undefined,
      expiresIn: !billError && grant?.remaining !== 0 ? expiresSoon(grant?.end) : undefined,
      costs: billError ? new Map() : row.amounts,
      alerts: report && !billError && !typeExpired(row.times[2])
        ? spikes(report).map(a => a.date + ' · ' + a.source.meter + ' · ' + money(a.total, a.currency))
        : [],
      error: row.error,
      dates: [row.inventoryTime, row.times[1], row.times[2]],
      resources: [
        ...machines.map(v => [v.name, v.group, v.region, v.size, ...(v.public_ips ?? [])].join(' · ')),
        ...addresses.map(i => [i.name, i.address, i.group, i.region].join(' · ')),
        ...idleItems.flatMap(r => r.kind === 'vm' ? [] : [
          [r.item.name, r.item.group, r.item.region, r.kind === 'ip' ? r.item.address : r.item.sku].join(' · '),
        ]),
      ],
    };
    if (unique.has(row)) counted.push(item);
    return item;
  });
  return { items, counted };
}

export function providerTotals(rows: CloudItem[]) {
  const regions = new Map<string, number>(), costs = new Map<string, number>();
  for (const row of rows) {
    for (const [currency, amount] of row.costs) add(costs, currency, amount);
    for (const [region, count] of row.regions) add(regions, region, count);
  }
  const sum = (key: 'running' | 'idle') => {
    const known = rows.filter(r => r[key] != null);
    return {
      count: known.length,
      value: known.length ? known.reduce((n, row) => n + row[key]!, 0) : undefined,
    };
  };
  return {
    total: rows.length, running: sum('running'), idle: sum('idle'),
    costs, billed: rows.filter(r => r.costs.size > 0).length,
    regions: [...regions].sort(([a, n], [b, m]) => m - n || a.localeCompare(b)),
  };
}

export function cloudNotices(rows: CloudItem[]) {
  return {
    spike: rows.filter(r => r.alerts.length && !typeExpired(r.dates[2])),
    expiry: rows.filter(r => r.expiresIn != null).sort((a, b) => a.expiresIn! - b.expiresIn!),
    idle: rows.filter(r => r.idle),
  };
}

export function filterAccounts(rows: CloudItem[], platform: Provider | 'all', q: string) {
  const matches = (value: string) => value.toLowerCase().includes(q);
  return rows.filter(r => (platform === 'all' || platform === r.cloud) &&
    (!q || matches([r.name, r.detail, r.searchText].join(' ')) || r.resources.some(matches)));
}
