import React, { useEffect, useMemo, useState } from 'react';
import {
  CloudSyncOutlined,
  DeleteOutlined,
  DeploymentUnitOutlined,
  EyeOutlined,
  GlobalOutlined,
  PlusOutlined,
  SearchOutlined,
  UnlockOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProDescriptions,
  ProFormSwitch,
  ProFormText,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import { App, Button, Drawer, Grid, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import { AccountSelect } from '../AccountSelect';
import { api } from '../api';
import { ElasticIpPanel } from '../ElasticIpPanel';
import { useRegionSelectProps } from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type {
  AccountSummary,
  BindableEc2Instance,
  ElasticIpItem,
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
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const cacheKey = `awspanel_vpc_${accountKey}`;
  const cached = readSession<{
    activeTab?: 'vpcs' | 'eips';
    region: string;
    vpcs: VpcItem[];
    eips?: ElasticIpItem[];
  }>(cacheKey, {
    activeTab: 'vpcs',
    region: defaultRegion || 'ap-southeast-1',
    vpcs: [],
    eips: [],
  });
  const [activeTab, setActiveTabState] = useState<'vpcs' | 'eips'>(cached.activeTab || 'vpcs');
  const [region, setRegionState] = useState(cached.region);
  const [loading, setLoading] = useState(false);
  const [vpcs, setVpcs] = useState<VpcItem[]>(cached.vpcs);
  const [detailVpc, setDetailVpc] = useState<VpcItem | null>(null);
  const [eips, setEips] = useState<ElasticIpItem[]>(cached.eips || []);
  const [eipLoading, setEipLoading] = useState(false);
  const [bindableInstances, setBindableInstances] = useState<BindableEc2Instance[]>([]);

  const setActiveTab = (t: 'vpcs' | 'eips') => {
    setActiveTabState(t);
    writeSession(cacheKey, { activeTab: t });
  };

  useEffect(() => {
    const next = readSession<{
      activeTab?: 'vpcs' | 'eips';
      region: string;
      vpcs: VpcItem[];
      eips?: ElasticIpItem[];
    }>(cacheKey, {
      activeTab: 'vpcs',
      region: defaultRegion || 'ap-southeast-1',
      vpcs: [],
      eips: [],
    });
    setActiveTabState(next.activeTab || 'vpcs');
    setRegionState(next.region);
    setVpcs(next.vpcs);
    setEips(next.eips || []);
    setBindableInstances([]);
    setDetailVpc(null);
  }, [cacheKey, defaultRegion]);

  const setRegion = (r: string) => {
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

  const fetchVpcs = async (targetRegion = region) => {
    setLoading(true);
    try {
      const res = await api.listVpcs(targetRegion);
      setVpcs(res.vpcs);
      writeSession(cacheKey, { region: targetRegion, vpcs: res.vpcs });
      if (detailVpc) {
        setDetailVpc(res.vpcs.find((v) => v.vpc_id === detailVpc.vpc_id) || null);
      }
      message.success(
        lang === 'zh' ? `已获取 ${res.vpcs.length} 个 VPC` : `Loaded ${res.vpcs.length} VPCs`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  const fetchEips = async (targetRegion = region) => {
    setEipLoading(true);
    try {
      const res = await api.listEips(targetRegion);
      const nextEips = res.eips || [];
      setEips(nextEips);
      setBindableInstances(res.instances || []);
      writeSession(cacheKey, { region: targetRegion, eips: nextEips });
      message.success(
        lang === 'zh'
          ? `在 ${targetRegion} 检测到 ${nextEips.length} 个弹性 IP`
          : `Found ${nextEips.length} Elastic IPs in ${targetRegion}`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setEipLoading(false);
    }
  };

  const idleEips = useMemo(() => eips.filter((e) => !e.is_attached), [eips]);

  const columns: ProColumns<VpcItem>[] = [
    {
      title: 'VPC ID',
      dataIndex: 'vpc_id',
      render: (_, r) => (
        <Space>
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
        <Space>
          <Tag color="cyan">{r.subnets.length} Subnets</Tag>
          <Tag color="geekblue">{r.internet_gateways.length} IGW</Tag>
          <Tag color="gold">{r.security_groups.length} SGs</Tag>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 240,
      render: (_, r) => [
        <Button key="detail" size="small" icon={<EyeOutlined />} onClick={() => setDetailVpc(r)}>
          {lang === 'zh' ? '详情' : 'Details'}
        </Button>,
        r.ipv6_cidrs.length === 0 && (
          <Button
            key="ipv6"
            size="small"
            icon={<CloudSyncOutlined />}
            onClick={async () => {
              try {
                await api.enableVpcIpv6(region, r.vpc_id);
                message.success(lang === 'zh' ? '已为 VPC 关联 Amazon IPv6 CIDR' : 'IPv6 CIDR associated');
                await fetchVpcs();
              } catch (e: any) {
                message.error(e.message);
              }
            }}
          >
            {lang === 'zh' ? '开启 IPv6' : 'Enable IPv6'}
          </Button>
        ),
        <Popconfirm
          key="del"
          title={lang === 'zh' ? '确认删除该 VPC？（需先清空其下资源）' : 'Delete this VPC?'}
          onConfirm={async () => {
            try {
              await api.deleteVpc(region, r.vpc_id);
              message.success(lang === 'zh' ? 'VPC 已删除' : 'VPC deleted');
              await fetchVpcs();
            } catch (e: any) {
              message.error(e.message);
            }
          }}
        >
          <Button size="small" danger icon={<DeleteOutlined />} />
        </Popconfirm>,
      ],
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <ProCard bordered size="small">
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap size={12}>
            <Typography.Text strong>
              {lang === 'zh' ? 'VPC 当前账户' : 'VPC Account'}
            </Typography.Text>
            <AccountSelect
              accounts={accounts}
              value={activeAccount?.id}
              onChange={(id) => onSelectAccount(id)}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: isMobile ? '100%' : 280, minWidth: isMobile ? 220 : 280 }}
            />
          </Space>
          {activeAccount?.profile?.account_type === 'free_plan' && (
            <Tag color="gold">
              {lang === 'zh' ? 'AWS Free Plan 受限账户' : 'AWS Free Plan'}
            </Tag>
          )}
        </Space>
      </ProCard>

      <ProCard
        bordered
        tabs={{
          activeKey: activeTab,
          onChange: (k) => setActiveTab(k as 'vpcs' | 'eips'),
          items: [
            {
              key: 'vpcs',
              label: (
                <Space size={6}>
                  <DeploymentUnitOutlined />
                  <span>{lang === 'zh' ? 'VPC 管理' : 'VPCs'}</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" size={16} style={{ width: '100%' }}>
                  <Space wrap style={{ width: '100%' }}>
                    <Select
                      {...regionSelectProps}
                      value={region}
                      onChange={setRegion}
                      style={{ width: isMobile ? '100%' : 300, minWidth: isMobile ? 220 : 300 }}
                    />
                    <Button type="primary" icon={<SearchOutlined />} loading={loading} onClick={() => fetchVpcs()}>
                      {lang === 'zh' ? '检查' : 'Check'}
                    </Button>
                    <Button
                      onClick={async () => {
                        try {
                          const res = await api.createDefaultVpc(region);
                          message.success(`Default VPC: ${res.vpc_id}`);
                          await fetchVpcs();
                        } catch (e: any) {
                          message.error(e.message);
                        }
                      }}
                    >
                      {lang === 'zh' ? '创建默认 VPC' : 'Create Default VPC'}
                    </Button>
                    <ModalForm
                      title={lang === 'zh' ? `新建 VPC (${region})` : `Create VPC (${region})`}
                      trigger={
                        <Button icon={<PlusOutlined />}>{lang === 'zh' ? '新建 VPC' : 'Create VPC'}</Button>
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
                  </Space>

                  <ProTable<VpcItem>
                    rowKey="vpc_id"
                    columns={columns}
                    dataSource={vpcs}
                    loading={loading}
                    scroll={{ x: 'max-content' }}
                    search={false}
                    options={false}
                    pagination={false}
                    locale={{
                      emptyText: lang === 'zh' ? '请选择区域并点击检查' : 'Select a region and click Check',
                    }}
                  />
                </Space>
              ),
            },
            {
              key: 'eips',
              label: (
                <Space size={6}>
                  <GlobalOutlined />
                  <span>{lang === 'zh' ? '弹性 IP 管理' : 'Elastic IPs'}</span>
                  {idleEips.length > 0 && (
                    <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                      {idleEips.length} {lang === 'zh' ? '闲置' : 'Idle'}
                    </Tag>
                  )}
                </Space>
              ),
              children: (
                <ElasticIpPanel
                  lang={lang}
                  region={region}
                  onRegionChange={setRegion}
                  regions={effectiveRegions}
                  eips={eips}
                  bindableInstances={bindableInstances}
                  loading={eipLoading}
                  onRefresh={fetchEips}
                />
              ),
            },
          ],
        }}
      />

      <Drawer
        open={Boolean(detailVpc)}
        onClose={() => setDetailVpc(null)}
        width={isMobile ? '100%' : 720}
        title={detailVpc ? `VPC: ${detailVpc.vpc_id}` : ''}
      >
        {detailVpc && (
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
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
              <ProTable
                rowKey="subnet_id"
                search={false}
                options={false}
                pagination={false}
                size="small"
                dataSource={detailVpc.subnets}
                columns={[
                  { title: 'Subnet ID', dataIndex: 'subnet_id', copyable: true },
                  { title: 'AZ', dataIndex: 'availability_zone' },
                  { title: 'CIDR', dataIndex: 'cidr_block' },
                  { title: lang === 'zh' ? '可用 IP' : 'Avail IPs', dataIndex: 'available_ips' },
                  {
                    title: 'IPv6',
                    dataIndex: 'ipv6_cidrs',
                    render: (_, r: any) => (r.ipv6_cidrs?.length ? r.ipv6_cidrs.join(', ') : '-'),
                  },
                ]}
              />
            </ProCard>
            <ProCard title={lang === 'zh' ? '安全组 (Security Groups)' : 'Security Groups'} bordered>
              <ProTable
                rowKey="group_id"
                search={false}
                options={false}
                pagination={false}
                size="small"
                dataSource={detailVpc.security_groups}
                columns={[
                  { title: 'Group ID', dataIndex: 'group_id', copyable: true },
                  { title: lang === 'zh' ? '名称' : 'Name', dataIndex: 'group_name' },
                  { title: lang === 'zh' ? '描述' : 'Description', dataIndex: 'description', ellipsis: true },
                  {
                    title: lang === 'zh' ? '操作' : 'Action',
                    valueType: 'option',
                    render: (_, sg: any) => [
                      <Popconfirm
                        key="open"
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
                        <Button size="small" icon={<UnlockOutlined />}>
                          {lang === 'zh' ? '放行全端口' : 'Open All'}
                        </Button>
                      </Popconfirm>,
                    ],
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
