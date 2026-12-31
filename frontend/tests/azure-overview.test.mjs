import assert from 'node:assert/strict';
import test from 'node:test';
import { createInventoryCache } from '../src/pages/azure/inventoryCache.ts';
import { createQuotaCache } from '../src/pages/azure/quotaCache.ts';
import { azureSummary, formatAmounts, refreshAzure } from '../src/pages/azure/overview.ts';

const machine = (id, state) => ({
  id, vm_id: id, name: 'web', state, region: 'eastus', os: 'Linux', size: 'B', spot: false,
});
const vm = machine('vm1', 'running');
const stopped = machine('vm2', 'stopped');
const ip = { id: 'ip1', region: 'eastus', version: 'IPv4', idle: true, meter: 'standard' };
const disk = { id: 'disk1', sku: 'Premium_LRS', gb: 64, tier: 'P6', region: 'eastus' };
const idle = { machines: [vm, stopped, machine('vm3', 'deallocated')], ips: [ip], disks: [disk], errors: {} };
const inventory = {
  vms: idle.machines.map(v => ({ ...v, public_ips: ['192.0.2.1'], traffic_total_bytes: 100 })),
  partial: false, free_tier_end: '2098-06-04', idle, public_ips: [ip],
};
const month = '2026-08';
const bill = {
  month, rows: [{ currency: 'USD', cost: 3 }, { currency: 'EUR', cost: 1 }], kind: 'student',
  grant: { remaining: 8.0533, end: '2099-01-01', currency: 'USD' },
};
const quote = async () => ({ 'Linux:regular:B': 0.01, standard: 0.005, 'P6 LRS': 4.25 });

function setup(overrides = {}) {
  const calls = [];
  const api = {
    list: async (scope, scan) => {
      calls.push(['vms', scope.subscription, scan]);
      return { ...inventory, idle: scan ? idle : undefined };
    },
    publicIps: async () => assert.fail('unexpected separate IP lookup'),
    idle: async () => assert.fail('unexpected separate idle scan'),
    subscriptionType: async () => { calls.push('type'); return { kind: 'student' }; },
    costs: async (scope, date, resources) => {
      calls.push(['bill', scope.subscription, date, resources]);
      return bill;
    },
    ...overrides,
  };
  const resources = createInventoryCache(api);
  const plans = createQuotaCache(api);
  function source(account_id, subscription) {
    const scope = { account_id, subscription };
    const { vm, ip, idle, refreshOverview } = resources.forScope(scope);
    const cache = plans.forScope(scope);
    return { scope, sub: { id: subscription }, refreshOverview, lists: {
      vm, ip, idle, costs: cache.costs(month, false), plan: cache.subscriptionType,
    } };
  }
  return { calls, source, resources };
}

test('observing and filtering Azure is passive; one manual call populates all three lists without costs', async () => {
  const { calls, source } = setup();
  const a = source('one', 's1'), b = source('one', 's2');
  assert.equal(azureSummary([a, b]).running, undefined);
  assert.equal(azureSummary([b]).idleCount, undefined);
  assert.deepEqual(calls, []);
  await refreshAzure([a], false, quote);
  await Promise.all([a.lists.vm.load(), a.lists.ip.load(), a.lists.idle.load()]);
  assert.deepEqual(calls.filter(Array.isArray), [['vms', 's1', true]]);
  assert.equal(calls.filter(c => c === 'type').length, 1);
  const view = azureSummary([a]);
  assert.equal(view.running, 1);
  assert.equal(view.idleCount, 3);
  assert.ok(Math.abs(view.monthly - 15.2) < 0.0001);
  assert.deepEqual(view.idle.map(r => r.candidate.kind), ['vm', 'ip', 'disk']);
  assert.equal(view.machines[0].vm.traffic_total_bytes, 100);
  assert.equal(view.machines[0].vm.public_ips[0], '192.0.2.1');
  assert.equal(view.rows[0].freeEnd, '2098-06-04');
  assert.equal(azureSummary([a, b]).running, undefined);
  assert.equal(b.lists.vm.get().data, undefined);
});

test('opt-in billing is scoped by subscription and month; shared subscriptions and currencies stay distinct', async () => {
  const { calls, source } = setup();
  const rows = [source('a', 'first'), source('b', 'first'), source('b', 'second')];
  await refreshAzure(rows, true, quote);
  const view = azureSummary(rows);
  assert.equal(view.subscriptions, 2);
  assert.equal(view.rows.length, 3);
  assert.equal(view.running, 2);
  assert.equal(view.machines.length, 6);
  assert.equal(formatAmounts(view.costs), '$6.00 · EUR 2.00');
  assert.equal(formatAmounts(view.credits), '$16.1066');
  assert.equal(calls.includes('type'), false);
  assert.ok(calls.some(c => c[0] === 'bill' && c[2] === month && c[3] === false));
  await refreshAzure([rows[0]], false, quote);
  assert.equal(calls.filter(c => c[0] === 'bill').length, 3);
  assert.equal(azureSummary([rows[0]]).credited, 1);
});

test('partial scans and unavailable prices never manufacture zero estimates', async () => {
  const { source } = setup({ list: async () => ({
    ...inventory, idle: { ...idle, disks: [], errors: { disk: 'Forbidden' } },
  }) });
  const s = source('a', 'sub');
  await refreshAzure([s], false, async () => null);
  const view = azureSummary([s]);
  assert.equal(view.running, 1);
  assert.equal(view.idleCount, undefined);
  assert.equal(view.monthly, null);
  assert.equal(view.error, true);
  assert.equal(view.idle.length, 2);
});

test('failed refresh retains previous details, flags stale sums and does not mix subscription types', async () => {
  let fail = false;
  const { source } = setup({
    list: async () => { if (fail) throw Error('offline'); return inventory; },
    subscriptionType: async () => ({ kind: 'paid' }),
  });
  const s = source('a', 'sub');
  await refreshAzure([s], true, quote);
  fail = true;
  await s.lists.plan.refresh();
  await refreshAzure([s], false, quote);
  const view = azureSummary([s]);
  assert.equal(view.error, true);
  assert.equal(view.machines.length, 3);
  assert.equal(view.running, undefined);
  assert.equal(view.credited, 0);
});

test('late quotes cannot restore an invalidated scan or overwrite newer data', async () => {
  const { source, resources } = setup();
  const s = source('a', 'sub');
  const entry = resources.forScope(s.scope);
  const duringPrice = async () => { entry.invalidate('both'); return quote(); };
  await refreshAzure([s], false, duringPrice);
  const view = azureSummary([s]);
  assert.equal(view.idle.length, 0);
  assert.equal(view.machines.length, 0);
  assert.equal(view.idleCount, undefined);
});

test('an overview response cannot replace a newer IP query or idle scan', async () => {
  let finish;
  const { source } = setup({
    list: () => new Promise(resolve => { finish = resolve; }),
    idle: async () => ({ ...idle, ips: [], disks: [], machines: [] }),
    publicIps: async () => [],
  });
  const s = source('a', 'sub');
  const task = s.refreshOverview();
  await Promise.resolve();
  await Promise.all([s.lists.idle.refresh(), s.lists.ip.refresh()]);
  finish(inventory);
  await task;
  assert.deepEqual(s.lists.ip.get().data, []);
  assert.deepEqual(s.lists.idle.get().data.ips, []);
});
