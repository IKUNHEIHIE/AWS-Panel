import { regionName } from './regions';
import { VMEstimate } from './Estimate';
import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Dropdown, Input, Modal, Space, Typography } from 'antd';
import { azure, type AzureVM, type Related, type Scope } from '../../azure';
import type { Submit } from './useJobs';
import type { RetryAction } from './taskState';
import { labels, notes, kinds } from './operationLabels';

type Props = {
  scope: Scope;
  zh: boolean;
  selection: AzureVM[];
  disabled: boolean;
  submit: Submit;
  clear: () => void;
};
type Entry = { vm: AzureVM; items?: Related[]; error?: string; checked: string[]; name: string };
const allowed: Record<RetryAction, string[]> = {
  start: ['stopped', 'deallocated'],
  powerOff: ['running'],
  restart: ['running'],
  deallocate: ['running', 'stopped'],
  delete: ['running', 'stopped', 'deallocated'],
};

export default function Batch({ scope, zh, selection, disabled, submit, clear }: Props) {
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
        error:
          allowed[batch.action].includes(vm.state) && vm.vm_id
            ? undefined
            : zh
              ? '当前状态不可操作'
              : 'Action not available',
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
  }, [batch, scope, zh]);
  const targets = entries.filter((r) => !r.error);
  const ready =
    batch &&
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
      <Dropdown
        trigger={['click']}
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
      >
        <Button>
          {zh ? '批量操作' : 'Batch'} ({selection.length}) ▾
        </Button>
      </Dropdown>
      {batch && (
        <Modal
          open
          width={620}
          maskClosable={false}
          title={(zh ? '批量' : 'Batch ') + labels[batch.action][lang]}
          okButtonProps={{ disabled: !ready, danger: remove }}
          okText={(zh ? '确认操作 ' : 'Apply to ') + targets.length + (zh ? ' 台' : ' VMs')}
          onOk={confirm}
          onCancel={() => setBatch(undefined)}
        >
          <Alert showIcon type={remove ? 'error' : 'warning'} message={notes[batch.action][lang]} />
          {entries.map(({ vm, items, error, checked, name }) => (
            <div key={vm.id} style={{ marginTop: 16, overflowWrap: 'anywhere' }}>
              <Typography.Text strong>
                {vm.group} / {vm.name} · {regionName(vm.region, zh)} · {vm.state}
              </Typography.Text>
              {!error && batch.action === 'start' && <VMEstimate vm={vm} scope={scope} zh={zh} />}
              {error ? (
                <Alert type="warning" message={(zh ? '跳过 · ' : 'Skipped · ') + error} />
              ) : (
                remove &&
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
