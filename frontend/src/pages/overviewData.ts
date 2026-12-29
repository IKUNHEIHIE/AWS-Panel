import type { AccountSummary, OverviewAccountItem, OverviewSummaryResponse } from '../types';

// Both the stored snapshot and the refresh response must be usable by the
// summary and its resource index before replacing the previous view.
export function usableOverview(data: OverviewSummaryResponse | null) {
  return typeof data?.fetched_at === 'string' && Array.isArray(data.accounts) &&
    Array.isArray(data.instances) && Array.isArray(data.idle_resources);
}

// Index only rows already checked by scopeOverview, preserving the current
// account order and the original order of resources within each account.
export function byAccount<T extends { account_id: string }>(rows: T[]) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const group = groups.get(row.account_id);
    if (group) group.push(row);
    else groups.set(row.account_id, [row]);
  }
  return groups;
}

export function scopeOverview(
  accounts: AccountSummary[],
  data: OverviewSummaryResponse | null,
  stale: Set<string>,
  scope: string,
  month = new Date().toISOString().slice(0, 7)
) {
  const selected = scope === 'all' ? accounts : accounts.filter((a) => a.id === scope);
  const byId = new Map(selected.map((a) => [a.id, a]));
  const matches = (row: { account_id: string; region: string }) =>
    byId.get(row.account_id)?.default_region === row.region && !stale.has(row.account_id);
  const current = !!data?.include_cost && data.fetched_at.slice(0, 7) === month;
  const snapshots = new Map(
    data?.accounts.filter(matches).map((row) => [row.account_id, row])
  );
  const rows: OverviewAccountItem[] = selected.map((a) => {
    const snapshot = snapshots.get(a.id);
    return {
      ...snapshot,
      account_id: a.id,
      account_name: a.name,
      aws_account_id: a.account_id,
      note: a.note,
      region: a.default_region,
      account_type: snapshot?.account_type ?? a.profile?.account_type ?? 'standard',
      remaining_credits_usd: snapshot?.remaining_credits_usd ?? a.profile?.plan_remaining_credits,
      credits_expiration: snapshot?.credits_expiration ?? a.profile?.plan_expiration,
      mtd_cost_usd: current ? snapshot?.mtd_cost_usd : null,
    };
  });
  const inScope = (row: { account_id: string; region: string }) =>
    matches(row) && snapshots.has(row.account_id);
  const instances = data?.instances.filter(inScope) ?? [];
  const idle = data?.idle_resources.filter(inScope) ?? [];
  const inventory = rows.filter((r) => r.inventory_complete &&
    typeof r.ec2_running === 'number' && typeof r.lightsail_running === 'number');
  const costs = rows.flatMap((r) => typeof r.mtd_cost_usd === 'number' ? [r.mtd_cost_usd] : []);
  const complete = rows.length > 0 && inventory.length === rows.length;
  const idleComplete = rows.length > 0 && rows.every((r) => r.idle_complete);
  return {
    rows, instances, idle, complete, idleComplete,
    covered: snapshots.size,
    running: complete ? inventory.reduce((sum, r) => sum + r.ec2_running! + r.lightsail_running!, 0) : null,
    cost: costs.length && costs.length === rows.length ? costs.reduce((a, b) => a + b, 0) : null,
    hasCosts: current && snapshots.size > 0,
    outdated: selected.some((a) => stale.has(a.id)) || (!!data?.include_cost && !current),
  };
}
