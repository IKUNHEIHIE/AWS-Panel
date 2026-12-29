import assert from 'node:assert/strict';
import test from 'node:test';
import { filterAuditLogs } from '../src/pages/auditFilter.ts';
import { lightsailProgress } from '../src/pages/lightsailProgress.ts';
import { createAwsRegions } from '../src/pages/instances/awsRegions.ts';

test('CloudFront lists are account-scoped and a successful empty ACM response is reusable', async () => {
  let calls = 0;
  const cache = createAwsRegions(account => ({
    listCloudFront: async () => ({ distributions: [account] }),
    listCloudFrontCerts: async () => {
      calls++;
      return { certificates: [] };
    },
  }));
  const first = cache.forCloudFront('one');
  const second = cache.forCloudFront('two');
  await Promise.all([first.certificates.load(), first.certificates.load(), second.distributions.refresh()]);
  await cache.forCloudFront('one').certificates.load();
  assert.equal(calls, 1);
  assert.deepEqual(first.certificates.get().data, []);
  assert.deepEqual(second.distributions.get().data, ['two']);
  assert.equal(first.distributions.get().data, undefined);
  first.certificates.invalidate();
  await first.certificates.load();
  assert.equal(calls, 2);
});

test('refresh failures retain the last bucket list for only the corresponding account and region', async () => {
  let fail = false;
  const cache = createAwsRegions(owner => ({
    listLightsailBuckets: async region => {
      if (fail) throw new Error('unavailable');
      return { buckets: [owner + region], bundles: [] };
    },
  }));
  const list = cache.forRegion('A', 'east').buckets;
  await list.refresh();
  fail = true;
  await list.refresh();
  assert.equal(list.get().error, 'unavailable');
  assert.deepEqual(list.get().data.buckets, ['Aeast']);
  assert.equal(cache.forRegion('A', 'west').buckets.get().data, undefined);
  assert.equal(cache.forRegion('B', 'east').buckets.get().data, undefined);
  fail = false;
  await list.refresh();
  assert.equal(list.get().error, undefined);
});

test('changing credentials discards late distribution, ACM and bucket responses', async () => {
  const cache = createAwsRegions(() => ({
    listCloudFront: async () => ({ distributions: ['old'] }),
    listCloudFrontCerts: async () => ({ certificates: ['old'] }),
    listLightsailBuckets: async () => ({ buckets: ['old'] }),
  }));
  const lists = () => [...Object.values(cache.forCloudFront('rotated')), cache.forRegion('rotated', 'east').buckets];
  const original = lists();
  const pending = original.map(list => list.refresh());
  await Promise.resolve();
  cache.clear('rotated');
  await Promise.all(pending);
  for (const list of [...original, ...lists()]) assert.equal(list.get().data, undefined);
});

test('Lightsail launch progress requires all requested names with public IPv4 or IPv6', () => {
  const names = ['one', 'two'];
  const running = { name: 'one', state: { name: 'running' }, publicIpAddress: '192.0.2.1' };
  const second = { name: 'two', state: { name: 'running' }, ipv6Addresses: ['2001:db8::2'] };
  const unrelated = { ...running, name: 'three' };
  const partial = lightsailProgress(names, [running, unrelated, running], 4000);
  assert.equal(partial.ready, false);
  assert.equal(partial.paused, false);
  const complete = lightsailProgress(names, [running, unrelated, second], 181000);
  assert.equal(complete.ready, true);
  assert.equal(complete.paused, false);
  assert.deepEqual(complete.trackedInstances, [running, second]);
});

test('Lightsail stops automatic checks on timeout or stop, and permits a later successful check', () => {
  const row = { name: 'one', state: { name: 'running' } };
  assert.equal(lightsailProgress(['one'], [row], 180000).paused, true);
  assert.equal(lightsailProgress(['one'], [{ ...row, state: { name: 'stopped' } }], 0).paused, true);
  assert.equal(lightsailProgress(['one'], [{ ...row, publicIpAddress: '192.0.2.1' }], 181000).ready, true);
});

test('audit filters recognize Azure actions and combine module, failure and case-insensitive search', () => {
  const rows = ['Azure.DeleteRule', 'Azure.SaveAccount', 'lightsail:firewall_add', 'vpc:open_sg',
    'auth:login', 'settings:proxy_delete', 'ec2:launch'].map((action, index) =>
    ({ action, ok: index !== 0, region: 'Tokyo', target: 'vm-' + index, detail: 'Info' }));
  assert.deepEqual(filterAuditLogs(rows, 'azure', false, ''), rows.slice(0, 2));
  assert.deepEqual(filterAuditLogs(rows, 'firewall', false, ''), [rows[0], rows[2], rows[3]]);
  assert.deepEqual(filterAuditLogs(rows, 'firewall', true, ' tokYO '), [rows[0]]);
  assert.deepEqual(filterAuditLogs(rows, 'misc', false, 'info'), [rows[1], rows[5]]);
  assert.deepEqual(filterAuditLogs(rows, 'auth', false, 'Vm-4'), [rows[4]]);
  assert.deepEqual(filterAuditLogs(rows, 'ec2', true, 'launch'), []);
});
