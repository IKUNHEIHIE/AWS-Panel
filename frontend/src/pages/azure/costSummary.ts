import type { SubscriptionKind } from '../../azure';

export type CostRow = {
  date: string;
  category: string;
  item: string;
  currency: string;
  cost: number;
};

export type Grant = {
  initial: number;
  currency: string;
  start: string;
  end: string;
  spent: number | null;
  remaining: number | null;
  through: string | null;
  issue: 'currency' | 'range' | 'incomplete' | null;
};

export type CostReport = {
  month: string;
  rows: CostRow[];
  kind: SubscriptionKind | null;
  grant: Grant | null;
  free_tier_end: string | null;
  subscription_unavailable: boolean;
};

export type Group = 'service' | 'meter' | 'region' | 'resource';
export type CostGroup = { key: string; name: string; parent: string; cost: number };

export function billingMonths(now = new Date()) {
  return Array.from({ length: 13 }, (_, offset) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - offset, 1)).toISOString().slice(0, 7)
  );
}

export function money(value: number | null, currency: string, precision = 4) {
  if (value === null || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  const digits = abs && abs < 10 ** -precision ? 8 : precision;
  const number = abs.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: digits,
  });
  const prefix = currency === 'USD' ? '$' : currency + ' ';
  if (abs > 0 && abs < 1e-8) return (value > 0 ? '< ' : '> −') + prefix + '0.00000001';
  return (value < 0 ? '−' : '') + prefix + number;
}

// Missing dates stay empty. An explicit zero on a free meter is meaningful.
export function summarize(report: CostReport, preferred?: string) {
  const currencies = [...new Set(report.rows.map((r) => r.currency))].sort();
  const currency = preferred && currencies.includes(preferred) ? preferred : currencies[0];
  const rows = report.rows.filter((r) => r.currency === currency);
  const [year, month] = report.month.split('-').map(Number);
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const daily = Array<number | null>(days).fill(null);
  let latest = 0;
  let total = 0;
  for (const row of rows) {
    const day = Number(row.date.slice(-2));
    daily[day - 1] = (daily[day - 1] ?? 0) + row.cost;
    total += row.cost;
    latest = Math.max(latest, day);
  }
  return {
    currencies,
    currency,
    rows,
    daily,
    total: latest ? total : null,
    through: latest ? report.month + '-' + String(latest).padStart(2, '0') : null,
    forecast: latest && total >= 0 ? (total / latest) * days : null,
  };
}

export function groupCosts(rows: CostRow[], group: Group, day?: number) {
  const items = group === 'resource' || group === 'meter';
  const groups = new Map<string, CostGroup>();
  for (const row of rows) {
    if (day && Number(row.date.slice(-2)) !== day) continue;
    const name = items ? row.item : row.category;
    const parent = items ? row.category : '';
    const key = JSON.stringify([name, parent]);
    const entry = groups.get(key) ?? { key, name, parent, cost: 0 };
    entry.cost += row.cost;
    groups.set(key, entry);
  }
  return [...groups.values()].sort((a, b) => b.cost - a.cost || a.name.localeCompare(b.name));
}

export function grantStatus(grant: Grant, now = Date.now()) {
  const days = Math.ceil((Date.parse(grant.end) - now) / 86400000);
  const remaining = days > 0 ? grant.remaining : null;
  return {
    days,
    remaining,
    low: remaining !== null && remaining <= grant.initial * 0.1,
    expiring: days > 0 && days <= 14,
  };
}
