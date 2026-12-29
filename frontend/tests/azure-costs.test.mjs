import assert from 'node:assert/strict';
import test from 'node:test';
import {
  billingMonths,
  grantStatus,
  groupCosts,
  money,
  summarize,
} from '../src/pages/azure/costSummary.ts';
import { createQuotaCache } from '../src/pages/azure/quotaCache.ts';

const period = '2024-02';
const example = {
  month: period,
  rows: [
    { date: '2024-02-01', category: 'Network', item: 'IPv4', currency: 'USD', cost: 0.003256 },
    { date: '2024-02-02', category: 'Network', item: 'IPv4', currency: 'USD', cost: 0.003256 },
    { date: '2024-02-02', category: 'Storage', item: 'P6 - Free', currency: 'USD', cost: 0 },
    { date: '2024-02-05', category: 'VM', item: 'CPU', currency: 'EUR', cost: 10 },
  ],
};

test('calendar and forecasts use UTC, actual reported days and separate currencies', () => {
  assert.deepEqual(billingMonths(new Date('2025-01-01T01:00:00+02:00')).slice(0, 2), [
    '2024-12',
    '2024-11',
  ]);
  const summary = summarize(example, 'USD');
  assert.equal(summary.through, '2024-02-02');
  assert.equal(summary.daily.length, 29);
  assert.equal(summary.daily[2], null);
  assert.equal(summary.total, 0.006512);
  assert.equal(summary.forecast, 0.003256 * 29);
  assert.equal(summarize(example, 'EUR').total, 10);
  assert.equal(summarize({ month: period, rows: [] }).total, null);
  assert.equal(summarize({ month: period, rows: [example.rows[2]] }).total, 0);
  assert.equal(money(null, 'USD'), '—');
  assert.equal(money(7.777735, 'USD'), '$7.7777');
  assert.equal(money(0.000001, 'USD'), '$0.000001');
});

test('daily filtering, refunds, free meters and identically named resources retain context', () => {
  const rows = summarize(example, 'USD').rows;
  assert.equal(groupCosts(rows, 'service')[0].cost, 0.006512);
  assert.deepEqual(
    groupCosts(rows, 'meter', 2).map((r) => r.name),
    ['IPv4', 'P6 - Free']
  );
  const other = { ...rows[0], category: 'Other', cost: -1 };
  assert.equal(groupCosts([...rows, other], 'resource').length, 3);
  assert.equal(groupCosts([...rows, other], 'region').at(-1).cost, -1);
  assert.equal(summarize({ month: period, rows: [other] }).forecast, null);
});

test('credit warnings never treat a missing or expired estimate as zero', () => {
  const grant = { initial: 50, remaining: 5, end: '2026-02-12T00:00:00Z' };
  const now = Date.parse('2026-02-01T00:00:00Z');
  assert.deepEqual(grantStatus(grant, now), { days: 11, remaining: 5, low: true, expiring: true });
  assert.equal(grantStatus({ ...grant, remaining: null }, now).low, false);
  assert.equal(grantStatus(grant, Date.parse(grant.end)).remaining, null);
});

test('billing shares requests, seeds the plan, isolates queries and preserves a successful snapshot on error', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const calls = [];
  let fail = false;
  const cache = createQuotaCache({
    async costs(scope, month, resources) {
      calls.push([scope.account_id, scope.subscription, month, resources]);
      if (fail) throw Error('429');
      return { month, rows: [], kind: resources ? null : 'paid' };
    },
  });
  const a = { account_id: 'a', subscription: 'one' };
  const entry = cache.forScope(a).costs(period, false);
  assert.equal(calls.length, 0);
  await Promise.all([entry.load(), entry.load()]);
  await cache.forScope(a).subscriptionType.load();
  assert.equal(cache.forScope(a).subscriptionType.get().data.kind, 'paid');
  await cache.forScope(a).costs(period, true).load();
  await cache.forScope(a).costs('2024-01', false).load();
  await cache
    .forScope({ ...a, subscription: 'two' })
    .costs(period, false)
    .load();
  await cache
    .forScope({ ...a, account_id: 'b' })
    .costs(period, false)
    .load();
  await entry.load();
  assert.equal(calls.length, 5);
  now += 86400000;
  fail = true;
  await entry.load();
  assert.equal(entry.get().error, '429');
  assert.ok(entry.get().data);
  await entry.load();
  assert.equal(calls.length, 6);
  fail = false;
  await entry.refresh();
  assert.equal(calls.length, 7);
  assert.equal(entry.get().error, undefined);
  cache.clear('a');
  assert.equal(cache.forScope(a).costs(period, false).get().data, undefined);
});

test('a stale lookup cannot restore removed account data or override a newer plan', async () => {
  let resolve;
  const cache = createQuotaCache({
    costs: () =>
      new Promise((r) => {
        resolve = r;
      }),
    subscriptionType: async () => ({ kind: 'paid' }),
  });
  const scope = { account_id: 'a', subscription: 'one' };
  const { costs, subscriptionType } = cache.forScope(scope);
  const a = costs(period, false).load();
  await subscriptionType.refresh();
  resolve({ month: period, rows: [], kind: 'student' });
  await a;
  assert.equal(subscriptionType.get().data.kind, 'paid');
  const b = costs(period, false).refresh();
  await Promise.resolve();
  cache.clear('a');
  resolve({ month: period, rows: [], kind: 'student' });
  await b;
  assert.equal(cache.forScope(scope).subscriptionType.get().data, undefined);
});
