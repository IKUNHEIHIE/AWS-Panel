import React, { useEffect, useMemo, useState } from 'react';
import {
  CloudSyncOutlined,
  DeleteOutlined,
  EyeOutlined,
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
import { useRegionSelectProps } from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type { AccountSummary, RegionInfo, VpcItem } from '../types';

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
  const cached = readSession<{ region: string; vpcs: VpcItem[] }>(cacheKey, {
    region: defaultRegion || 'ap-southeast-1',
    vpcs: [],
  });
  const [region, setRegionState] = useState(cached.region);
  const [loading, setLoading] = useState(false);
  const [vpcs, setVpcs] = useState<VpcItem[]>(cached.vpcs);
  const [detailVpc, setDetailVpc] = useState<VpcItem | null>(null);

  useEffect(() => {
    const next = readSession<{ region: string; vpcs: VpcItem[] }>(cacheKey, {
      region: defaultRegion || 'ap-southeast-1',
      vpcs: [],
    });
    setRegionState(next.region);
    setVpcs(next.vpcs);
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
    <ProCard title={lang === 'zh' ? '管理 VPC' : 'Manage VPCs'} bordered headerBordered>
      <Space wrap style={{ marginBottom: 16, width: '100%' }}>
        <AccountSelect
          accounts={accounts}
          value={activeAccount?.id}
          onChange={(id) => onSelectAccount(id)}
          lang={lang}
          onManageAccounts={onManageAccounts}
          style={{ width: isMobile ? '100%' : 240, minWidth: isMobile ? 220 : 240 }}
        />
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
    </ProCard>
  );
};
