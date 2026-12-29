import test from 'node:test';
import assert from 'node:assert/strict';
import { byAccount, scopeOverview, usableOverview } from '../src/pages/overviewData.ts';

const accounts = ['alpha', 'beta'].map((id) => ({ id, name: id, default_region: id + '-1' }));
const data = {
  fetched_at: '2026-07-31T23:55:00Z',
  include_cost: true,
  accounts: accounts.map(({ id, default_region }, i) => ({
    account_id: id, account_name: id, region: default_region, mtd_cost_usd: 4 * i,
    inventory_complete: true, idle_complete: true, ec2_running: 2 * i, lightsail_running: i,
  })),
  instances: [{ account_id: 'beta', region: 'beta-1', id: 'example' }],
  idle_resources: [{ account_id: 'beta', region: 'beta-1', resource_id: 'address' }],
};
const scoped = (scope, source = data, stale = []) =>
  scopeOverview(accounts, source, new Set(stale), scope, '2026-07');

test('incomplete snapshots cannot replace the overview and empty inventories remain valid', () => {
  assert.equal(usableOverview(null), false);
  for (const key of ['instances', 'accounts', 'idle_resources', 'fetched_at']) {
    assert.equal(usableOverview({ ...data, [key]: null }), false);
  }
  assert.equal(usableOverview({ ...data, accounts: [], instances: [], idle_resources: [] }), true);
});

test('resource index preserves display order and does not mix same-named resources across scopes', () => {
  const instances = [
    { account_id: 'alpha', region: 'alpha-1', id: 'same' },
    { account_id: 'beta', region: 'beta-1', id: 'same' },
    { account_id: 'alpha', region: 'alpha-2', id: 'old-region' },
    { account_id: 'alpha', region: 'alpha-1', id: 'second' },
  ];
  const source = { ...data, instances };
  const groups = byAccount(scoped('all', source).instances);
  assert.deepEqual(groups.get('alpha'), [instances[0], instances[3]]);
  assert.deepEqual(groups.get('beta'), [instances[1]]);
  assert.equal(byAccount(scoped('all', source, ['beta']).instances).has('beta'), false);
  assert.equal(byAccount(scoped('alpha', source).idle).size, 0);
});

test('scope applies to account rows, totals, instances and idle items, including zero', () => {
  const all = scoped('all');
  assert.equal(all.running, 3);
  assert.equal(all.cost, 4);
  assert.equal(all.idle.length, 1);
  const one = scoped('alpha');
  assert.deepEqual(one.rows.map((a) => a.account_id), ['alpha']);
  assert.equal(one.cost, 0);
  assert.equal(one.running, 0);
  assert.equal(one.idleComplete, true);
  assert.deepEqual(one.instances, []);
  assert.deepEqual(one.idle, []);
});

test('unqueried accounts and failed sources do not produce a zero or partial total', () => {
  const partial = scoped('all', { ...data, accounts: data.accounts.slice(0, 1) });
  assert.equal(partial.covered, 1);
  assert.equal(partial.running, null);
  assert.equal(partial.idleComplete, false);
  assert.equal(partial.cost, null);
  assert.deepEqual(partial.instances, []);
  const incomplete = scoped('beta', {
    ...data, accounts: [{ ...data.accounts[1], inventory_complete: false, mtd_cost_usd: null }],
  });
  assert.equal(incomplete.running, null);
  assert.equal(incomplete.cost, null);
  assert.equal(incomplete.idleComplete, true);
  assert.equal(scoped('beta', null).running, null);
});

test('new default region, stale or removed accounts cannot expose earlier resources', () => {
  const otherRegion = scopeOverview([{ ...accounts[1], default_region: 'beta-2' }], data, new Set(), 'all');
  for (const value of [otherRegion, scoped('all', data, ['beta']), scoped('removed')]) {
    assert.deepEqual(value.idle, []);
    assert.deepEqual(value.instances, []);
    assert.equal(value.running, null);
    assert.equal(value.cost, null);
  }
});

test('a prior UTC month or an unrequested bill cannot be labelled as month-to-date', () => {
  const old = scopeOverview(accounts, data, new Set(), 'all', '2026-08');
  assert.equal(old.outdated, true);
  assert.equal(old.running, 3);
  for (const view of [old, scoped('all', { ...data, include_cost: false })]) {
    assert.equal(view.cost, null);
    assert.equal(view.hasCosts, false);
    assert.equal(view.rows[1].mtd_cost_usd, null);
  }
});
