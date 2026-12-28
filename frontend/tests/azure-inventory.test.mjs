import assert from 'node:assert/strict';
import test from 'node:test';
import { createInventoryCache } from '../src/pages/azure/inventoryCache.ts';
import { recover, settledImpact } from '../src/pages/azure/taskState.ts';

const a = { account_id: 'first', subscription: 'one' };
const b = { account_id: 'second', subscription: 'one' };
const c = { account_id: 'first', subscription: 'two' };
function fixture(t) {
  const values = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'sessionStorage', original);
    else delete globalThis.sessionStorage;
  });
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (k) => values.get(k) ?? null,
      setItem: (k, v) => values.set(k, v),
      removeItem: (k) => values.delete(k),
      key: (i) => Array.from(values.keys())[i],
      get length() {
        return values.size;
      },
    },
  });
  const calls = { vm: 0, ip: 0 };
  const source = {
    async list(scope) {
      calls.vm++;
      return { vms: [scope.account_id], public_ips: [scope.subscription] };
    },
    async publicIps(scope) {
      calls.ip++;
      return [scope.subscription];
    },
  };
  return { cache: createInventoryCache(source), source, calls, values };
}

test('switching views, accounts and subscriptions reuses the correct list even across reloads', async (t) => {
  const { cache, source, calls } = fixture(t);
  for (const scope of [a, b, c, b, a, c]) {
    const entry = cache.forScope(scope);
    await entry.vm.load();
    await entry.ip.load();
    assert.deepEqual(entry.vm.get().data.vms, [scope.account_id]);
    assert.deepEqual(entry.ip.get().data, [scope.subscription]);
  }
  const restored = createInventoryCache(source).forScope(a);
  await Promise.all([restored.vm.load(), restored.ip.load()]);
  assert.deepEqual(calls, { vm: 3, ip: 0 });
  await restored.ip.refresh();
  await restored.vm.refresh();
  assert.deepEqual(calls, { vm: 4, ip: 1 });
});

test('simultaneous mounts and a fast switch to IPs share a single query, including empty lists', async (t) => {
  const { cache, source, calls } = fixture(t);
  source.list = async () => {
    calls.vm++;
    return { vms: [], public_ips: [] };
  };
  const entry = cache.forScope(a);
  await Promise.all([entry.vm.load(), entry.vm.load(), entry.ip.load(), entry.vm.refresh()]);
  await entry.vm.load();
  await entry.ip.load();
  assert.deepEqual(entry.ip.get().data, []);
  assert.equal(entry.vm.get().loading, false);
  assert.deepEqual(calls, { vm: 1, ip: 0 });
});

test('IP-only visit does not query VMs and partial VM reads never seed an empty IP list', async (t) => {
  const { cache, source, calls } = fixture(t);
  const entry = cache.forScope(a);
  await entry.ip.load();
  assert.deepEqual(calls, { vm: 0, ip: 1 });
  source.list = async () => ({ vms: [], partial: true, public_ips: null });
  await entry.vm.load();
  assert.deepEqual(entry.ip.get().data, ['one']);
  const other = cache.forScope(c);
  await Promise.all([other.vm.load(), other.ip.load()]);
  assert.deepEqual(other.ip.get().data, ['two']);
  assert.equal(calls.ip, 2);
});

test('a failed refresh retains the prior timestamp, calls stop until a manual retry', async (t) => {
  const { cache, source, calls } = fixture(t);
  const entry = cache.forScope(a);
  await entry.vm.load();
  const first = entry.vm.get();
  const normal = source.list;
  source.list = async () => {
    calls.vm++;
    throw Error('429');
  };
  await entry.vm.refresh();
  await entry.vm.load();
  await createInventoryCache(source).forScope(a).vm.load();
  assert.equal(entry.vm.get().error, '429');
  assert.equal(entry.vm.get().data, first.data);
  assert.equal(entry.vm.get().updatedAt, first.updatedAt);
  assert.equal(calls.vm, 2);
  source.list = normal;
  await entry.vm.refresh();
  assert.equal(entry.vm.get().error, undefined);
  assert.equal(calls.vm, 3);
});

test('a batch invalidates affected lists once at completion, without fetching hidden lists', async (t) => {
  const { cache, calls } = fixture(t);
  const entry = cache.forScope(a);
  await entry.vm.load();
  const batch = [
    { state: 'Succeeded', impact: 'vm' },
    { state: 'InProgress', impact: 'vm' },
  ];
  assert.equal(settledImpact(batch), 'none');
  batch[1].state = 'Succeeded';
  entry.invalidate(settledImpact(batch));
  await entry.ip.load();
  assert.deepEqual(calls, { vm: 1, ip: 0 });
  await entry.vm.load();
  assert.deepEqual(calls, { vm: 2, ip: 0 });
  entry.invalidate('ip');
  await entry.vm.load();
  await entry.ip.load();
  assert.deepEqual(calls, { vm: 2, ip: 1 });
  assert.equal(settledImpact([{ state: 'Succeeded', impact: 'none' }]), 'none');
  assert.equal(recover([{ state: 'InProgress' }])[0].impact, 'both');
  assert.equal(recover([{ state: 'InProgress', impact: 'none' }])[0].impact, 'none');
  assert.equal(settledImpact(recover([{ state: 'Succeeded' }])), 'none');
  assert.equal(settledImpact([{ state: 'Partial', impact: 'both' }]), 'both');
  entry.invalidate('both');
  await entry.vm.load();
  await entry.ip.load();
  assert.deepEqual(calls, { vm: 3, ip: 1 });
});

test('an older response cannot override a later change or refill a cleared account', async (t) => {
  const { cache, source, values } = fixture(t);
  const entry = cache.forScope(a);
  await cache.forScope(b).vm.load();
  let resolve;
  const normal = source.list;
  source.list = () =>
    new Promise((done) => {
      resolve = done;
    });
  const old = entry.vm.load();
  await Promise.resolve();
  entry.invalidate('both');
  source.list = normal;
  await entry.vm.load();
  resolve({ vms: ['old'], public_ips: ['old'] });
  await old;
  assert.deepEqual(entry.vm.get().data.vms, ['first']);
  assert.deepEqual(entry.ip.get().data, ['one']);
  source.list = () =>
    new Promise((done) => {
      resolve = done;
    });
  const pending = entry.vm.refresh();
  await Promise.resolve();
  cache.clear('first');
  resolve({ vms: ['old'], public_ips: ['old'] });
  await pending;
  assert.equal(cache.forScope(a).vm.get().data, undefined);
  assert.equal(values.size, 2);
  cache.clear();
  assert.equal(values.size, 0);
});
