import { ActionMenu, InstanceStatus, OperationSummary, sizes } from '../instances/InstanceUI';
import { regionName } from './regions';
import { VMEstimate } from './Estimate';
import { useEffect, useState } from 'react';
import { Alert, Checkbox, Input, Modal, Space, Typography } from 'antd';
import { azure, type AzureVM, type Related, type Scope } from '../../azure';
import type { Submit } from './useJobs';
import type { RetryAction } from './taskState';
import { labels, notes, kinds } from './operationLabels';

type Props = {
  scope: Scope;
  context: string;
  zh: boolean;
  selection: AzureVM[];
  disabled: boolean;
  submit: Submit;
  clear: () => void;
};
type Entry = { vm: AzureVM; items?: Related[]; error?: string; checked: string[]; name: string; incompatible: boolean };
const allowed: Record<RetryAction, string[]> = {
  start: ['stopped', 'deallocated'],
  powerOff: ['running'],
  restart: ['running'],
  deallocate: ['running', 'stopped'],
  delete: ['running', 'stopped', 'deallocated'],
};

export default function Batch({ scope, context, zh, selection, disabled, submit, clear }: Props) {
  const lang = zh ? 0 : 1;
  const [batch, setBatch] = useState<{ action: RetryAction; targets: AzureVM[] }>();
  const [entries, setEntries] = useState<Entry[]>([]);
  const remove = batch?.action === 'delete';
  const edit = (id: string, patch: Partial<Entry>) =>
    setEntries((prev) => prev.map((r) => (r.vm.id === id ? { ...r, ...patch } : r)));
  useEffect(() => {
    if (!batch) return;
    let active = true;
    setEntries(
      batch.targets.map((vm) => ({
        vm,
        checked: [],
        name: '',
        incompatible: !allowed[batch.action].includes(vm.state) || !vm.vm_id,
      }))
    );
    if (batch.action === 'delete') {
      for (const vm of batch.targets.filter((v) => allowed.delete.includes(v.state) && v.vm_id)) {
        azure
          .preview(scope, vm)
          .then(({ resources }) => {
            if (active) edit(vm.id, { items: resources });
          })
          .catch((e) => {
            if (active) edit(vm.id, { error: e.message });
          });
      }
    }
    return () => {
      active = false;
    };
  }, [batch, scope]);
  const targets = entries.filter((r) => !r.incompatible && !r.error);
  const ready =
    batch && !disabled &&
    entries.length === batch.targets.length &&
    targets.length > 0 &&
    (!remove ||
      targets.every(
        (r) =>
          r.items &&
          r.name === r.vm.name &&
          r.items.every((i) => !i.automatic || r.checked.includes(i.id))
      ));
  function confirm() {
    if (!batch || !ready) return;
    const action = batch.action;
    submit(
      targets.map(({ vm, items, name, checked }) => ({
        title: vm.group + ' / ' + vm.name + ' · ' + labels[action][lang],
        vmId: vm.vm_id,
        action,
        impact: action === 'delete' ? 'both' : 'vm',
        run: (s) =>
          action === 'delete'
            ? azure.deleteVM(s, vm, name, items!, checked)
            : azure.power(s, vm, action),
      }))
    );
    setBatch(undefined);
    clear();
  }
  return (
    <>
      <ActionMenu
        zh={zh}
        count={selection.length}
        disabled={disabled || !selection.length}
        menu={{
          items: Object.keys(allowed).map((key) => ({
            key,
            label: labels[key as RetryAction][lang],
            danger: key === 'delete',
          })),
          onClick: ({ key }) => {
            setEntries([]);
            setBatch({ action: key as RetryAction, targets: selection });
          },
        }}
      />
      {batch && (
        <Modal
          open
          className="instance-dialog"
          width={sizes.batch}
          maskClosable={false}
          title={(zh ? '批量' : 'Batch ') + labels[batch.action][lang]}
          okButtonProps={{ disabled: !ready, danger: remove || batch.action === 'powerOff' }}
          okText={(zh ? '确认' : 'Confirm ') + labels[batch.action][lang] + ' (' + targets.length + ')'}
          cancelText={zh ? '取消' : 'Cancel'}
          onOk={confirm}
          onCancel={() => setBatch(undefined)}
        >
          <OperationSummary zh={zh} context={context} selected={entries.length} count={targets.length} />
          <Alert showIcon type={remove ? 'error' : 'warning'} message={notes[batch.action][lang]} />
          {entries.map(({ vm, items, incompatible, error, checked, name }) => (
            <div key={vm.id} style={{ marginTop: 16, overflowWrap: 'anywhere' }}>
              <Space wrap>
                <Typography.Text strong>{vm.name}</Typography.Text>
                <Typography.Text type="secondary">{vm.group} · {regionName(vm.region, zh)}</Typography.Text>
                <InstanceStatus state={vm.state} zh={zh} azure />
                {incompatible && <Typography.Text type="warning">
                  {zh ? '跳过 · 当前状态不可操作' : 'Skipped · incompatible state'}
                </Typography.Text>}
              </Space>
              {!incompatible && !error && batch.action === 'start' && <VMEstimate vm={vm} scope={scope} zh={zh} />}
              {error ? (
                <Alert type="warning" message={(zh ? '跳过 · ' : 'Skipped · ') + error} />
              ) : (
                !incompatible && remove &&
                (!items ? (
                  zh ? (
                    '正在核对资源…'
                  ) : (
                    'Checking resources…'
                  )
                ) : (
                  <Space direction="vertical" style={{ width: '100%' }}>
                    {items.map((i) => (
                      <Checkbox
                        key={i.id}
                        checked={checked.includes(i.id)}
                        disabled={!i.selectable || (!!i.parent && !checked.includes(i.parent))}
                        onChange={(e) =>
                          edit(vm.id, {
                            checked: e.target.checked
                              ? [...checked, i.id]
                              : checked.filter(
                                  (id) =>
                                    id !== i.id &&
                                    !items.some((c) => c.id === id && c.parent === i.id)
                                ),
                          })
                        }
                      >
                        {kinds[i.kind][lang]} · {i.id.split('/')[4]} / {i.id.split('/').pop()}
                        {i.automatic && (zh ? '（自动删除，须确认）' : ' (auto-delete, confirm)')}
                        {!i.selectable && (zh ? '（保留）' : ' (retained)')}
                      </Checkbox>
                    ))}
                    <Input
                      autoComplete="off"
                      value={name}
                      onChange={(e) => edit(vm.id, { name: e.target.value })}
                      placeholder={(zh ? '输入名称确认删除 ' : 'Type name to delete ') + vm.name}
                    />
                  </Space>
                ))
              )}
            </div>
          ))}
        </Modal>
      )}
    </>
  );
}
