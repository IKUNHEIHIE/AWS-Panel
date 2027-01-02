import { ActionMenu, InstanceStatus, OperationSummary, sizes } from '../instances/InstanceUI';
import { regionName } from './regions';
import { IpCost, VMEstimate } from './Estimate';
import { useEffect, useState } from 'react';
import { Alert, Button, Checkbox, Input, Modal, Select, Space, Typography } from 'antd';
import {
  azure,
  type AzureVM,
  type Scope,
  type MaintenanceAction,
  type Power,
  type Related,
  type IpOptions,
  type IPv4Plan,
  type IPv6Plan,
} from '../../azure';
import type { useJobs } from './useJobs';
import MaintenanceDrawer from './MaintenanceDrawer';
import Firewall from './Firewall';
import Batch from './Batch';
import { labels, notes, kinds } from './operationLabels';
import { canAllocateIPv6, ipv4Action } from './network';

type Action = Power | 'delete' | 'ip' | 'ipv4' | 'ipv6';

type Choice = { vm: AzureVM; action: Action };
export function useOperations(
  zh: boolean,
  scope: Scope,
  context: string,
  jobs: ReturnType<typeof useJobs>,
  rows: AzureVM[] | undefined
) {
  const lang = zh ? 0 : 1;
  const { submit: enqueue, panel: results, active, rows: tasks } = jobs;
  const [maintenance, setMaintenance] = useState<{ vm: AzureVM; action: MaintenanceAction }>();
  const [firewall, setFirewall] = useState<AzureVM>();
  const [replace, setReplace] = useState<string>();
  const [choice, setChoice] = useState<Choice>();
  const [resources, setResources] = useState<Related[]>();
  const [v4Plan, setV4Plan] = useState<IPv4Plan>();
  const [plan, setPlan] = useState<IPv6Plan>();
  const [ips, setIps] = useState<IpOptions>();
  const [address, setAddress] = useState<string>();
  const nextIp = ips?.available.find((ip) => ip.id === address);
  const [selected, setSelected] = useState<string[]>([]);
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const deleting = choice?.action === 'delete';
  useEffect(() => {
    if (!choice) return;
    let canceled = false;
    const { action, vm } = choice;
    async function preview() {
      if (action === 'ipv4') {
        const data = await azure.previewIPv4(scope, vm);
        if (!canceled) setV4Plan(data);
      } else if (action === 'ipv6') {
        const data = await azure.previewIPv6(scope, vm);
        if (!canceled) setPlan(data);
      } else if (action === 'ip') {
        const data = await azure.ips(scope, vm);
        if (!canceled) setIps(data);
      } else if (action === 'delete') {
        const data = await azure.preview(scope, vm);
        if (!canceled) setResources(data.resources);
      }
    }
    preview().catch((e) => {
      if (!canceled) setError(e.message);
    });
    return () => {
      canceled = true;
    };
  }, [choice, scope]);

  function canAllocate({ vm, action }: Choice) {
    if (action !== 'ipv4' && action !== 'ipv6') return true;
    const current = rows?.find((r) => r.vm_id === vm.vm_id);
    if (!current || error || active || !['running', 'stopped', 'deallocated'].includes(current.state))
      return false;
    return action === 'ipv4'
      ? !!v4Plan && ipv4Action(current) === 'ipv4' && current.private_ips.includes(v4Plan.private_ipv4)
      : !!plan && canAllocateIPv6(current);
  }

  function open(vm: AzureVM, action: Action, previous?: string) {
    setReplace(previous);
    setError('');
    setConfirm('');
    setResources(undefined);
    setIps(undefined);
    setV4Plan(undefined);
    setPlan(undefined);
    setAddress(undefined);
    setSelected([]);
    setChoice({ vm, action });
  }

  function submit() {
    if (!choice) return;
    const { vm, action } = choice;
    if (!canAllocate(choice)) return;
    const networkAction = action === 'ip' || action === 'ipv4' || action === 'ipv6';
    const name =
      action === 'ip'
        ? vm.name +
          ' · ' +
          ips!.old.address +
          ' → ' +
          nextIp!.address +
          (zh ? '（旧地址保留）' : ' (old IP retained)')
        : vm.name;
    enqueue(
      [
        {
          title: vm.group + ' / ' + name + ' · ' + labels[action][lang],
          vmId: vm.vm_id,
          impact: action === 'delete' || networkAction ? 'both' : 'vm',
          action: networkAction ? undefined : action,
          run: (s) => {
            if (action === 'ipv4') return azure.allocateIPv4(s, vm, v4Plan!);
            if (action === 'ipv6') return azure.allocateIPv6(s, vm, plan!);
            if (action === 'ip') return azure.changeIp(s, vm, ips!, nextIp!);
            if (action === 'delete') return azure.deleteVM(s, vm, confirm, resources!, selected);
            return azure.power(s, vm, action);
          },
        },
      ],
      replace
    );
    setChoice(undefined);
  }
  function buttons(vm: AzureVM, disabled: boolean) {
    const actions: Action[] =
      vm.state === 'running'
        ? ['restart', 'powerOff', 'deallocate']
        : vm.state === 'stopped'
          ? ['deallocate']
          : [];
    if (['running', 'stopped', 'deallocated'].includes(vm.state)) {
      const v4 = ipv4Action(vm);
      if (v4) actions.push(v4);
      if (canAllocateIPv6(vm)) actions.push('ipv6');
      actions.push('delete');
    }
    if (!actions.length) return null;
    const blocked = active || disabled || !vm.vm_id;
    return (
      <>
        {vm.state !== 'running' && (
          <Button size="small" disabled={blocked} onClick={() => open(vm, 'start')}>
            {labels.start[lang]}
          </Button>
        )}
        <Button type="link" size="small" disabled={blocked} onClick={() => setFirewall(vm)}>
          {zh ? '防火墙' : 'Firewall'}
        </Button>
        <ActionMenu
          zh={zh}
          disabled={blocked}
          menu={{
            items: [
              { key: 'resize', label: zh ? '调整规格' : 'Resize' },
              {
                key: 'reset-password',
                label: zh ? '重置密码' : 'Reset password',
                disabled: vm.os !== 'Linux' || vm.state !== 'running',
              },
              {
                key: 'reimage',
                label: zh ? '重装系统' : 'Reimage',
                disabled: vm.os !== 'Linux',
                danger: true,
              },
              { type: 'divider' },
              ...actions.map((a) => ({ key: a, label: labels[a][lang], danger: a === 'delete' })),
            ],
            onClick: ({ key }) => {
              if (key === 'resize' || key === 'reset-password' || key === 'reimage')
                setMaintenance({ vm, action: key });
              else open(vm, key as Action);
            },
          }}
        />
      </>
    );
  }
  const retry = (r: (typeof tasks)[number]) => {
    const vm = rows?.find((v) => v.vm_id === r.vmId);
    if (vm && r.action) open(vm, r.action, r.operation);
    else {
      Modal.info({
        title: zh
          ? '原虚拟机已不存在或标识发生变化，请检查列表。'
          : 'VM identity changed. Check the list.',
      });
    }
  };
  const panel = (
    <>
      {results(rows ? retry : undefined)}
      {maintenance && (
        <MaintenanceDrawer
          {...maintenance}
          zh={zh}
          scope={scope}
          submit={enqueue}
          close={() => setMaintenance(undefined)}
        />
      )}
      {firewall && (
        <Firewall
          vm={firewall}
          zh={zh}
          scope={scope}
          submit={enqueue}
          close={() => setFirewall(undefined)}
        />
      )}
      <Modal
        className="instance-dialog"
        open={!!choice}
        width={deleting ? sizes.batch : sizes.ip}
        destroyOnClose
        maskClosable={false}
        onCancel={() => setChoice(undefined)}
        onOk={submit}
        title={choice && labels[choice.action][lang]}
        okText={choice && (zh ? '确认' : 'Confirm ') + labels[choice.action][lang]}
        cancelText={zh ? '取消' : 'Cancel'}
        okButtonProps={{
          danger: deleting || choice?.action === 'powerOff',
          disabled:
            !!error ||
            (choice?.action === 'ip' && !nextIp) ||
            (!!choice && !canAllocate(choice)) ||
            (deleting &&
              (!resources ||
                confirm !== choice?.vm.name ||
                resources.some((r) => r.automatic && !selected.includes(r.id)))),
        }}
      >
        {choice && (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <OperationSummary zh={zh} context={context} count={1} />
            <Alert
              showIcon
              type={deleting ? 'error' : 'warning'}
              message={notes[choice.action][lang]}
            />
            <Space wrap>
              <Typography.Text strong>{choice.vm.name}</Typography.Text>
              <Typography.Text type="secondary">
                {choice.vm.group} · {regionName(choice.vm.region, zh)}
              </Typography.Text>
              <InstanceStatus state={choice.vm.state} zh={zh} azure />
            </Space>
            {error && <Alert type="error" message={error} />}
            {choice.action === 'start' && <VMEstimate vm={choice.vm} scope={scope} zh={zh} />}
            {choice.action === 'ipv4' && !error && (
              !v4Plan ? (
                zh ? '正在检查网卡…' : 'Checking NIC…'
              ) : (
                <Space direction="vertical" size="small" style={{ overflowWrap: 'anywhere' }}>
                  <div>
                    {zh ? '网卡' : 'NIC'} · {v4Plan.nic.split('/').slice(-1)[0]} ·{' '}
                    {zh ? '私网 IPv4' : 'Private IPv4'} {v4Plan.private_ipv4}
                  </div>
                  <div>
                    {zh ? '新增公网 IPv4 预估费用' : 'Estimated public IPv4 cost'} ·{' '}
                    <IpCost scope={scope} region={choice.vm.region} zh={zh} />
                  </div>
                  {rows && !active && !canAllocate(choice) && (
                    <Alert type="warning" message={zh
                      ? '实例状态或网络已变化，请重新查询实例。'
                      : 'VM state or network changed. Refresh the VM list.'} />
                  )}
                </Space>
              )
            )}
            {choice.action === 'ipv6' && !error && (
              !plan ? (
                zh ? '正在检查网卡和子网…' : 'Checking NIC and subnet…'
              ) : (
                <Space direction="vertical" size="small" style={{ overflowWrap: 'anywhere' }}>
                  <div>
                    {zh ? '网卡' : 'NIC'} · {plan.nic.split('/').slice(-1)[0]} ·{' '}
                    {plan.add_config
                      ? zh ? '新增私有 IPv6 配置' : 'Add private IPv6 configuration'
                      : zh ? '使用已有私有 IPv6' : 'Use existing private IPv6'}
                  </div>
                  <div>
                    {zh ? '虚拟网络 / 子网' : 'VNet / subnet'} · {plan.subnet.split('/')[8]} /{' '}
                    {plan.subnet.split('/')[10]}
                  </div>
                  {plan.subnet_prefix && (
                    <Alert
                      showIcon
                      type="info"
                      message={zh ? '将扩展网络地址段' : 'Network ranges will be extended'}
                      description={
                        <>
                          {plan.network_prefix && (
                            <div>{zh ? '虚拟网络' : 'VNet'} + {plan.network_prefix}</div>
                          )}
                          <div>{zh ? '子网' : 'Subnet'} + {plan.subnet_prefix}</div>
                          {zh
                            ? '此配置适用于整个子网。即使后续绑定失败，新增的地址段也会保留。'
                            : 'Applies to the entire subnet. Added ranges remain if attachment fails.'}
                        </>
                      }
                    />
                  )}
                </Space>
              )
            )}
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
                      placeholder={
                        zh ? '选择空闲的标准 IPv4' : 'Choose an unassigned Standard IPv4'
                      }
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
                    disabled={!r.selectable || (!!r.parent && !selected.includes(r.parent))}
                    checked={selected.includes(r.id)}
                    onChange={(e) =>
                      setSelected(
                        e.target.checked
                          ? [...selected, r.id]
                          : selected.filter(
                              (id) =>
                                id !== r.id &&
                                !resources.some((c) => c.id === id && c.parent === r.id)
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
                        {zh
                          ? '（Azure 自动删除，必须确认）'
                          : ' (Azure auto-delete, confirm required)'}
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
  const batch = (selection: AzureVM[], clear: () => void, blocked: boolean) => (
    <Batch
      context={context}
      scope={scope}
      zh={zh}
      selection={selection}
      disabled={active || blocked}
      submit={enqueue}
      clear={clear}
    />
  );
  return { panel, buttons, batch };
}
