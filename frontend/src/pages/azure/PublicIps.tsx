import { regionName } from './regions';
import { canAttach } from './network';
import { IpCost } from './Estimate';
import { useEffect, useState } from 'react';
import { Alert, Button, Form, Input, Modal, Select, Space, Tag, Typography } from 'antd';
import { NetworkTools, networkEmpty, useAddressFilters } from '../NetworkTools';
import { ReportTable } from '../ReportTable';
import { Addresses } from '../instances/InstanceUI';
import { ProCard } from '@ant-design/pro-components';
import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  azure,
  inventory,
  type PublicIP,
  type AzureAccount,
  type AzureVM,
  type Catalog,
  type Scope,
} from '../../azure';
import type { useJobs } from './useJobs';
import { QueryError, useInventory } from '../instances/useInventory';

type Props = {
  account: AzureAccount;
  scope: Scope;
  zh: boolean;
  jobs: ReturnType<typeof useJobs>;
  region?: string;
  setRegion: (next?: string) => void;
};
type Selection = { action: 'create' } | { action: 'attach' | 'detach' | 'release'; ip: PublicIP };
export default function PublicIps({ account, scope, zh, jobs, region, setRegion }: Props) {
  const lists = inventory.forScope(scope);
  const { data: rows = [], busy, error, updatedAt } = useInventory(lists.ip);
  const [lookupError, setLookupError] = useState('');
  const filters = useAddressFilters(
    rows.filter((row) => !region || row.region === region),
    (row) => row.idle,
    (row) => [row.address, row.name, row.group, row.id, row.binding, row.version, regionName(row.region, zh)],
    zh,
  );
  const [choice, setChoice] = useState<Selection>();
  const [catalog, setCatalog] = useState<Catalog>();
  const [vms, setVMs] = useState<AzureVM[]>();
  const [vmId, setVmId] = useState<string>();
  const [confirm, setConfirm] = useState('');
  const [form] = Form.useForm<{
    name: string;
    region: string;
    group: string;
    zone?: string;
    version: 'IPv4' | 'IPv6';
  }>();
  const createRegion = Form.useWatch('region', form);
  const version = Form.useWatch('version', form) ?? 'IPv6';
  const ip = choice && choice.action !== 'create' ? choice.ip : undefined;
  const subscription = account.subscriptions.find((s) => s.id === scope.subscription);
  const current = ip && rows.find((row) => row.id === ip.id);
  const changed = !!ip && (!current || !current.manageable || current.identity !== ip.identity ||
    current.etag !== ip.etag || current.binding !== ip.binding || current.address !== ip.address);
  const release = choice?.action === 'release';
  const attach = choice?.action === 'attach';
  const target = vms?.find((v) => v.vm_id === vmId);
  const names = {
    create: zh ? '申请公网 IP' : 'Allocate public IP',
    attach: zh ? '绑定' : 'Attach',
    detach: zh ? '解绑' : 'Detach',
    release: zh ? '释放' : 'Release',
  };
  function open(next: Selection) {
    setConfirm('');
    setVmId(undefined);
    setCatalog(undefined);
    setVMs(undefined);
    setLookupError('');
    setChoice(next);
  }
  useEffect(() => {
    if (!choice) return;
    let active = true;
    const fail = (e: Error) => {
      if (active) setLookupError(e.message);
    };
    if (choice.action === 'create')
      azure
        .catalog(scope)
        .then(async (v) => {
          await lists.vm.pending();
          if (!active) return;
          setCatalog(v);
          form.setFieldsValue({
            group: v.groups.length === 1 ? v.groups[0] : undefined,
            region: lists.preferredRegion(v.regions, region, account.default_region),
          });
        })
        .catch(fail);
    else if (choice.action !== 'release')
      lists.vm
        .load()
        .then(() => {
          if (!active) return;
          const { data: v, stale, error } = lists.vm.get();
          if (!v || stale || error) {
            setLookupError(error || (zh ? '请先查询虚拟机列表' : 'Refresh the VM list first'));
            return;
          }
          const available = v.vms.filter(
            (m) =>
              m.vm_id &&
              m.region === choice.ip.region &&
              (choice.action === 'attach'
                ? canAttach(m, choice.ip.version)
                : m.public_ips.includes(choice.ip.address || ''))
          );
          setVMs(available);
          if (available.length === 1) setVmId(available[0].vm_id);
        })
        .catch(fail);
    return () => {
      active = false;
    };
  }, [choice, form, scope, region, account.default_region, lists, zh]);
  function change() {
    if (!choice || disabled || changed) return;
    if (!ip) {
      form.submit();
      return;
    }
    if (release ? !ip.address || confirm !== ip.address : !target || target.name !== confirm) return;
    jobs.submit([
      {
        title: names[choice.action] + ' · ' + ip.address + (target ? ' / ' + target.name : ''),
        impact: release ? 'ip' : 'both',
        run: (s) =>
          release
            ? azure.releaseIp(s, ip, confirm)
            : azure.associateIp(s, target!, ip, attach, confirm),
      },
    ]);
    setChoice(undefined);
  }
  const disabled = busy || !!error || jobs.active;
  return (
    <Space direction="vertical" size="middle" className="management">
      {jobs.panel()}
      {error && <QueryError error={error} hasData={!!updatedAt} zh={zh} />}
      <ProCard bordered>
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <NetworkTools
            zh={zh}
            title={zh ? '公网 IP' : 'Public IPs'}
            time={updatedAt}
            total={rows.length}
            count={filters.visible.length}
            actions={<>
              <Button loading={busy} icon={<ReloadOutlined />} onClick={lists.ip.refresh}>
                {zh ? '查询公网 IP' : 'Refresh IPs'}
              </Button>
              <Button type="primary" icon={<PlusOutlined />} disabled={disabled} onClick={() => open({ action: 'create' })}>
                {names.create}
              </Button>
            </>}
          >
            <Select
              allowClear
              aria-label={zh ? '区域' : 'Region'}
              showSearch
              optionFilterProp="label"
              value={region}
              onChange={setRegion}
              placeholder={zh ? '全部区域' : 'All regions'}
              options={Array.from(new Set(rows.map((r) => r.region)))
                .sort()
                .map((value) => ({ value, label: regionName(value, zh) }))}
            />
            {filters.controls}
          </NetworkTools>
          <ReportTable<PublicIP>
            compactAt={995}
            loading={busy}
            rowKey="id"
            pagination={{ pageSize: 15, hideOnSinglePage: true }}
            dataSource={filters.visible}
            locale={{
              emptyText: networkEmpty(zh, busy, updatedAt, !!error, filters.filtered || region
                ? () => { filters.reset(); setRegion(undefined); } : undefined),
            }}
            columns={[
              {
                title: zh ? '名称 / 资源组' : 'Name / Group',
                render: (_, v) => (
                  <div>
                    {v.name}
                    <br />
                    <Typography.Text type="secondary">{v.group}</Typography.Text>
                  </div>
                ),
              },
              {
                title: zh ? '地址' : 'Address',
                width: 173,
                render: (_, v) => <Addresses ips={v.address ? [v.address] : []} />,
              },
              {
                title: zh ? '区域 / 可用区' : 'Region / Zones',
                render: (_, v) =>
                  [regionName(v.region, zh), v.zones?.join(',')].filter(Boolean).join(' · '),
              },
              {
                title: zh ? '类型' : 'Type',
                render: (_, v) => [v.sku, v.version, v.allocation].join(' · '),
              },
              {
                width: 108,
                title: zh ? '月价（美元）' : 'Monthly (USD)',
                render: (_, v) => (
                  <IpCost scope={scope} zh={zh} region={v.region} meter={v.meter ?? null} />
                ),
              },
              {
                title: zh ? '关联资源' : 'Association',
                render: (_, v) => (
                  <>
                    <Tag color={v.idle ? 'orange' : 'blue'}>
                      {v.idle ? (zh ? '闲置' : 'Idle') : zh ? '已关联' : 'Linked'}
                    </Tag>
                    <div style={{ overflowWrap: 'anywhere' }} title={v.binding}>
                      {v.binding?.split('/').slice(8).join('/') || v.state}
                    </div>
                  </>
                ),
              },
              {
                width: zh ? 125 : 154,
                actions: true,
                title: zh ? '操作' : 'Actions',
                render: (_, v) =>
                  v.manageable && v.address ? (
                    <Space wrap size={0}>
                      <Button
                        type="link" size="small"
                        disabled={disabled}
                        onClick={() => open({ action: v.idle ? 'attach' : 'detach', ip: v })}
                      >
                        {v.idle ? names.attach : names.detach}
                      </Button>
                      {v.idle && (
                        <Button
                          type="link" size="small"
                          danger
                          disabled={disabled}
                          onClick={() => open({ action: 'release', ip: v })}
                        >
                          {names.release}
                        </Button>
                      )}
                    </Space>
                  ) : zh ? (
                    '只读'
                  ) : (
                    'Read only'
                  ),
              },
            ]}
          />
          <Typography.Text type="secondary">
            {zh
              ? '公网 IPv6 地址免费，公网 IPv4 即使空闲也可能计费。绑定和解绑仅支持普通单网卡，IPv6 需要已有双栈配置。'
              : 'Public IPv6 addresses are free. IPv4 may incur charges even while idle. Use a simple single NIC, with dual stack for IPv6.'}
          </Typography.Text>
        </Space>
      </ProCard>
      {choice && (
        <Modal
          open
          className="instance-dialog network-dialog"
          width={560}
          okText={names[choice.action]}
          destroyOnClose
          maskClosable={false}
          title={names[choice.action] + ' · ' + (ip?.address || 'Standard ' + version)}
          onCancel={() => setChoice(undefined)}
          onOk={change}
          okButtonProps={{
            danger: release || choice.action === 'detach',
            disabled: disabled || changed || (ip
              ? !ip.address || confirm !== (release ? ip.address : target?.name)
              : !catalog?.groups.length),
          }}
        >
          <div style={{ marginBottom: 12 }}>
            <Typography.Text strong>{account.name}</Typography.Text>
            <div>{subscription?.name} · {scope.subscription}</div>
          </div>
          {changed && <Alert type="error" message={zh ? '地址状态已变化，请关闭后重新选择。' : 'Address changed. Close and select it again.'} />}
          {lookupError && <Alert type="error" message={lookupError} />}
          <Alert
            type={!ip && version === 'IPv6' ? 'info' : 'warning'}
            showIcon
            message={
              release
                ? zh
                  ? '释放后无法保证找回此 IP。'
                  : 'Released addresses cannot be guaranteed back.'
                : attach
                  ? zh
                    ? '绑定后可能从公网访问，请核对安全组。'
                    : 'Verify firewall rules before exposing this VM.'
                  : ip
                    ? zh
                      ? '解绑将中断这个地址的公网连接，地址会保留。公网 IPv4 可能继续计费。'
                      : 'Disconnects this address and retains it. IPv4 charges may continue.'
                    : version === 'IPv6'
                      ? zh
                        ? '标准静态公网 IPv6 地址免费，流量可能计费。仅能绑定已有 IPv6 配置的网卡。'
                        : 'Standard static IPv6 addresses are free. Traffic may cost extra. An IPv6 NIC configuration is required.'
                      : zh
                        ? '将创建可能计费的标准静态公网 IPv4。'
                        : 'Creates a billable Standard static public IPv4.'
            }
          />
          {ip ? (
            <Space direction="vertical" style={{ marginTop: 16, width: '100%' }}>
              <div>
                {ip.group} / {ip.name} · {regionName(ip.region, zh)} ·{' '}
                <IpCost scope={scope} zh={zh} region={ip.region} meter={ip.meter ?? null} />
              </div>
              {!release && (
                <Select
                  style={{ width: '100%' }}
                  value={vmId}
                  showSearch
                  optionFilterProp="label"
                  popupClassName="instance-scope-dropdown"
                  onChange={(id) => { setVmId(id); setConfirm(''); }}
                  loading={!vms && !lookupError}
                  placeholder={zh ? '选择同区域虚拟机' : 'Select VM in this region'}
                  notFoundContent={zh ? '没有匹配的虚拟机' : 'No matching VM'}
                  options={vms?.map((v) => ({ value: v.vm_id, label: v.group + ' / ' + v.name }))}
                />
              )}
              {vms?.length === 0 && <Alert showIcon type="info" message={zh
                ? '没有符合条件的同区域虚拟机，请核对网卡和地址版本。'
                : 'No compatible VM in this region. Check its network and IP version.'} />}
              {target && <Typography.Text>{target.group} / {target.name} · {target.vm_id}</Typography.Text>}
              <Input
                disabled={changed || (!release && !target)}
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                placeholder={
                  release
                    ? zh
                      ? '输入公网 IP 确认释放'
                      : 'Type the public IP'
                    : zh
                      ? '输入虚拟机名称确认'
                      : 'Type the VM name'
                }
              />
            </Space>
          ) : (
            <Form
              form={form}
              initialValues={{ version: 'IPv6' }}
              preserve={false}
              layout="vertical"
              style={{ marginTop: 16 }}
              onFinish={(values) => {
                if (disabled || !catalog?.groups.length) return;
                jobs.submit([
                  {
                    title: names.create + ' · ' + values.version + ' · ' + values.name,
                    impact: 'ip',
                    run: (s) => azure.createIp(s, values),
                  },
                ]);
                setChoice(undefined);
              }}
            >
              <Form.Item
                name="version"
                label={zh ? '地址版本' : 'IP version'}
                rules={[{ required: true }]}
              >
                <Select
                  options={[
                    { value: 'IPv6', label: zh ? 'IPv6 · 地址免费' : 'IPv6 · No address fee' },
                    { value: 'IPv4', label: 'IPv4' },
                  ]}
                />
              </Form.Item>
              <Form.Item
                name="name"
                label={zh ? '地址名称' : 'Name'}
                rules={[{ required: true, pattern: /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/ }]}
              >
                <Input />
              </Form.Item>
              <Form.Item name="group" label={zh ? '资源组' : 'Group'} rules={[{ required: true }]}>
                <Select showSearch options={catalog?.groups.map((value) => ({ value }))} />
              </Form.Item>
              {catalog && !catalog.groups.length && (
                <Alert
                  type="warning"
                  message={zh ? '请先在 Azure 创建资源组。' : 'Create a resource group first.'}
                />
              )}
              <Form.Item name="region" label={zh ? '区域' : 'Region'} rules={[{ required: true }]}>
                <Select
                  showSearch
                  placeholder={zh ? '请选择区域' : 'Select region'}
                  onChange={(next) => lists.rememberRegion(next)}
                  optionFilterProp="label"
                  options={catalog?.regions.map((r) => ({
                    ...r,
                    label: regionName(r.value, zh, r.label),
                  }))}
                />
              </Form.Item>
              {(createRegion || version === 'IPv6') && (
                <Form.Item label={zh ? '预估地址月费' : 'Monthly address cost'}>
                  <IpCost
                    scope={scope}
                    zh={zh}
                    region={createRegion}
                    meter={version === 'IPv6' ? 'IPv6' : undefined}
                  />
                </Form.Item>
              )}
              <Form.Item name="zone" label={zh ? '可用区' : 'Zone'}>
                <Select
                  allowClear
                  placeholder={zh ? '自动' : 'Automatic'}
                  options={['1', '2', '3'].map((value) => ({ value }))}
                />
              </Form.Item>
            </Form>
          )}
        </Modal>
      )}
    </Space>
  );
}
