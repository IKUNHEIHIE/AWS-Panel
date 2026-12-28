import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Dropdown, Input, Modal, Select, Space, Typography } from 'antd';
import { DownOutlined } from '@ant-design/icons';
import {
  azure,
  type AzureVM,
  type Scope,
  type Operation,
  type Power,
  type Related,
  type IpOptions,
} from '../../azure';
import { readSession, writeSession } from '../../storage';

type Action = Power | 'delete' | 'ip';
type Task = Operation & { operation: string; name: string; action: Action };
type Choice = { vm: AzureVM; action: Action };
const labels = {
  ip: ['更换公网 IPv4', 'Change public IPv4'],
  start: ['启动', 'Start'],
  restart: ['重启', 'Restart'],
  powerOff: ['关机', 'Power off'],
  deallocate: ['解除分配', 'Deallocate'],
  delete: ['删除', 'Delete'],
};
const notes = {
  ip: [
    '切换会中断现有连接。旧地址将保留并可能继续计费。',
    'Connections will drop. The old IP is retained and may still incur charges.',
  ],
  start: ['启动后可能产生计算费用。', 'Compute charges may apply.'],
  restart: ['系统将重启，连接会暂时中断。', 'Connections will be interrupted during the restart.'],
  powerOff: [
    '关机后仍会收取计算费用。要停止计算计费，请选择「解除分配」。',
    'Compute billing continues after power off. Deallocate to stop compute charges.',
  ],
  deallocate: [
    '将关机并释放计算资源。磁盘、公网 IP 等仍可能计费，临时盘数据可能丢失。',
    'Stops compute billing. Temporary data may be lost. Disks and public IPs may still incur charges.',
  ],
  delete: [
    '永久删除虚拟机及其扩展。未勾选的资源、虚拟网络和安全组将保留，仍可能计费。',
    'Permanently deletes the VM and its extensions. Unchecked resources, VNets and security groups remain and may incur charges.',
  ],
};
const kinds = {
  os: ['系统盘', 'OS disk'],
  data: ['数据盘', 'Data disk'],
  nic: ['网卡', 'NIC'],
  ip: ['公网 IP', 'Public IP'],
};
const statuses = {
  Deleted: ['已删除', 'Deleted'],
  Retained: ['保留', 'Retained'],
  Check: ['待核查', 'Check'],
};

