import { useState, useSyncExternalStore } from 'react';
import { DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, App, Button, Input, Modal, Select, Space, Tag, Typography } from 'antd';
import { useAwsApi } from './AwsScope';
import { awsRegions } from './api';
import { useRegionSelectProps } from './regionFavorites';
import { NetworkTools, networkEmpty, useAddressFilters } from './pages/NetworkTools';
import { ReportTable } from './pages/ReportTable';
import { QueryError } from './pages/instances/useInventory';
import { Addresses } from './pages/instances/InstanceUI';
import type { AccountSummary, ElasticIpItem, RegionInfo } from './types';

interface Props {
  lang: 'zh' | 'en';
  account: AccountSummary;
  region: string;
  onRegionChange: (region: string) => void;
  regions: RegionInfo[];
}

type Choice =
  | { action: 'allocate' }
  | { action: 'bind' | 'detach' | 'release'; item: ElasticIpItem }
  | { action: 'bulk'; items: ElasticIpItem[] };

export function ElasticIpPanel({ lang, account, region, onRegionChange, regions }: Props) {
  const zh = lang === 'zh';
  const api = useAwsApi();
  const { message } = App.useApp();
  const regionSelectProps = useRegionSelectProps(regions, lang);
  const { eips: list, addressActions } = awsRegions.forRegion(account.id, region);
  const snapshot = useSyncExternalStore(list.subscribe, list.get);
  const { data, updatedAt, loading, error, stale } = snapshot;
  const { busy, warning } = useSyncExternalStore(addressActions.subscribe, addressActions.get);
  const locked = loading || busy;
  const valid = !!data && !stale && !error;
  const rows = data?.eips ?? [];
  const filters = useAddressFilters(rows, (r) => !r.is_attached, (r) => [
    r.public_ip, r.private_ip, r.name, r.allocation_id, r.association_id, r.instance_id,
    r.instance_name, r.network_interface_id, r.network_border_group,
  ], zh);
  const idle = filters.visible.filter((r) => !r.is_attached && !!r.allocation_id);
  const [choice, setChoice] = useState<Choice>();
  const [instanceId, setInstanceId] = useState<string>();
  const [name, setName] = useState('');
  const instances = valid ? data.instances : [];
  const target = instances.find((i) => i.instance_id === instanceId);
  const action = choice?.action;
  const item = choice && 'item' in choice ? choice.item : undefined;
  const affected = choice?.action === 'bulk' ? choice.items : item ? [item] : [];
  const labels = {
    allocate: zh ? '申请弹性 IP' : 'Allocate EIP',
    bind: zh ? '绑定实例' : 'Associate',
    detach: zh ? '解绑' : 'Detach',
    release: zh ? '释放' : 'Release',
    bulk: zh ? '释放闲置 IP' : 'Release idle IPs',
  };
  const destructive = action === 'detach' || action === 'release' || action === 'bulk';
  const canSubmit = !locked && (action === 'allocate' || valid) &&
    (action !== 'bind' || !!target) && (!instanceId || !!target) &&
    affected.every((r) => rows.includes(r));

  function open(next: Choice) {
    setName('');
    setInstanceId(undefined);
    setChoice(next);
  }

  function submit() {
    if (!choice || !canSubmit || list.get() !== snapshot) return;
    setChoice(undefined);
    void addressActions.run(async () => {
      switch (choice.action) {
        case 'allocate': {
          const result = await api.allocateStandaloneEip(region, name.trim(), instanceId);
          message.success((zh ? '已申请弹性 IP ' : 'Allocated ') + result.public_ip + ' · ' + result.allocation_id);
          break;
        }
        case 'bind':
          await api.associateEip(region, choice.item.allocation_id, target!.instance_id);
          message.success(choice.item.public_ip + ' → ' + target!.instance_id);
          break;
        case 'detach':
          await api.disassociateEip(region, choice.item.association_id, choice.item.allocation_id);
          message.success((zh ? '已解绑 ' : 'Detached ') + choice.item.public_ip);
          break;
        case 'release':
          await api.releaseEip(region, choice.item.allocation_id, choice.item.association_id || undefined);
          message.success((zh ? '已释放 ' : 'Released ') + choice.item.public_ip);
          break;
        case 'bulk': {
          const failed: string[] = [];
          for (const row of choice.items) {
            try {
              await api.releaseEip(region, row.allocation_id);
            } catch {
              failed.push(row.public_ip + ' (' + row.allocation_id + ')');
            }
          }
          const count = choice.items.length - failed.length;
          if (failed.length) {
            throw new Error((zh ? '已释放 ' + count + ' 个，以下地址待核查' :
              'Released ' + count + '. Verify these addresses') + ' · ' + failed.join(', '));
          }
          message.success(zh ? '已释放 ' + count + ' 个闲置地址' : 'Released ' + count + ' idle IPs');
        }
      }
    }, list.refresh);
  }

  return (
    <Space direction="vertical" size="middle" className="management">
      <NetworkTools
        zh={zh} title={zh ? '弹性 IP' : 'Elastic IPs'} time={updatedAt}
        total={rows.length} count={filters.visible.length}
        actions={<>
          {idle.length > 0 && (
            <Button
              danger icon={<DeleteOutlined />} disabled={locked || !valid}
              onClick={() => open({ action: 'bulk', items: idle })}
            >
              {filters.filtered ? (zh ? '释放筛选出的闲置 IP' : 'Release filtered idle IPs') : labels.bulk} ({idle.length})
            </Button>
          )}
          <Button icon={<ReloadOutlined />} loading={loading} disabled={busy} onClick={list.refresh}>
            {zh ? '查询弹性 IP' : 'Refresh IPs'}
          </Button>
          <Button type="primary" icon={<PlusOutlined />} disabled={locked} onClick={() => open({ action: 'allocate' })}>
            {labels.allocate}
          </Button>
        </>}
      >
        <Select {...regionSelectProps} aria-label={zh ? '区域' : 'Region'} value={region} onChange={onRegionChange} />
        {filters.controls}
      </NetworkTools>
      {busy && <Alert type="info" showIcon message={zh ? '正在处理地址，请勿重复提交。' : 'Updating addresses. Please wait.'} />}
      {warning && (
        <Alert type="warning" showIcon closable onClose={addressActions.dismiss}
          message={zh ? '请核对地址状态，避免重复操作' : 'Verify the addresses before retrying'}
          description={warning} />
      )}
      {error && <QueryError error={error} hasData={!!data} zh={zh} />}
      {stale && data && !loading && !busy && <Alert type="warning" showIcon
        message={zh ? '地址状态可能已变化，请重新查询后操作。' : 'Addresses may have changed. Refresh before acting.'} />}
      {valid && data.instances_complete === false && <Alert type="warning" showIcon
        message={zh ? '可绑定实例列表不完整，请刷新后核对。' : 'The instance list is incomplete. Refresh to verify available targets.'} />}
      <ReportTable<ElasticIpItem>
        rowKey="allocation_id"
        compactAt={980}
        loading={loading}
        dataSource={filters.visible}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{ emptyText: networkEmpty(zh, loading, stale ? undefined : updatedAt, !!error, filters.filtered ? filters.reset : undefined) }}
        columns={[
          {
            title: zh ? '公网 IPv4 / 名称' : 'Public IPv4 / Name',
            render: (_, r) => (
              <>
                <Addresses ips={[r.public_ip]} />
                {r.name && <Typography.Text type="secondary">{r.name}</Typography.Text>}
              </>
            ),
          },
          {
            title: 'Allocation ID',
            render: (_, r) => <Typography.Text copyable>{r.allocation_id}</Typography.Text>,
          },
          {
            title: zh ? '绑定状态' : 'Status',
            width: 115,
            render: (_, r) => r.is_attached
              ? <Tag color="blue">{r.instance_id ? 'EC2' : 'ENI / NAT'}</Tag>
              : <Tag color="orange">{zh ? '闲置' : 'Idle'}</Tag>,
          },
          {
            title: zh ? '关联资源' : 'Linked resource',
            render: (_, r) => (
              <>
                {r.instance_name && <div>{r.instance_name}</div>}
                {r.instance_id || r.network_interface_id
                  ? <Typography.Text copyable>{r.instance_id || r.network_interface_id}</Typography.Text>
                  : '—'}
                {r.private_ip && <div><Typography.Text type="secondary">{r.private_ip}</Typography.Text></div>}
              </>
            ),
          },
          { title: zh ? '网络域' : 'Domain', width: 86, render: (_, r) => (r.domain || 'vpc').toUpperCase() },
          {
            title: zh ? '操作' : 'Actions',
            actions: true,
            width: zh ? 180 : 215,
            render: (_, r) => !r.allocation_id || (r.is_attached && !r.association_id)
              ? (zh ? '只读' : 'Read only')
              : <Space wrap size={0}>
                  <Button size="small" type="link" disabled={locked || !valid}
                    onClick={() => open({ action: r.is_attached ? 'detach' : 'bind', item: r })}>
                    {r.is_attached ? labels.detach : labels.bind}
                  </Button>
                  <Button size="small" type="link" danger disabled={locked || !valid}
                    onClick={() => open({ action: 'release', item: r })}>
                    {r.is_attached ? (zh ? '解绑并释放' : 'Detach & release') : labels.release}
                  </Button>
                </Space>,
          },
        ]}
      />
      <Typography.Text type="secondary">
        {zh ? '每个弹性 IP 按 $0.005/小时估算，约 $3.65/月（730 小时）。解绑后保留的地址也可能计费。'
          : 'Estimated at $0.005/hr or $3.65 per 730 hours per IP. Detached addresses may still incur charges.'}
      </Typography.Text>
      {choice && (
        <Modal
          open width={560} className="instance-dialog network-dialog" maskClosable={false}
          title={labels[choice.action] + (choice.action === 'bulk' ? ' (' + affected.length + ')' : '')}
          okText={action === 'release' && item?.is_attached
            ? (zh ? '解绑并释放' : 'Detach & release') : labels[choice.action]}
          okButtonProps={{ disabled: !canSubmit, danger: destructive }}
          onOk={submit} onCancel={() => setChoice(undefined)}
        >
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <div>
              <Typography.Text strong>{account.name}</Typography.Text>
              <div>{[account.account_id, region].filter(Boolean).join(' · ')}</div>
            </div>
            {!!affected.length && (
              <div className="network-confirm">
                {affected.map((r) => (
                  <div key={r.allocation_id}>
                    <Typography.Text strong>{r.public_ip}</Typography.Text> {r.name}
                    <div>{[r.allocation_id, r.instance_id, r.network_interface_id, r.private_ip].filter(Boolean).join(' · ')}</div>
                  </div>
                ))}
              </div>
            )}
            {destructive ? (
              <Alert type="warning" showIcon message={
                action === 'detach'
                  ? (zh ? '将中断此地址的公网连接，地址仍保留并可能继续计费。' : 'Disconnects this IP. The address remains allocated and may be billed.')
                  : item?.is_attached
                    ? (zh ? '将中断当前连接并释放此地址，无法保证找回。' : 'Disconnects and releases this IP. Recovery is not guaranteed.')
                    : (zh ? '仅释放上方列出的闲置地址，释放后无法保证找回。' : 'Only the idle IPs listed above will be released. Recovery is not guaranteed.')
              } />
            ) : (
              <>
                {action === 'allocate' && (
                  <>
                    <Alert showIcon type="info" message={zh
                      ? '申请后即使未绑定也可能计费，约 $3.65/月。'
                      : 'Estimated at $3.65/month even when not associated.'} />
                    <Input placeholder={zh ? '备注名称（可选）' : 'Name tag (optional)'}
                      value={name} onChange={(e) => setName(e.target.value)} />
                  </>
                )}
                <Select
                  aria-label={zh ? '目标实例' : 'Target instance'}
                  allowClear showSearch optionFilterProp="label"
                  popupClassName="instance-scope-dropdown"
                  style={{ width: '100%' }}
                  placeholder={action === 'allocate'
                    ? (zh ? '申请后绑定实例（可选）' : 'Associate on allocation (optional)')
                    : (zh ? '选择同区域实例' : 'Select an instance in this region')}
                  value={instanceId}
                  onChange={setInstanceId}
                  options={instances.map((i) => ({
                    value: i.instance_id,
                    label: [i.name, i.instance_id, i.state, i.public_ip].filter(Boolean).join(' · '),
                  }))}
                />
                {!instances.length && (
                  <Typography.Text type="secondary">
                    {valid && data.instances_complete !== false
                      ? (zh ? '当前区域没有可绑定的实例。' : 'No instances available in this region.')
                      : (zh ? '请先查询弹性 IP 以获取可绑定实例。' : 'Refresh IPs to load available instances.')}
                  </Typography.Text>
                )}
                {target && (
                  <Alert showIcon type="warning" message={[target.name, target.instance_id, target.public_ip].filter(Boolean).join(' · ')}
                    description={zh ? '绑定会替换目标实例原有的公网 IPv4，原弹性 IP 如有保留仍可能计费。'
                      : 'This replaces the current public IPv4. An existing EIP may remain allocated and billable.'} />
                )}
              </>
            )}
          </Space>
        </Modal>
      )}
    </Space>
  );
}
