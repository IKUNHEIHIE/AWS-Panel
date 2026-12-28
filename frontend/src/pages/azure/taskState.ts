import type { Operation, Power } from '../../azure';

export type RetryAction = Power | 'delete';
export type JobRecord = Operation & {
  operation: string;
  title: string;
  vmId?: string;
  action?: RetryAction;
  queryError?: string;
  cleanupOf?: string;
};
export function recover(records: JobRecord[]) {
  // A reload after submit may lose the response. Only poll the preassigned ID.
  return records.map((r) => (r.state === 'Submitting' ? { ...r, state: 'InProgress' } : r));
}
export function reconcile(record: JobRecord, result: Operation): JobRecord {
  const next = { ...record, error: undefined, ...result, queryError: undefined };
  if (record.cleanupOf && result.resources && record.resources) {
    next.resources = record.resources.map((r) => result.resources!.find((n) => n.id === r.id) ?? r);
  }
  if (result.state !== 'InProgress') next.can_retry_cleanup = !!result.can_retry_cleanup;
  return next;
}
export function submissionError(status?: number) {
  return status && status >= 400 && status < 500 && status !== 408 ? 'Failed' : 'InProgress';
}
