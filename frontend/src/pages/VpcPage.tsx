import React, { useEffect, useMemo, useState } from 'react';
import {
  CloudSyncOutlined,
  DeleteOutlined,
  EyeOutlined,
  UserOutlined,
  PlusOutlined,
  ReloadOutlined,
  UnlockOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProDescriptions,
  ProFormSwitch,
  ProFormText,
} from '@ant-design/pro-components';
import { ReportTable, type ReportColumn } from './ReportTable';
import { NetworkTools, networkEmpty } from './NetworkTools';
import { QueryError } from './instances/useInventory';
import { Alert, App, Button, Drawer, Empty, Popconfirm, Segmented, Select, Space, Tag, Typography } from 'antd';
import { AccountSelect } from '../AccountSelect';
import { awsRegions } from '../api';
import { useAwsApi } from '../AwsScope';
import { ElasticIpPanel } from '../ElasticIpPanel';
import { useRegionSelectProps } from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type {
  AccountSummary,
  RegionInfo,
  VpcItem,
} from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => AccountSummary | null;
  onManageAccounts: () => void;
  regions: RegionInfo[];
  defaultRegion: string;
}

export const VpcPage: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  onSelectAccount,
  onManageAccounts,
  regions,
  defaultRegion,
}) => {
  const zh = lang === 'zh';
  const api = useAwsApi();
  const { message } = App.useApp();
  const cacheKey = `awspanel_vpc_${accountKey}`;
  const [cached] = useState(() => readSession<{ activeTab?: 'vpcs' | 'eips'; region: string }>(cacheKey, {
    activeTab: 'vpcs',
    region: defaultRegion || 'ap-southeast-1',
  }));
  const [activeTab, setActiveTabState] = useState<'vpcs' | 'eips'>(cached.activeTab || 'vpcs');
  const [region, setRegionState] = useState(cached.region);
  const lists = awsRegions.forRegion(accountKey, region);
  const networks = React.useSyncExternalStore(lists.vpcs.subscribe, lists.vpcs.get);
  const addresses = React.useSyncExternalStore(lists.eips.subscribe, lists.eips.get);
  const { loading } = networks;
  const vpcs = networks.data?.vpcs ?? [];
  const [mutating, setMutating] = useState(false);
  const disabled = loading || mutating || networks.stale || !!networks.error;
  const [detailId, setDetailId] = useState<string>();
  const detailVpc = vpcs.find((v) => v.vpc_id === detailId);

  const setActiveTab = (t: 'vpcs' | 'eips') => {
    setActiveTabState(t);
    writeSession(cacheKey, { activeTab: t });
  };

  const setRegion = (r: string) => {
    setDetailId(undefined);
    setRegionState(r);
    writeSession(cacheKey, { region: r });
  };

  const allowedVpcRegions = activeAccount?.profile?.allowed_ec2_regions || [];
  const effectiveRegions = useMemo(() => {
    if (allowedVpcRegions.length === 0) return regions;
    const set = new Set(allowedVpcRegions);
    const filtered = regions.filter((r) => set.has(r.code));
    return filtered.length > 0 ? filtered : regions;
  }, [regions, allowedVpcRegions]);

  useEffect(() => {
    if (allowedVpcRegions.length > 0 && !allowedVpcRegions.includes(region)) {
      setRegion(allowedVpcRegions[0]);
    }
  }, [allowedVpcRegions, region]);

  const regionSelectProps = useRegionSelectProps(effectiveRegions, lang);

  const fetchVpcs = lists.vpcs.refresh;

  const idleCount = addresses.stale || addresses.error ? 0 :
    addresses.data?.eips.filter((e) => !e.is_attached).length ?? 0;
  if (!activeAccount) return (
    <ProCard bordered>
      <Empty description={zh ? '尚未配置 AWS 账户' : 'No AWS accounts configured'}>
        <Button type="primary" onClick={onManageAccounts}>{zh ? '添加 AWS 账户' : 'Add AWS account'}</Button>
      </Empty>
    </ProCard>
  );
  const context = [activeAccount.name, activeAccount.account_id, region].filter(Boolean).join(' · ');
  const columns: ReportColumn<VpcItem>[] = [
    {
      title: 'VPC ID',
      width: 208,
      dataIndex: 'vpc_id',
      render: (_, r) => (
        <Space wrap>
          <Typography.Text copyable code>
            {r.vpc_id}
          </Typography.Text>
          {r.is_default && <Tag color="blue">{lang === 'zh' ? '默认' : 'Default'}</Tag>}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '名称' : 'Name',
      dataIndex: 'name',
      render: (_, r) => r.name || '-',
    },
    {
      title: 'IPv4 CIDR',
      width: 132,
      dataIndex: 'cidr_block',
      render: (_, r) => <Tag>{r.cidr_block}</Tag>,
    },
    {
      title: 'IPv6 CIDR',
      dataIndex: 'ipv6_cidrs',
      render: (_, r) =>
        r.ipv6_cidrs.length > 0 ? (
          <Space wrap>
            {r.ipv6_cidrs.map((c) => (
              <Tag color="purple" key={c}>
                {c}
              </Tag>
            ))}
          </Space>
        ) : (
          <Tag>{lang === 'zh' ? '未开启' : 'Disabled'}</Tag>
        ),
    },
    {
      title: lang === 'zh' ? '子网 / IGW / 安全组' : 'Subnets / IGWs / SGs',
      render: (_, r) => (
        <Space wrap size={4}>
          <Tag color="cyan">{r.subnets.length} {zh ? '子网' : 'Subnets'}</Tag>
          <Tag color="geekblue">{r.internet_gateways.length} IGW</Tag>
          <Tag color="gold">{r.security_groups.length} {zh ? '安全组' : 'SGs'}</Tag>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      actions: true,
      width: 233,
      render: (_, r) => (
        <Space wrap size={6}>
          <Button size="small" icon={<EyeOutlined />} onClick={() => setDetailId(r.vpc_id)}>
            {lang === 'zh' ? '详情' : 'Details'}
          </Button>
          {r.ipv6_cidrs.length === 0 && (
            <Button
              disabled={disabled}
              size="small"
              icon={<CloudSyncOutlined />}
              onClick={async () => {
                try {
                  setMutating(true);
                  await api.enableVpcIpv6(region, r.vpc_id);
                  message.success(lang === 'zh' ? '已为 VPC 关联 Amazon IPv6 CIDR' : 'IPv6 CIDR associated');
                  await fetchVpcs();
                } catch (e: any) {
                  message.error(e.message);
                } finally {
                  setMutating(false);
                }
              }}
            >
              {lang === 'zh' ? '开启 IPv6' : 'Enable IPv6'}
            </Button>
          )}
          <Popconfirm
            disabled={disabled}
            overlayClassName="account-remove"
            description={context + ' · ' + r.vpc_id}
            okButtonProps={{ danger: true }}
            title={lang === 'zh' ? '确认删除该 VPC？（需先清空其下资源）' : 'Delete this VPC?'}
            onConfirm={async () => {
              try {
                setMutating(true);
                await api.deleteVpc(region, r.vpc_id);
                message.success(lang === 'zh' ? 'VPC 已删除' : 'VPC deleted');
                await fetchVpcs();
              } catch (e: any) {
                message.error(e.message);
              } finally {
                setMutating(false);
              }
            }}
          >
            <Button size="small" disabled={disabled} aria-label={zh ? '删除 VPC' : 'Delete VPC'} danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} className="management">
      <ProCard bordered size="small">
        <div className="instance-scope">
          <div className="instance-field">
            <Typography.Text strong>
              <UserOutlined style={{ color: '#52c41a' }} /> {zh ? '当前账户' : 'Account'}
            </Typography.Text>
            <AccountSelect
              accounts={accounts}
              value={activeAccount.id}
              onChange={(id) => onSelectAccount(id)}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: 260 }}
            />
          </div>
          <div className="instance-scope-meta">
            {activeAccount.account_id && <Typography.Text type="secondary">ID {activeAccount.account_id}</Typography.Text>}
            <Button type="link" onClick={onManageAccounts}>{zh ? '管理账户' : 'Manage accounts'}</Button>
          </div>
        </div>
      </ProCard>
      <Segmented
        className="manage-segments"
        value={activeTab}
        onChange={(key) => setActiveTab(key as 'vpcs' | 'eips')}
        options={[
          { value: 'vpcs', label: zh ? 'VPC 管理' : 'VPCs' },
          { value: 'eips', label: (zh ? '弹性 IP 管理' : 'Elastic IPs') +
            (idleCount ? ' · ' + idleCount + (zh ? ' 闲置' : ' idle') : '') },
        ]}
      />
      <ProCard bordered>
        {activeTab === 'eips' ? (
          <ElasticIpPanel
            key={region}
            lang={lang}
            account={activeAccount}
            region={region}
            onRegionChange={setRegion}
            regions={effectiveRegions}
          />
        ) : (
          <Space direction="vertical" size="middle" style={{ width: '100%' }}>
            <NetworkTools
              zh={zh}
              title={zh ? 'VPC 列表' : 'VPCs'}
              time={networks.updatedAt}
              count={vpcs.length}
              total={vpcs.length}
              actions={<>
                <Button icon={<ReloadOutlined />} loading={loading} disabled={mutating} onClick={fetchVpcs}>
                  {zh ? '查询 VPC' : 'Refresh VPCs'}
                </Button>
                <Button
                  disabled={mutating || loading}
                  onClick={async () => {
                    try {
                      setMutating(true);
                      const res = await api.createDefaultVpc(region);
                      message.success(`Default VPC: ${res.vpc_id}`);
                      await fetchVpcs();
                    } catch (e: any) {
                      message.error(e.message);
                    } finally {
                      setMutating(false);
                    }
                  }}
                >
                  {lang === 'zh' ? '创建默认 VPC' : 'Create Default VPC'}
                </Button>
                <ModalForm
                  key={region}
                  modalProps={{ className: 'instance-dialog network-dialog', width: 540, destroyOnClose: true }}
                  title={lang === 'zh' ? `新建 VPC (${region})` : `Create VPC (${region})`}
                  trigger={
                    <Button type="primary" disabled={loading || mutating} icon={<PlusOutlined />}>{lang === 'zh' ? '新建 VPC' : 'Create VPC'}</Button>
                  }
                  initialValues={{ cidr_block: '10.0.0.0/16', enable_ipv6: true }}
                  onFinish={async (vals) => {
                    try {
                      const res = await api.createVpc({ region, ...(vals as any) });
                      message.success(`VPC Created: ${res.vpc_id}`);
                      await fetchVpcs();
                      return true;
                    } catch (e: any) {
                      message.error(e.message);
                      return false;
                    }
                  }}
                >
                  <div style={{ marginBottom: 12 }}>{context}</div>
                  <ProFormText name="name" label={lang === 'zh' ? '名称' : 'Name'} placeholder="my-vpc" />
                  <ProFormText
                    name="cidr_block"
                    label="IPv4 CIDR"
                    rules={[{ required: true }]}
                  />
                  <ProFormSwitch
                    name="enable_ipv6"
                    label={lang === 'zh' ? '同时分配 Amazon IPv6 CIDR' : 'Allocate Amazon IPv6 CIDR'}
                  />
                </ModalForm>
              </>}
            >
              <Select {...regionSelectProps} aria-label={zh ? '区域' : 'Region'} value={region} onChange={setRegion} />
            </NetworkTools>
            {networks.error && <QueryError error={networks.error} zh={zh} hasData={!!networks.data} />}
            {networks.stale && networks.data && !loading && <Alert showIcon type="warning"
              message={zh ? '网络状态可能已变化，请重新查询后操作。' : 'Networks may have changed. Refresh before acting.'} />}
            <ReportTable<VpcItem>
              compactAt={1030}
              rowKey="vpc_id"
              columns={columns}
              dataSource={vpcs}
              loading={loading}
              pagination={false}
              locale={{ emptyText: networkEmpty(zh, loading, networks.stale ? undefined : networks.updatedAt, !!networks.error) }}
            />
          </Space>
        )}
      </ProCard>

      <Drawer
        rootClassName="instance-drawer account-detail network-drawer"
        open={Boolean(detailVpc)}
        onClose={() => setDetailId(undefined)}
        width="min(720px, 100vw)"
        title={detailVpc ? `VPC: ${detailVpc.vpc_id}` : ''}
      >
        {detailVpc && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Typography.Text type="secondary">{context}</Typography.Text>
            <ProDescriptions
              column={{ xs: 1, sm: 2 }}
              bordered
              dataSource={detailVpc}
              columns={[
                { title: 'VPC ID', dataIndex: 'vpc_id', copyable: true },
                { title: 'CIDR', dataIndex: 'cidr_block' },
                { title: lang === 'zh' ? '名称' : 'Name', dataIndex: 'name' },
                { title: lang === 'zh' ? '状态' : 'State', dataIndex: 'state' },
              ]}
            />
            <ProCard title={lang === 'zh' ? '子网列表 (Subnets)' : 'Subnets'} bordered>
              <ReportTable
                compactAt={575}
                rowKey="subnet_id"
                pagination={false}
                size="small"
                dataSource={detailVpc.subnets}
                columns={[
                  { title: 'Subnet ID', render: (_, r) => <Typography.Text copyable>{r.subnet_id}</Typography.Text> },
                  { title: 'AZ', dataIndex: 'availability_zone' },
                  { title: 'CIDR', dataIndex: 'cidr_block' },
                  { title: lang === 'zh' ? '可用 IP' : 'Avail IPs', dataIndex: 'available_ips' },
                  {
                    title: 'IPv6',
                    dataIndex: 'ipv6_cidrs',
                    render: (_, r) => (r.ipv6_cidrs?.length ? r.ipv6_cidrs.join(', ') : '-'),
                  },
                ]}
              />
            </ProCard>
            <ProCard title={lang === 'zh' ? '安全组 (Security Groups)' : 'Security Groups'} bordered>
              <ReportTable
                compactAt={575}
                rowKey="group_id"
                pagination={false}
                size="small"
                dataSource={detailVpc.security_groups}
                columns={[
                  { title: 'Group ID', render: (_, r) => <Typography.Text copyable>{r.group_id}</Typography.Text> },
                  { title: lang === 'zh' ? '名称' : 'Name', dataIndex: 'group_name' },
                  { title: lang === 'zh' ? '描述' : 'Description', dataIndex: 'description' },
                  {
                    title: lang === 'zh' ? '操作' : 'Action',
                    actions: true,
                    render: (_, sg) => (
                      <Popconfirm
                        overlayClassName="account-remove"
                        description={context + ' · ' + detailVpc.vpc_id + ' · ' + sg.group_id}
                        okButtonProps={{ danger: true }}
                        disabled={disabled}
                        title={
                          lang === 'zh'
                            ? '放行该安全组的全部入站端口 (0.0.0.0/0 & ::/0)？'
                            : 'Open all inbound ports (0.0.0.0/0 & ::/0)?'
                        }
                        onConfirm={async () => {
                          try {
                            await api.openSecurityGroup(region, sg.group_id);
                            message.success(lang === 'zh' ? '已放行全部入站规则' : 'All inbound traffic opened');
                          } catch (e: any) {
                            message.error(e.message);
                          }
                        }}
                      >
                        <Button disabled={disabled} size="small" icon={<UnlockOutlined />}>
                          {lang === 'zh' ? '放行全端口' : 'Open All'}
                        </Button>
                      </Popconfirm>
                    ),
                  },
                ]}
              />
            </ProCard>
          </Space>
        )}
      </Drawer>
    </Space>
  );
};
