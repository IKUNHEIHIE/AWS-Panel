import dayjs, { type Dayjs } from 'dayjs';

export type BillingRange = [Dayjs, Dayjs];

export function billingPreset(period: 'current' | 'previous' | 7 | 30, today = dayjs()): BillingRange {
  if (period === 'current') return [today.startOf('month'), today];
  if (period === 'previous') {
    const last = today.startOf('month').subtract(1, 'day');
    return [last.startOf('month'), last];
  }
  return [today.subtract(period - 1, 'day'), today];
}

// The picker includes both days. Only the API uses an exclusive upper bound.
export function billingPeriod([first, last]: BillingRange) {
  return { start: first.format('YYYY-MM-DD'), end: last.add(1, 'day').format('YYYY-MM-DD') };
}

export function inclusiveEnd(end: string) {
  return end ? dayjs(end).subtract(1, 'day').format('YYYY-MM-DD') : '—';
}
