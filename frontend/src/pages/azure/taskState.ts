import type { Operation, Power } from '../../azure';
import type { Impact } from './inventoryCache';

export type RetryAction = Power | 'delete';
export type JobRecord = Operation & {
  operation: string;
  title: string;
  vmId?: string;
  action?: RetryAction;
  impact?: Impact;
  queryError?: string;
  cleanupOf?: string;
};

// A lost status response is not a failed operation. Require an explicit review
// before allowing a second submission from the same view.
export function hasUnresolvedJob(rows: JobRecord[]) {
  return rows.some((r) => ['Submitting', 'InProgress', 'Unknown'].includes(r.state));
}

// Hold completed items until the last VM in a batch settles. A query interrupted
// by the network can still be resumed independently.
export function settledImpact(rows: JobRecord[]): Impact {
  if (rows.some((r) => r.state === 'Submitting' || (r.state === 'InProgress' && !r.queryError)))
    return 'none';
  const effects = new Set(rows.filter((r) => r.state !== 'InProgress').map((r) => r.impact));
  if (effects.has('both') || (effects.has('vm') && effects.has('ip'))) return 'both';
  return effects.has('vm') ? 'vm' : effects.has('ip') ? 'ip' : effects.has('idle') ? 'idle' : 'none';
}
export function recover(records: JobRecord[]): JobRecord[] {
  // A reload after submit may lose the response. Only poll the preassigned ID.
  return records.map((r) => {
    if (r.state !== 'Submitting' && r.state !== 'InProgress') return r;
    // Operations accepted before the cache was introduced have no impact field.
    return { ...r, state: 'InProgress', impact: r.impact ?? 'both' };
  });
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
