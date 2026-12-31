import assert from 'node:assert/strict';
import test from 'node:test';
import { createInventoryCache } from '../src/pages/azure/inventoryCache.ts';

const first = { account_id: 'a', subscription: 's1' };
const inventory = (bytes) => ({
  vms: [{
    id: 'vm', region: 'eastus',
    traffic_in_bytes: bytes, traffic_out_bytes: 0, traffic_total_bytes: bytes,
    traffic_billable_only: bytes === 1,
  }],
  public_ips: [],
});

test('traffic travels with the scoped VM snapshot across pages, reload and refresh', async (t) => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const values = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: key => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: key => values.delete(key),
    },
  });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
  let calls = 0;
  const source = {
    list: async () => inventory(++calls),
    publicIps: () => assert.fail('IP list should reuse the same response'),
  };
  const cache = createInventoryCache(source);
  const list = cache.forScope(first);
  const bytes = entry => entry.vm.get().data.vms[0].traffic_total_bytes;
  await Promise.all([list.vm.load(), list.vm.load(), list.ip.load()]);
  assert.equal(bytes(list), 1);
  for (const scope of [{ ...first, subscription: 's2' }, { ...first, account_id: 'b' }]) {
    const other = cache.forScope(scope);
    assert.equal(other.vm.get().data, undefined);
    await other.vm.load();
    assert.notEqual(bytes(other), 1);
    await cache.forScope(first).vm.load();
  }
  const restored = createInventoryCache(source).forScope(first);
  await restored.vm.load();
  assert.equal(bytes(restored), 1);
  assert.equal(restored.vm.get().data.vms[0].traffic_billable_only, true);
  assert.equal(calls, 3);
  await Promise.all([restored.vm.refresh(), restored.vm.refresh()]);
  assert.equal(bytes(restored), 4);
  assert.equal(restored.vm.get().data.vms[0].traffic_billable_only, false);
  restored.invalidate('vm');
  assert.equal(calls, 4);
  await restored.vm.load();
  assert.equal(bytes(restored), 5);
});

test('an old traffic result cannot overwrite a new VM snapshot without metrics', async () => {
  let resolve;
  const delayed = new Promise(done => { resolve = done; });
  let calls = 0;
  const list = createInventoryCache({
    list: () => ++calls === 1 ? delayed : { vms: [{ id: 'vm' }] },
  }).forScope(first);
  const previous = list.vm.load();
  await Promise.resolve();
  list.invalidate('vm');
  await list.vm.load();
  resolve(inventory(1234));
  await previous;
  await list.vm.load();
  assert.equal(calls, 2);
  assert.deepEqual(list.vm.get().data.vms, [{ id: 'vm' }]);
  assert.equal(list.vm.get().error, undefined);
});
