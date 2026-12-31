import assert from 'node:assert/strict';
import test from 'node:test';
import {
  awsItems, azureItems, cloudNotices, filterAccounts, providerTotals,
} from '../src/pages/cloudOverviewData.ts';

const now = Date.now();
const end = days => new Date(now + days * 86400000).toISOString();
const account = { id: 'aws', name: 'Tokyo', default_region: 'ap-northeast-1', note: 'staging' };
const scope = { account_id: account.id, region: account.default_region };
const aws = {
  fetched_at: '2026-01-15', include_cost: true,
  accounts: [{ ...scope, ec2_running: 2, lightsail_running: 1, inventory_complete: true,
    idle_complete: true, mtd_cost_usd: 0, credits_expiration: end(5), remaining_credits_usd: 3 }],
  instances: [{ ...scope, id: 'i-2', public_ip: '192.0.2.10' }],
  idle_resources: [{ ...scope, resource_id: 'vol-2' }],
};
const vm = { id: 'vm', name: 'Node', state: 'running', region: 'japaneast', public_ips: ['2001:db8::1'] };
const report = {
  month: '2026-01', kind: 'student', grant: { remaining: 4, end: end(8), currency: 'USD' },
  rows: [1, 1, 1, 5].map((cost, index) => ({
    currency: 'USD', cost, date: '2026-01-0' + (index + 1), category: 'Compute', item: 'VM',
  })).concat({ currency: 'EUR', cost: 1, date: '2026-01-01' }),
};
function source(id, subscription, options = {}) {
  // Only the get() observer interface is available to the overview.
  const list = (data, overrides) => ({ get: () => ({ data, updatedAt: now, ...overrides }) });
  return {
    account: { id, name: 'Development' }, sub: { name: 'Lab', id: subscription },
    lists: {
      vm: list({ vms: [vm, { ...vm, state: 'stopped' }] }, options.vm),
      idle: list({ machines: [vm], disks: [{ name: 'disk' }], ips: [], errors: {} }, options.idle),
      ip: list([{ address: '198.51.100.3' }]),
      costs: list(report, options.bill), plan: list(options.plan),
    },
  };
}

test('AWS combines running EC2 and Lightsail in the default region and keeps a known zero bill', () => {
  const rows = awsItems([account, { ...account, id: 'empty' }], aws, new Set(), '2026-01');
  const summary = providerTotals(rows);
  assert.deepEqual(summary.running, { count: 1, value: 3 });
  assert.deepEqual(summary.regions, [[scope.region, 3]]);
  assert.equal(summary.billed, 1);
  assert.equal(summary.costs.get('USD'), 0);
  assert.equal(cloudNotices(rows).expiry[0].expiresIn, 5);
  assert.equal(cloudNotices(rows).idle.length, 1);
});

test('new month, invalidated AWS account and missing inventory never count as current data', () => {
  assert.equal(awsItems([account], aws, new Set(), '2026-02')[0].costs.size, 0);
  const stale = awsItems([account], aws, new Set(['aws']), '2026-01');
  const totals = providerTotals(stale);
  assert.equal(totals.running.value, undefined);
  assert.equal(totals.idle.value, undefined);
  assert.equal(totals.billed, 0);
  assert.deepEqual(totals.regions, []);
  assert.deepEqual(stale[0].resources, []);
  assert.equal(providerTotals([]).idle.value, undefined);
});

test('Azure counts shared subscriptions once using the newest VM scope, with separate currency totals', () => {
  const { items, counted } = azureItems([
    source('old', 'Sub', { vm: { updatedAt: now - 1 } }),
    source('new', 'sub'), source('other', 'second'),
  ]);
  assert.equal(items.length, 3);
  assert.deepEqual(counted.map(r => r.account), ['new', 'other']);
  const totals = providerTotals(counted);
  assert.equal(totals.total, 2);
  assert.deepEqual(totals.regions, [['japaneast', 2]]);
  assert.equal(totals.running.value, 2);
  assert.deepEqual([...totals.costs], [['USD', 16], ['EUR', 2]]);
  assert.equal(cloudNotices(counted).idle.length, 2);
  assert.equal(cloudNotices(counted).spike.length, 2);
});

test('missing, failed and expired snapshots cannot create totals or current spike alerts', () => {
  const { counted } = azureItems([
    source('a', 'a', { vm: { stale: true }, idle: { stale: true }, bill: { error: 'failed' } }),
    source('b', 'b', { vm: { data: { vms: [vm], partial: true } },
      idle: { data: { machines: [], disks: [], ips: [], errors: { disk: 'denied' } } },
      bill: { updatedAt: now - 86400001 }, plan: { kind: 'paid' } }),
  ]);
  const totals = providerTotals(counted);
  assert.equal(totals.running.value, undefined);
  assert.equal(totals.idle.value, undefined);
  assert.equal(totals.billed, 1);
  assert.deepEqual(cloudNotices(counted), { idle: [], expiry: [], spike: [] });
});

test('alerts select relevant accounts and a search can narrow results by IP, note or resource', () => {
  const rows = [...azureItems([source('new', 'sub')]).items,
    ...awsItems([account], aws, new Set(), '2026-01')];
  const notices = cloudNotices(rows);
  assert.deepEqual(notices.expiry.map(r => r.expiresIn), [5, 8]);
  assert.equal(filterAccounts(notices.spike, 'AWS', '').length, 0);
  assert.equal(filterAccounts(notices.idle, 'all', '2001:db8')[0].account, 'new');
  assert.equal(filterAccounts(rows, 'Azure', '198.51.100')[0].account, 'new');
  for (const query of ['staging', '192.0.2', 'vol-2']) {
    assert.equal(filterAccounts(rows, 'all', query)[0].account, account.id);
  }
  assert.equal(filterAccounts(rows, 'all', '').length, 2);
});
