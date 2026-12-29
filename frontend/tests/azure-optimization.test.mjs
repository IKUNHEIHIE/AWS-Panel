import assert from 'node:assert/strict';
import test from 'node:test';
import { candidates, spikes } from '../src/pages/azure/optimization.ts';
import { createInventoryCache } from '../src/pages/azure/inventoryCache.ts';
import { createQuotaCache } from '../src/pages/azure/quotaCache.ts';
import { settledImpact } from '../src/pages/azure/taskState.ts';

const now = new Date('2026-05-10T01:00:00Z');
const month = '2026-05';
const row = (day, cost, currency = 'USD', item = 'IP') => ({
  date: month + '-' + String(day).padStart(2, '0'),
  cost,
  currency,
  category: 'Network',
  item,
});
const analyze = (...rows) => spikes({ month, rows }, now);
test('an empty month or a month with only today’s bill has no alerts', () => {
  assert.deepEqual(analyze(), []);
  assert.deepEqual(analyze(row(10, 100)), []);
});
test('spikes ignore today, old dates, other currencies and missing dates', () => {
  const events = analyze(
    row(1, 89),
    row(2, 0.3),
    row(4, 0.3),
    row(7, 0.3),
    row(9, 0.3),
    row(9, 0.4, 'USD', 'egress'),
    row(9, 99, 'EUR'),
    row(10, 100)
  );
  assert.equal(events.length, 1);
  const [event] = events;
  assert.equal(event.days, 3);
  assert.equal(event.date, '2026-05-09');
  assert.equal(event.currency, 'USD');
  assert.equal(event.total, 0.7);
  assert.equal(event.source.meter, 'egress');
  assert.ok(Math.abs(event.average - 0.3) < 1e-8);
});
test('requires 3 prior observations, doubling and absolute threshold, excludes credits', () => {
  assert.deepEqual(analyze(row(3, 0), row(5, 0), row(7, 10)), []);
  assert.deepEqual(analyze(row(3, 0), row(5, 0), row(7, 0), row(9, 0.09)), []);
  assert.deepEqual(analyze(row(3, 1), row(5, 1), row(7, 1), row(9, 1.99)), []);
  assert.deepEqual(analyze(row(3, 1), row(5, -1), row(7, 1), row(9, 10)), []);
  assert.equal(analyze(row(3, 0), row(5, 0), row(7, 0), row(9, 0.1)).length, 1);
  assert.equal(analyze(row(3, 0.1), row(5, 0.1), row(7, 0.1), row(9, 0.2)).length, 1);
});
test('safety guards filter states and require identifiers on individual actions', () => {
  const result = candidates({
    machines: ['running', 'unknown', 'deallocated', 'stopped'].map((state) => ({
      state,
      vm_id: 'unique',
      name: 'vm',
    })),
    ips: [
      { version: 'IPv4', idle: true, manageable: false, address: '192.0.2.1' },
      { version: 'IPv6', idle: true },
      { version: 'IPv4', idle: false },
    ],
    disks: [{ name: 'unknown' }, { name: 'data', identity: 'unique' }],
  });
  assert.deepEqual(
    result.map((r) => r.confirm),
    ['vm', null, null, 'data']
  );
});
const scope = { account_id: 'account', subscription: 'sub' };
test('reading dashboards never queries Azure and invalidation does not rescan', async () => {
  let calls = 0;
  const cache = createInventoryCache({
    idle: async () => ({ id: ++calls }),
    list: async () => ({ vms: [] }),
    publicIps: async () => [],
  });
  const lists = cache.forScope(scope);
  const stop = lists.idle.subscribe(() => {});
  assert.equal(lists.idle.get().data, undefined);
  assert.equal(calls, 0);
  await Promise.all([lists.idle.refresh(), lists.idle.refresh(), lists.vm.load()]);
  assert.equal(calls, 1);
  assert.equal(cache.forScope({ ...scope, subscription: 'other' }).idle.get().data, undefined);
  assert.equal(cache.forScope({ ...scope, account_id: 'other' }).idle.get().data, undefined);
  lists.invalidate(settledImpact([{ state: 'Succeeded', impact: 'idle' }]));
  assert.equal(lists.idle.get().stale, true);
  assert.equal(lists.vm.get().stale, false);
  assert.equal(calls, 1);
  await lists.idle.refresh();
  lists.invalidate('ip');
  assert.equal(lists.idle.get().stale, true);
  assert.equal(calls, 2);
  stop();
});
test('month-specific usage cache retains last successful result on failure', async () => {
  let calls = 0;
  const cache = createQuotaCache({ freeUsage: async () => ({ month, rows: [++calls] }) });
  const entry = cache.forScope(scope).freeUsage(month);
  assert.equal(calls, 0);
  await entry.load();
  await cache.forScope(scope).freeUsage(month).load();
  assert.equal(calls, 1);
  const other = cache.forScope(scope).freeUsage('2026-06');
  await other.load();
  assert.ok(other.get().error);
  assert.equal(other.get().data, undefined);
  assert.deepEqual(entry.get().data.rows, [1]);
  const bad = createQuotaCache({
    freeUsage: async () => {
      if (++calls > 3) throw Error('denied');
      return { month, rows: [3] };
    },
  })
    .forScope({ ...scope, subscription: 'denied' })
    .freeUsage(month);
  await bad.load();
  await bad.refresh();
  assert.equal(bad.get().error, 'denied');
  assert.deepEqual(bad.get().data.rows, [3]);
});
