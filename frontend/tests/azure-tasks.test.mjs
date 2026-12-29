import assert from 'node:assert/strict';
import test from 'node:test';
import { hasUnresolvedJob, recover, reconcile, submissionError } from '../src/pages/azure/taskState.ts';

test('a lost submit response resumes the original operation without replaying the request', () => {
  const [record] = recover([{ operation: 'original', title: 'reboot', state: 'Submitting' }]);
  assert.equal(record.operation, 'original');
  for (const status of [undefined, 408, 502]) assert.equal(submissionError(status), record.state);
  assert.equal(submissionError(403), 'Failed');
  const success = reconcile({ ...record, queryError: 'offline' }, { state: 'Succeeded' });
  assert.equal(success.queryError, undefined);
  assert.equal(success.state, 'Succeeded');
});

test('submitting, interrupted and indeterminate jobs block a second submission', () => {
  const original = { operation: 'op', title: 'power', state: 'Submitting' };
  const interrupted = { ...recover([original])[0], queryError: 'offline' };
  assert.equal(hasUnresolvedJob([original]), true);
  assert.equal(hasUnresolvedJob([interrupted]), true);
  assert.equal(hasUnresolvedJob([reconcile(interrupted, { state: 'Unknown' })]), true);
  assert.equal(hasUnresolvedJob([reconcile(interrupted, { state: 'Succeeded' })]), false);
  assert.equal(hasUnresolvedJob([reconcile(interrupted, { state: 'Failed' })]), false);
});

test('retrying one unfinished resource keeps confirmed deletions and retained disks visible', () => {
  const record = {
    title: 'delete',
    operation: 'retry',
    cleanupOf: 'original',
    state: 'InProgress',
    resources: [
      { id: 'nic', state: 'Deleted' },
      { id: 'disk', state: 'Retained' },
      { id: 'ip', state: 'Check', error: 'timeout' },
    ],
  };
  const next = reconcile(record, {
    state: 'Succeeded',
    resources: [{ id: 'ip', state: 'Deleted' }],
  });
  assert.deepEqual(next.resources, [
    { id: 'nic', state: 'Deleted' },
    { id: 'disk', state: 'Retained' },
    { id: 'ip', state: 'Deleted' },
  ]);
  assert.equal(next.can_retry_cleanup, false);
});
