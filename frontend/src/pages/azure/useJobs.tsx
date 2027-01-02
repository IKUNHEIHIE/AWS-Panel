import { useEffect, useRef, useState } from 'react';
import { Alert, Button, Popconfirm, Space, Typography } from 'antd';
import { azure, inventory, quotaCache, type Scope } from '../../azure';
import type { Impact } from './inventoryCache';
import { ApiError } from '../../api';
import { readSession, writeSession } from '../../storage';
import {
  hasUnresolvedJob,
  reconcile,
  recover,
  settledImpact,
  submissionError,
  type JobRecord,
  type RetryAction,
} from './taskState';

export type Work = {
  title: string;
  vmId?: string;
  action?: RetryAction;
  impact: Impact;
  run: (scope: Scope) => Promise<{ operation: string }>;
};
export type Submit = (work: Work[], replace?: string) => void;
export function useJobs(zh: boolean, scope: Scope, area: 'vm' | 'ip' | 'idle') {
  const lists = inventory.forScope(scope);
  const key = 'azure_tasks_' + area + '_' + scope.account_id + '_' + scope.subscription;
  const [rows, setRows] = useState<JobRecord[]>(() => {
    const saved = readSession<{ rows?: JobRecord[] }>(key, {});
    if (saved.rows) return recover(saved.rows);
    // A tab may have submitted a single VM operation before upgrading the panel.
    if (area !== 'vm') return [];
    const previous = readSession<{ task?: JobRecord & { name: string } }>(
      'azure_op_' + scope.account_id + '_' + scope.subscription,
      {}
    ).task;
    return previous
      ? recover([{ ...previous, title: previous.name + ' · ' + previous.action }])
      : [];
  });
  const current = useRef(rows);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  function save(next: JobRecord[]) {
    if (!mounted.current) return;
    current.current = next;
    writeSession(key, { rows: next });
    setRows(next);
  }
  function update(id: string, change: (r: JobRecord) => JobRecord) {
    save(current.current.map((r) => (r.operation === id ? change(r) : r)));
  }
  const submit: Submit = (work, replace) => {
    if (!mounted.current || !work.length || hasUnresolvedJob(current.current)) return;
    const pending = work.map(({ title, vmId, action, impact }): JobRecord => ({
      title,
      vmId,
      action,
      impact,
      state: 'Submitting',
      operation: Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
        b.toString(16).padStart(2, '0')
      )
        .join('')
        .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5'),
    }));
    const old = current.current.find((r) => r.operation === replace);
    if (old?.can_retry_cleanup) {
      pending[0].resources = old.resources;
      pending[0].cleanupOf =
        old.state === 'Failed' && old.cleanupOf ? old.cleanupOf : old.operation;
    }
    save([...current.current.filter((r) => r.operation !== replace), ...pending]);
    work.forEach(async (w, i) => {
      const id = pending[i].operation;
      try {
        const { operation } = await w.run({ ...scope, operation_id: id });
        if (!operation) throw new Error('Missing operation ID');
        update(id, (r) => ({ ...r, operation, state: 'InProgress' }));
      } catch (e) {
        const state = submissionError(e instanceof ApiError ? e.status : undefined);
        update(id, (r) => ({
          ...r,
          state,
          impact: state === 'Failed' ? undefined : r.impact,
          error: state === 'Failed' ? String((e as Error).message) : undefined,
          // A transport failure can mean the server accepted the request.
          // Continue polling the original operation before offering a manual retry.
          queryError: undefined,
          can_retry_cleanup: state === 'Failed' && !!r.cleanupOf,
        }));
      }
    });
  };
  const polling = rows.some((r) => r.state === 'InProgress' && !r.queryError);
  const active = hasUnresolvedJob(rows);
  useEffect(() => {
    if (!polling) return;
    let disposed = false;
    let timer: number;
    async function poll() {
      const active = current.current.filter((r) => r.state === 'InProgress' && !r.queryError);
      await Promise.all(
        active.map(async (r) => {
          try {
            const result = await azure.operation(scope, r.operation);
            if (!disposed) update(r.operation, (prev) => reconcile(prev, result));
          } catch (e) {
            if (disposed) return;
            const message = (e as Error).message;
            if (e instanceof ApiError && e.status === 404) {
              update(r.operation, (prev) => ({ ...prev, state: 'Unknown', error: message }));
            } else {
              update(r.operation, (prev) => ({ ...prev, queryError: message }));
            }
          }
        })
      );
      if (!disposed) {
        timer = window.setTimeout(poll, 3500);
      }
    }
    timer = window.setTimeout(poll, 1000);
    return () => {
      disposed = true;
      window.clearTimeout(timer);
    };
  }, [scope, key, polling]);
  useEffect(() => {
    const impact = settledImpact(current.current);
    if (impact === 'none') return;
    lists.invalidate(impact);
    if (area !== 'ip' && (impact === 'vm' || impact === 'both'))
      quotaCache.forScope(scope).invalidateUsage();
    save(current.current.map((r) => (r.state === 'InProgress' ? r : { ...r, impact: undefined })));
  }, [rows, lists]);

  const states: Record<string, string> = zh
    ? {
        Submitting: '提交中',
        InProgress: '进行中',
        Succeeded: '已完成',
        Failed: '失败',
        Partial: '部分完成',
        Unknown: '结果待核查',
      }
    : {};
  const panel = (retry?: (r: JobRecord) => void) =>
    rows.length > 0 && (
      <Space direction="vertical" style={{ width: '100%', marginBottom: 12 }}>
        {rows.map((r) => {
          const waiting = ['Submitting', 'InProgress'].includes(r.state);
          const key = r.operation;
          const check = r.state === 'Unknown' || !!r.queryError;
          return (
            <Alert
              key={key}
              showIcon
              type={
                check
                  ? 'warning'
                  : waiting
                    ? 'info'
                    : r.state === 'Succeeded'
                      ? 'success'
                      : r.state === 'Failed'
                        ? 'error'
                        : 'warning'
              }
              message={
                r.title +
                ' · ' +
                (r.queryError
                  ? zh
                    ? '查询中断'
                    : 'Check interrupted'
                  : states[r.state] || r.state)
              }
              description={
                <>
                  {r.error && <div>{r.error}</div>}
                  {r.state === 'Succeeded' && (r.ipv4 || r.ipv6) && (
                    <Typography.Text copyable style={{ overflowWrap: 'anywhere' }}>
                      {r.ipv4 || r.ipv6}
                    </Typography.Text>
                  )}
                  {r.resources?.map((res) => (
                    <div style={{ overflowWrap: 'anywhere' }} key={res.id}>
                      {zh
                        ? { Deleted: '已删除', Retained: '保留', Check: '待核查' }[res.state]
                        : res.state}{' '}
                      · {res.id.split('/').slice(-2).join('/')} {res.error}
                    </div>
                  ))}
                  {check && (
                    <div>
                      {r.queryError}{' '}
                      {zh
                        ? '请核对当前状态，勿重复提交。'
                        : 'Verify current state before submitting again.'}
                      <Typography.Text copyable>{key}</Typography.Text>
                    </div>
                  )}
                  {r.queryError && (
                    <Button
                      type="link"
                      onClick={() => update(key, (prev) => ({ ...prev, queryError: undefined }))}
                    >
                      {zh ? '重试查询' : 'Retry status'}
                    </Button>
                  )}
                  {r.state === 'Unknown' && (
                    <Button type="link" onClick={lists[area].refresh}>
                      {zh ? '刷新云端状态' : 'Refresh cloud state'}
                    </Button>
                  )}
                  {check && (
                    <Popconfirm
                      title={
                        zh
                          ? '已在云端核对结果？移除记录不会取消云端操作。'
                          : 'Verified the result in Azure? Removing this record does not cancel the operation.'
                      }
                      okText={zh ? '已核对' : 'Verified'}
                      cancelText={zh ? '取消' : 'Cancel'}
                      onConfirm={() => {
                        if (r.impact) {
                          lists.invalidate(r.impact);
                          if (r.impact === 'both' || r.impact === 'vm')
                            quotaCache.forScope(scope).invalidateUsage();
                        }
                        save(current.current.filter((item) => item.operation !== key));
                      }}
                    >
                      <Button type="link">
                        {zh ? '核对后移除记录' : 'Dismiss after verification'}
                      </Button>
                    </Popconfirm>
                  )}
                  {r.can_retry_cleanup && (
                    <Button
                      type="link"
                      disabled={active}
                      onClick={() =>
                        submit(
                          [
                            {
                              title: r.title,
                              impact: 'ip',
                              run: (s) =>
                                azure.retryCleanup(
                                  s,
                                  r.cleanupOf && r.state === 'Failed' ? r.cleanupOf : key
                                ),
                            },
                          ],
                          key
                        )
                      }
                    >
                      {zh ? '仅重试未清理的资源' : 'Retry pending cleanup only'}
                    </Button>
                  )}
                  {r.state === 'Failed' && r.action && r.vmId && retry && !r.cleanupOf && (
                    <Button type="link" disabled={active} onClick={() => retry(r)}>
                      {zh ? '重新检查并重试' : 'Review and retry'}
                    </Button>
                  )}
                </>
              }
              closable={!check && !waiting && !(active && r.impact)}
              onClose={() => {
                save(current.current.filter((item) => item.operation !== key));
              }}
            />
          );
        })}
        {rows.length > 1 && (
          <Button
            size="small"
            disabled={active}
            onClick={() => save(current.current.filter((r) => r.state !== 'Succeeded'))}
          >
            {zh ? '清除已完成任务' : 'Clear completed'}
          </Button>
        )}
      </Space>
    );
  return { rows, submit, panel, active };
}
