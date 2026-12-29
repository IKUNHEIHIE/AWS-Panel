import test from 'node:test';
import assert from 'node:assert/strict';
import dayjs from 'dayjs';
import {
  launchScope, newLaunchRef, pendingLaunch, updateLaunch, definitelyRejected,
} from '../src/pages/ec2/launchReview.ts';
import { billingPeriod, billingPreset, inclusiveEnd } from '../src/pages/costDates.ts';
import { launchSizes } from '../src/pages/ec2/pricing.ts';

test('Launch receipts survive reload without credentials and ignore stale updates', async () => {
  const data = new Map();
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: {
    getItem: k => data.get(k), setItem: (k, v) => data.set(k, v), removeItem: k => data.delete(k),
  } });
  const key = launchScope('a', 'region');
  const current = { ...newLaunchRef(), password: 'fake', userdata: 'test' };
  assert.match(current.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(updateLaunch(key, null, current), true);
  assert.equal(updateLaunch(key, null, newLaunchRef()), false);
  assert.equal(pendingLaunch(launchScope('a', 'other')), null);
  assert.equal(pendingLaunch(launchScope('b', 'region')), null);
  assert.deepEqual(Object.keys(JSON.parse(data.get(key))), ['id', 'startedAt']);
  const reloaded = await import('../src/pages/ec2/launchReview.ts?reload');
  assert.equal(reloaded.pendingLaunch(key).id, current.id);
  const next = newLaunchRef();
  assert.equal(updateLaunch(key, current, next), true);
  assert.equal(updateLaunch(key, current, null), false);
  assert.equal(pendingLaunch(key), next);
  assert.equal(updateLaunch(key, next, null), true);
  assert.equal(data.has(key), false);
});

test('A conflict, timeout or upstream error keeps the launch guard', () => {
  for (const status of [0, 408, 409, 500, 502, 504]) assert.equal(definitelyRejected(status), false);
  for (const status of [400, 403, 422]) assert.equal(definitelyRejected(status), true);
});

test('EC2 effective disks and batch sizes match server limits', () => {
  const form = { disk_gb: 8, count: 22, data_disk_type: 'st1', data_disk_gb: 20 };
  assert.deepEqual(launchSizes(form, 30), { disk_gb: 30, count: 20, data_disk_gb: 125 });
  assert.equal(launchSizes({ ...form, data_disk_type: 'gp3', data_disk_gb: 1 }, 8).data_disk_gb, 8);
  assert.equal(launchSizes({ ...form, data_disk_type: 'sc1', data_disk_gb: 20000 }, 8).data_disk_gb, 16384);
});

test('Cost dates count both endpoints across a year boundary and leap day', () => {
  const jan = dayjs('2026-01-01');
  assert.deepEqual(billingPeriod(billingPreset(7, jan)), { start: '2025-12-26', end: '2026-01-02' });
  assert.deepEqual(billingPeriod(billingPreset(30, jan)), { start: '2025-12-03', end: '2026-01-02' });
  assert.deepEqual(billingPeriod(billingPreset('current', jan)), { start: '2026-01-01', end: '2026-01-02' });
  assert.deepEqual(billingPeriod(billingPreset('previous', dayjs('2024-03-31'))),
    { start: '2024-02-01', end: '2024-03-01' });
  assert.equal(inclusiveEnd('2024-03-01'), '2024-02-29');
});
