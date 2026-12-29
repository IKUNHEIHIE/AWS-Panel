import test from 'node:test';
import assert from 'node:assert/strict';
import { launchProgress, progressLimitMs } from '../src/pages/ec2/launchProgress.ts';

const row = { instance_id: 'i-one', state: 'running', public_ip: '192.0.2.1' };
const other = { ...row, instance_id: 'i-two' };
const ids = ['i-one', 'i-two'];

test('progress matches only the original batch, in request order', () => {
  const partial = launchProgress(ids, [row, row, { ...row, instance_id: 'i-other' }], 2000);
  assert.deepEqual(partial.matched, [row]);
  assert.equal(partial.polling, true);
  const ready = launchProgress(ids, [other, row], progressLimitMs);
  assert.deepEqual(ready.matched, [row, other]);
  assert.equal(ready.polling, false);
  assert.equal(ready.pause, undefined);
});

test('a missing instance or address pauses polling without reporting success', () => {
  for (const rows of [[row], [row, { ...other, public_ip: '' }], []]) {
    assert.equal(launchProgress(ids, rows, progressLimitMs - 1).polling, true);
    const result = launchProgress(ids, rows, progressLimitMs);
    assert.equal(result.polling, false);
    assert.equal(result.pause, 'timeout');
  }
});

test('a stopped or terminating instance interrupts the progress check', () => {
  for (const state of ['stopping', 'stopped', 'shutting-down', 'terminated']) {
    const result = launchProgress(ids, [row, { ...other, state }], 1000);
    assert.equal(result.pause, 'inactive');
    assert.equal(result.polling, false);
  }
});
