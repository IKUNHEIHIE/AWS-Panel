import assert from 'node:assert/strict';
import test from 'node:test';
import { newLaunchIdentity } from '../src/pages/azure/launchDefaults.ts';
import { eligible, powerRequest } from '../src/pages/ec2/actions.ts';
import { createEc2Inventory } from '../src/pages/ec2/inventory.ts';
import {
  DEFAULT_EBS_RATES,
  effectiveMonthlyUsdNum,
  launchEstimate,
} from '../src/pages/ec2/pricing.ts';

test('each Azure launch gets independent names and a strong password', () => {
  const identities = Array.from({ length: 100 }, newLaunchIdentity);
  for (const { name, group, auth, password, create_group } of identities) {
    assert.match(name, /^vm-[a-f0-9]{12}$/);
    assert.match(group, /^rg-[a-f0-9]{12}$/);
    assert.equal(create_group, true);
    assert.equal(auth, 'password');
    assert.equal(password.length, 20);
    assert.ok([/[a-z]/, /[A-Z]/, /[0-9]/, /[^a-zA-Z0-9]/].every((re) => re.test(password)));
  }
  for (const key of ['name', 'group', 'password']) {
    assert.equal(new Set(identities.map((i) => i[key])).size, identities.length);
  }
});

test('EC2 row actions ignore the selection and batch confirmation uses a snapshot', () => {
  const a = { instance_id: 'i-a', state: 'stopped' },
    b = { instance_id: 'i-b', state: 'running' };
  const selection = [a];
  assert.deepEqual(powerRequest('reboot', selection, b), {
    action: 'reboot',
    rows: [b],
    batch: false,
  });
  const batch = powerRequest('start', selection);
  selection.push(b);
  assert.deepEqual(batch, { action: 'start', rows: [a], batch: true });
  for (const action of ['start', 'stop', 'reboot', 'terminate']) {
    assert.equal(eligible(action, 'terminated'), false);
    assert.equal(eligible(action, 'shutting-down'), false);
    assert.equal(eligible(action, a.state), action === 'start' || action === 'terminate');
    assert.equal(eligible(action, b.state), action !== 'start');
  }
});

test('EC2 price summary accounts for quantity, disk types, public IPv4 and Spot', () => {
  const size = { instance_type: 't3.micro' };
  const config = { disk_gb: 8, count: 2, data_disk_gb: 125, data_disk_type: '' };
  const normal = effectiveMonthlyUsdNum(size, false, undefined, { monthly: 9.64 });
  const spot = effectiveMonthlyUsdNum(size, true, { min_monthly: 3 }, { monthly: 9.64 });
  const first = launchEstimate(normal, DEFAULT_EBS_RATES, config);
  assert.equal(first.disks, 0.64);
  assert.equal(first.ipv4, 3.65);
  assert.equal(first.total.toFixed(2), '27.86');
  const second = launchEstimate(spot, DEFAULT_EBS_RATES, { ...config, data_disk_type: 'gp3' });
  assert.equal(second.total.toFixed(2), '34.58');
});

test('EC2 cache isolates accounts and regions, shares requests, and retries only on demand', async () => {
  const calls = [];
  let fail = false;
  const cache = createEc2Inventory(async (region, traffic, account) => {
    calls.push([account, region, traffic]);
    if (fail) throw Error('offline');
    return { instances: [account + region] };
  });
  const a = cache.forRegion('one', 'east');
  await Promise.all([a.load(), a.load()]);
  await cache.forRegion('two', 'east').load();
  await cache.forRegion('one', 'west').load();
  await cache.forRegion('one', 'east').load();
  assert.deepEqual(calls, [
    ['one', 'east', true],
    ['two', 'east', true],
    ['one', 'west', true],
  ]);
  fail = true;
  await a.refresh();
  await a.load();
  assert.equal(calls.length, 4);
  assert.deepEqual(a.get().data, ['oneeast']);
  assert.equal(a.get().error, 'offline');
  fail = false;
  a.invalidate();
  await a.load();
  assert.equal(calls.length, 5);
  assert.equal(a.get().error, undefined);
  const other = cache.forRegion('two', 'east');
  cache.clear('one');
  assert.notEqual(cache.forRegion('one', 'east'), a);
  assert.equal(cache.forRegion('two', 'east'), other);
  cache.clear();
  assert.notEqual(cache.forRegion('two', 'east'), other);
});
