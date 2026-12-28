import assert from 'node:assert/strict';
import test from 'node:test';
import { createQuotaCache } from '../src/pages/azure/quotaCache.ts';
import { quotaSummary } from '../src/pages/azure/quotaSummary.ts';
import { matchesQuota, quotaLabel, relevantQuotas } from '../src/pages/azure/quotaView.ts';

test('quota cache isolates scope and region, and invalidation survives a reload', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const values = new Map();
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
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, 'sessionStorage', previous)
      : delete globalThis.sessionStorage
  );
  const calls = [];
  const source = {
    async subscriptionInfo(scope) {
      calls.push('subscription:' + scope.subscription);
      return { info: { name: scope.subscription } };
    },
    async quota(scope, region) {
      calls.push(scope.account_id + ':' + scope.subscription + ':' + region);
      return { region, usage: [] };
    },
    async sizes(scope, region) {
      calls.push('sizes:' + scope.account_id + ':' + scope.subscription + ':' + region);
      return [{ name: 'Standard_B2ats_v2', family: 'standardBasv2Family', premium: true }];
    },
  };
  const a = { account_id: 'a', subscription: 'one' };
  const b = { account_id: 'b', subscription: 'one' };
  const c = { account_id: 'a', subscription: 'two' };
  const cache = createQuotaCache(source);
  await Promise.all([
    cache.forScope(a).region('eastus').load(),
    cache.forScope(a).region('eastus').load(),
  ]);
  await cache.forScope(a).region('japaneast').load();
  await cache.forScope(b).region('eastus').load();
  await cache.forScope(c).region('eastus').load();
  assert.equal(calls.length, 4);
  const restored = createQuotaCache(source);
  await restored.forScope(a).region('eastus').load();
  assert.equal(calls.length, 4);
  cache.forScope(a).invalidateUsage();
  const after = createQuotaCache(source);
  await after.forScope(a).region('japaneast').load();
  await after.forScope(b).region('eastus').load();
  assert.equal(calls.length, 5);
  assert.equal(calls.at(-1), 'a:one:japaneast');
  cache.clear('a');
  assert.ok([...values.keys()].every((key) => !key.startsWith('azure_capabilities_v1:a:')));
});

test('size metadata is shared within a scope and reused after a reload', async (t) => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
  const values = new Map();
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
  t.after(() =>
    previous
      ? Object.defineProperty(globalThis, 'sessionStorage', previous)
      : delete globalThis.sessionStorage
  );
  let requests = 0;
  const source = {
    async sizes(scope, region) {
      requests++;
      return [{ name: scope.account_id + region }];
    },
  };
  const a = { account_id: 'a', subscription: 'one' };
  const b = { account_id: 'b', subscription: 'one' };
  const cache = createQuotaCache(source);
  await Promise.all([
    cache.forScope(a).sizes('japaneast').load(),
    cache.forScope(a).sizes('japaneast').load(),
  ]);
  await createQuotaCache(source).forScope(a).sizes('japaneast').load();
  assert.equal(requests, 1);
  await cache.forScope(b).sizes('japaneast').load();
  assert.equal(requests, 2);
  cache.forScope(a).invalidateUsage();
  await cache.forScope(a).sizes('japaneast').load();
  assert.equal(requests, 2);
  await cache.forScope(a).sizes('japaneast').refresh();
  assert.equal(requests, 3);
  cache.clear('a');
  await createQuotaCache(source).forScope(a).sizes('japaneast').load();
  assert.equal(requests, 4);
});

test('common view includes true SKU families and used families without hiding data from search', () => {
  const row = (name, current = 0, label = name) => ({
    name,
    label,
    current,
    limit: 4,
    remaining: 4 - (current ?? 0),
  });
  const rows = [
    row('unusedFamily'),
    row('standardBasv2Family', 0, 'Standard Basv2 Family vCPUs'),
    row('someUsedFamily', 2),
    row('selectedFamily'),
    row('availabilitySets', 3),
    row('lowPriorityCores'),
    row('cores'),
    row('unknownFamily', null),
  ];
  const sizes = [
    { name: 'Standard_B2ats_v2', family: 'standardBasv2Family', premium: true },
    { name: 'Other', family: 'selectedFamily', premium: false },
    { name: 'Standard_B2pts_v2', family: 'unusedFamily', premium: false },
  ];
  const common = relevantQuotas(rows, sizes, 'Other');
  assert.deepEqual(
    common.map((item) => item.row.name),
    ['cores', 'lowPriorityCores', 'selectedFamily', 'standardBasv2Family', 'someUsedFamily']
  );
  assert.deepEqual(common[2].reasons, ['selected']);
  assert.deepEqual(common[3].reasons, ['preset']);
  assert.deepEqual(common[4].reasons, ['used']);
  assert.equal(quotaLabel(rows[1], true), 'Standard Basv2 系列 vCPU');
  assert.equal(quotaLabel(rows[1], false), 'Standard Basv2 Family vCPUs');
  assert.ok(
    rows
      .filter((item) => matchesQuota(item, 'availability', true))
      .some((item) => item.name === 'availabilitySets')
  );
  assert.ok(
    rows
      .filter((item) => matchesQuota(item, 'basv2 系列', true))
      .some((item) => item.name === 'standardBasv2Family')
  );
  assert.ok(!relevantQuotas(rows, [], 'Other').some((item) => item.row.name === 'selectedFamily'));
  assert.equal(rows.length, 8);
});

test('quota warning compares exact family, reports missing values and handles spot separately', () => {
  const sku = { name: 'sample', cpu: '2', family: 'standardBSFamily' };
  const q = {
    region: 'eastus',
    usage: [
      { name: 'cores', label: 'Regional', current: 1, limit: 4, remaining: 3 },
      { name: 'standardBSFamily', label: 'B family', current: 1, limit: 2, remaining: 1 },
      { name: 'lowPriorityCores', label: 'Spot', current: 0, limit: 4, remaining: 4 },
    ],
  };
  assert.equal(quotaSummary(q, sku, false).insufficient, true);
  assert.equal(quotaSummary(q, sku, true).insufficient, false);
  assert.equal(quotaSummary(q, sku, true).missing, false);
  assert.equal(quotaSummary(q, { ...sku, family: 'other' }, false).missing, true);
  assert.equal(quotaSummary(q, { ...sku, cpu: undefined }, false).missing, true);
  assert.equal(quotaSummary({ ...q, usage: q.usage.slice(0, 1) }, sku, true).missing, true);
});
