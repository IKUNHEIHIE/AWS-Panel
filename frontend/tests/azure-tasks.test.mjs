import assert from 'node:assert/strict';
import test from 'node:test';
import { recover, reconcile, submissionError } from '../src/pages/azure/taskState.ts';

test('a lost submit response resumes the original operation without replaying the request', () => {
  const [record] = recover([{ operation: 'original', title: 'reboot', state: 'Submitting' }]);
  assert.equal(record.operation, 'original');
  for (const status of [undefined, 408, 502]) assert.equal(submissionError(status), record.state);
  assert.equal(submissionError(403), 'Failed');
  const success = reconcile({ ...record, queryError: 'offline' }, { state: 'Succeeded' });
  assert.equal(success.queryError, undefined);
  assert.equal(success.state, 'Succeeded');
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