export function useOperations(zh: boolean, scope: Scope, context: string, refresh: () => void) {
  const lang = zh ? 0 : 1;
  const key = 'azure_op_' + scope.account_id + '_' + scope.subscription;
  const [task, setTask] = useState<Task | undefined>(() => readSession<{ task?: Task }>(key, {}).task);
  const [choice, setChoice] = useState<Choice>();
  const [resources, setResources] = useState<Related[]>();
  const [ips, setIps] = useState<IpOptions>();
  const [address, setAddress] = useState<string>();
  const nextIp = ips?.available.find((ip) => ip.id === address);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const [pollError, setPollError] = useState('');
  const [saving, setSaving] = useState(false);
  const active = task?.state === 'InProgress';
  const deleting = choice?.action === 'delete';
  useEffect(() => {
    if (choice?.action !== 'ip') return;
    let canceled = false;
    azure
      .ips(scope, choice.vm)
      .then((data) => {
        if (!canceled) setIps(data);
      })
      .catch((e) => {
        if (!canceled) setError(e.message);
      });
    return () => {
      canceled = true;
    };
  }, [choice, scope]);
  useEffect(() => {
    if (!choice || choice.action !== 'delete') return;
    let canceled = false;
    azure
      .preview(scope, choice.vm)
      .then((data) => {
        if (!canceled) setResources(data.resources);
      })
      .catch((e) => {
        if (!canceled) setError(e.message);
      });
    return () => {
      canceled = true;
    };
  }, [choice, scope]);

  useEffect(() => {
    if (!active || !task || pollError) return;
    let canceled = false;
    let timer: number;
    const poll = async () => {
      try {
        const result = await azure.operation(scope, task.operation);
        if (canceled) return;
        if (result.state === 'InProgress') {
          timer = window.setTimeout(poll, 4000);
        } else {
          const next = { ...task, ...result };
          setTask(next);
          writeSession(key, { task: next });
          refresh();
        }
      } catch (e: any) {
        if (!canceled) setPollError(e.message);
      }
    };
    timer = window.setTimeout(poll, 1500);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [task, active, scope, key, pollError, refresh]);

  function open(vm: AzureVM, action: Action) {
    setError('');
    setConfirm('');
    setResources(undefined);
    setIps(undefined);
    setAddress(undefined);
    setSelected([]);
    setChoice({ vm, action });
  }

  async function submit() {
    if (!choice || saving) return;
    setSaving(true);
    const { vm, action } = choice;
    try {
      const { operation } =
        action === 'delete'
          ? await azure.deleteVM(scope, vm, confirm, resources!, selected)
          : action === 'ip'
            ? await azure.changeIp(scope, vm, ips!, nextIp!)
            : await azure.power(scope, vm, action);
      const next = {
        operation,
        name: action === 'ip' ? vm.name + ' · ' + ips!.old.address + ' → ' + nextIp!.address : vm.name,
        action,
        state: 'InProgress',
      };
      writeSession(key, { task: next });
      setTask(next);
      setChoice(undefined);
      setPollError('');
    } catch (e: any) {
      setError(e.message);
      refresh();
    } finally {
      setSaving(false);
    }
  }

  function buttons(vm: AzureVM, disabled: boolean) {
    const actions: Action[] =
      vm.state === 'running'
        ? ['restart', 'powerOff', 'deallocate']
        : vm.state === 'stopped'
          ? ['deallocate']
          : [];
    if (['running', 'stopped', 'deallocated'].includes(vm.state)) {
      if (vm.public_ips.length === 1) actions.push('ip');
      actions.push('delete');
    }
    if (!actions.length) return null;
    const blocked = active || disabled || saving || !vm.vm_id;
    return (
      <>
        {vm.state !== 'running' && (
          <Button size="small" disabled={blocked} onClick={() => open(vm, 'start')}>
            {labels.start[lang]}
          </Button>
        )}
        <Dropdown
          disabled={blocked}
          trigger={['click']}
          menu={{
            items: actions.map((a) => ({ key: a, label: labels[a][lang], danger: a === 'delete' })),
            onClick: ({ key }) => open(vm, key as Action),
          }}
        >
          <Button type="link" size="small">
            {zh ? '更多' : 'More'} <DownOutlined />
          </Button>
        </Dropdown>
      </>
    );
  }
  const success = task?.state === 'Succeeded';
  const title = active
    ? zh
      ? '进行中'
      : 'In progress'
    : success
      ? zh
        ? '已完成'
        : 'Completed'
      : task?.state === 'Partial'
        ? zh
          ? '虚拟机已删除，部分资源待核查'
          : 'VM deleted, check remaining resources'
        : zh
          ? '未确认完成，请核查云端状态'
          : 'Check the result in Azure';
  const panel = (
    <>
      {task && (
        <Alert
          showIcon
          style={{ marginBottom: 12 }}
          type={pollError ? 'warning' : active ? 'info' : success ? 'success' : 'warning'}
          message={task.name + ' · ' + labels[task.action][lang] + ' · ' + title}
          description={
            <>
              {task.error && <div>{task.error}</div>}
              {task.action === 'ip' && !active && (
                <div>
                  {zh
                    ? '请核对网卡当前地址。如需恢复，重新选择旧 IP。旧地址确认不用后可在 Azure 门户释放。'
                    : 'Verify the NIC address. Select the old IP to restore it or release it in Azure when no longer needed.'}
                </div>
              )}
              {task.resources?.map((r) => (
                <div key={r.id} style={{ overflowWrap: 'anywhere' }}>
                  {statuses[r.state][lang]} · {r.id.split('/').slice(-2).join('/')} {r.error}
                </div>
              ))}
              {task.action === 'delete' && !active && (
                <div>{zh ? '虚拟网络和安全组未清理。' : 'VNets and security groups are retained.'}</div>
              )}
              {pollError && (
                <div>
                  {pollError}
                  <Button type="link" onClick={() => setPollError('')}>
                    {zh ? '重试查询' : 'Retry'}
                  </Button>
                </div>
              )}
            </>
          }
          closable={!active || !!pollError}
          onClose={() => {
            setTask(undefined);
            setPollError('');
            writeSession(key, { task: null });
            refresh();
          }}
        />
      )}
      <Modal
        open={!!choice}
        destroyOnClose
        confirmLoading={saving}
        closable={!saving}
        keyboard={!saving}
        maskClosable={false}
        onCancel={() => setChoice(undefined)}
        onOk={submit}
        title={choice && labels[choice.action][lang] + ' · ' + choice.vm.name}
        okText={choice && labels[choice.action][lang]}
        cancelText={zh ? '取消' : 'Cancel'}
        okButtonProps={{
          danger: deleting || choice?.action === 'powerOff',
          disabled:
            !!error ||
            (choice?.action === 'ip' && !nextIp) ||
            (deleting &&
              (!resources ||
                confirm !== choice?.vm.name ||
                resources.some((r) => r.automatic && !selected.includes(r.id)))),
        }}
      >
        {choice && (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <div>
              {context}
              <br />
              <strong>
                {choice.vm.group} / {choice.vm.name} · {choice.vm.region}
              </strong>
            </div>
            <Alert showIcon type={deleting ? 'error' : 'warning'} message={notes[choice.action][lang]} />
            {error && <Alert type="error" message={error} />}
            {choice.action === 'ip' &&
              !error &&
              (!ips ? (
                zh ? (
                  '正在检查网卡…'
                ) : (
                  'Checking NIC…'
                )
              ) : (
                <>
                  <div>
                    {zh ? '网卡' : 'NIC'} · {ips.nic.split('/').slice(-1)[0]} · {ips.old.address}
                  </div>
                  {ips.available.length ? (
                    <Select
                      style={{ width: '100%' }}
                      value={address}
                      onChange={setAddress}
                      placeholder={zh ? '选择空闲的标准 IPv4' : 'Choose an unassigned Standard IPv4'}
                      options={ips.available.map((ip) => ({
                        value: ip.id,
                        label:
                          ip.address +
                          ' · ' +
                          ip.id.split('/')[4] +
                          ' / ' +
                          ip.id.split('/').slice(-1)[0],
                      }))}
                    />
                  ) : zh ? (
                    '没有同区域、可用区和 SKU 匹配的空闲地址。'
                  ) : (
                    'No compatible unassigned IP in this region and zone.'
                  )}
                </>
              ))}
            {deleting &&
              !resources &&
              !error &&
              (zh ? '正在检查关联资源…' : 'Checking attached resources…')}
            {deleting && resources && (
              <>
                <Typography.Text strong>{zh ? '一并删除' : 'Also delete'}</Typography.Text>
                {resources.map((r) => (
                  <Checkbox
                    key={r.id}
                    disabled={saving || !r.selectable || (!!r.parent && !selected.includes(r.parent))}
                    checked={selected.includes(r.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, r.id]
                          : selected.filter(
                              (id) =>
                                id !== r.id && !resources.some((c) => c.id === id && c.parent === r.id)
                            )
                      )
                    }
                  >
                    {kinds[r.kind][lang]} ·{' '}
                    <span style={{ overflowWrap: 'anywhere' }}>
                      {r.id.split('/')[4]} / {r.id.split('/').slice(-1)[0]}
                    </span>
                    {r.automatic && (
                      <Typography.Text type="danger">
                        {zh ? '（Azure 自动删除，必须确认）' : ' (Azure auto-delete, confirm required)'}
                      </Typography.Text>
                    )}
                    {!r.selectable &&
                      (zh ? '（共享或归属不明，保留）' : ' (Shared or unverified, retained)')}
                    {r.parent && (
                      <div>
                        {zh ? '依赖网卡 ' : 'Requires NIC '}
                        {r.parent.split('/').slice(-1)[0]}
                      </div>
                    )}
                  </Checkbox>
                ))}
                <label>
                  {zh ? '输入虚拟机名称以确认删除' : 'Type VM name to confirm deletion'}
                  <Input
                    autoComplete="off"
                    disabled={saving}
                    placeholder={choice.vm.name}
                    value={confirm}
                    onChange={(e) => setConfirm(e.target.value)}
                  />
                </label>
              </>
            )}
          </Space>
        )}
      </Modal>
    </>
  );
  return { panel, buttons };
}
