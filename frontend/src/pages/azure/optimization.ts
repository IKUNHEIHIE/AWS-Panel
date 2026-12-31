import type { AzureVM, PublicIP } from '../../azure';
import type { CostReport } from './costSummary';
import { diskMeter, diskPrice, hourlyPrice, ipPrice, monthly, type Sheet } from './cost.ts';

export type IdleVM = Pick<
  AzureVM,
  'name' | 'group' | 'id' | 'vm_id' | 'state' | 'size' | 'os' | 'spot' | 'region'
>;
export type IdleDisk = {
  id: string;
  name: string;
  group: string;
  region: string;
  sku: string;
  gb: number;
  tier: string | null;
  identity: string | null;
  created: string | null;
};
export type IdleReport = {
  monthly?: Record<string, number | null>;
  machines: IdleVM[];
  ips: PublicIP[];
  disks: IdleDisk[];
  errors: Partial<Record<'vm' | 'ip' | 'power' | 'disk', string>> & { unknown?: number };
};
export type FreeUsage = {
  month: string;
  from: string | null;
  through: string | null;
  skipped: number;
  rows: { kind: 'vm' | 'disk'; meter: string; unit: string; quantity: number }[];
};

export function candidates(data: IdleReport) {
  return [
    ...data.machines
      .filter((vm) => vm.state === 'stopped')
      .map((item) => ({ kind: 'vm' as const, item, confirm: item.vm_id ? item.name : null })),
    ...data.ips
      .filter((ip) => ip.version === 'IPv4' && ip.idle)
      .map((item) => ({
        kind: 'ip' as const,
        item,
        confirm: item.manageable ? item.address : null,
      })),
    ...data.disks.map((item) => ({
      kind: 'disk' as const,
      item,
      confirm: item.identity ? item.name : null,
    })),
  ];
}
export type Candidate = ReturnType<typeof candidates>[number];

export function idlePrice(row: Candidate, sheet: Sheet) {
  if (row.kind === 'ip') return ipPrice(sheet, row.item.meter ? [row.item.meter] : null);
  if (row.kind === 'vm')
    return monthly(hourlyPrice(sheet, row.item.size, row.item.spot, row.item.os));
  const { sku, gb, tier } = row.item;
  return tier && tier !== diskMeter(sku, gb)?.split(' ')[0] ? null : diskPrice(sheet, sku, gb);
}

// Evaluate only recorded UTC dates. A missing day is not a zero and cannot lower the baseline.
export function spikes(report: CostReport, now = new Date()) {
  const today = now.toISOString().slice(0, 10);
  const eligible = report.rows.filter(
    (row) => row.date < today && row.date.slice(0, 7) === report.month
  );
  return [...new Set(eligible.map((row) => row.currency))].flatMap((currency) => {
    const rows = eligible.filter((row) => row.currency === currency);
    const dates = [...new Set(rows.map((row) => row.date))].sort();
    const date = dates[dates.length - 1];
    const since = new Date(Date.parse(date) - 7 * 86400000).toISOString().slice(0, 10);
    const previous = dates.slice(0, -1).filter((day) => day >= since);
    if (previous.length < 3) return [];
    const meters = new Map<string, { service: string; meter: string; increase: number }>();
    let total = 0,
      average = 0;
    for (const row of rows) {
      if (row.date < since) continue;
      if (row.cost < 0 || !Number.isFinite(row.cost)) return [];
      const actual = row.date === date;
      const cost = actual ? row.cost : row.cost / previous.length;
      if (actual) total += cost;
      else average += cost;
      const key = JSON.stringify([row.category, row.item]);
      const meter = meters.get(key) ?? { service: row.category, meter: row.item, increase: 0 };
      meter.increase += actual ? cost : -cost;
      meters.set(key, meter);
    }
    if (total + 1e-9 < 2 * average || total - average + 1e-9 < 0.1) return [];
    const source = [...meters.values()].sort((a, b) => b.increase - a.increase)[0];
    return [{ date, currency, total, average, days: previous.length, source }];
  });
}
