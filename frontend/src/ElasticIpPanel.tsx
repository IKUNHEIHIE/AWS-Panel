import React, { useMemo, useState } from 'react';
import {
  DeleteOutlined,
  DisconnectOutlined,
  LinkOutlined,
  PlusOutlined,
  SearchOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProFormSelect,
  ProFormText,
  ProTable,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import { Alert, App, Button, Grid, Modal, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import { useAwsApi } from './AwsScope';
import { useRegionSelectProps } from './regionFavorites';
import type { BindableEc2Instance, ElasticIpItem, RegionInfo } from './types';

interface Props {
  lang: 'zh' | 'en';
  region: string;
  onRegionChange: (region: string) => void;
  regions: RegionInfo[];
  eips: ElasticIpItem[];
  bindableInstances: BindableEc2Instance[];
  loading: boolean;
  onRefresh: (targetRegion?: string) => Promise<void>;
}

export const ElasticIpPanel: React.FC<Props> = ({
  lang,
  region,
  onRegionChange,
  regions,
  eips,
  bindableInstances,
  loading,
  onRefresh,
}) => {
  const api = useAwsApi();
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const regionSelectProps = useRegionSelectProps(regions, lang);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bindTarget, setBindTarget] = useState<ElasticIpItem | null>(null);
  const [bindInstanceId, setBindInstanceId] = useState<string | undefined>(undefined);
  const [bindSubmitting, setBindSubmitting] = useState(false);

  const idleEips = useMemo(() => eips.filter((e) => !e.is_attached), [eips]);

  const instanceOptions = useMemo(
    () =>
      bindableInstances.map((inst) => ({
        value: inst.instance_id,
        label: `${inst.name ? `${inst.name} (${inst.instance_id})` : inst.instance_id} · ${inst.state}${
          inst.public_ip ? ` · ${inst.public_ip}` : ''
        }`,
      })),
    [bindableInstances]
  );

  const handleDisassociate = async (item: ElasticIpItem) => {
    if (!item.association_id) return;
    setBusyId(item.allocation_id);
    try {
      await api.disassociateEip(region, item.association_id, item.allocation_id);
      message.success(
        lang === 'zh'
          ? `已解绑弹性 IP (${item.public_ip})`
          : `Disassociated Elastic IP (${item.public_ip})`
      );
      await onRefresh(region);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleRelease = async (item: ElasticIpItem) => {
    setBusyId(item.allocation_id);
    try {
      await api.releaseEip(region, item.allocation_id, item.association_id || undefined);
      message.success(
        lang === 'zh'
          ? `已释放弹性 IP (${item.public_ip || item.allocation_id})`
          : `Released Elastic IP (${item.public_ip || item.allocation_id})`
      );
      await onRefresh(region);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setBusyId(null);
    }
  };

  const handleReleaseAllIdle = async () => {
    if (idleEips.length === 0) return;
    setBulkBusy(true);
    let okCount = 0;
    let failCount = 0;
    try {
      for (const item of idleEips) {
        try {
          await api.releaseEip(region, item.allocation_id);
          okCount += 1;
        } catch {
          failCount += 1;
        }
      }
      if (failCount > 0) {
        message.warning(
          lang === 'zh'
            ? `已释放 ${okCount} 个闲置弹性 IP，${failCount} 个失败`
            : `Released ${okCount} idle EIP(s), ${failCount} failed`
        );
      } else {
        message.success(
          lang === 'zh'
            ? `已释放全部 ${okCount} 个闲置弹性 IP`
            : `Released all ${okCount} idle EIP(s)`
        );
      }
      await onRefresh(region);
    } finally {
      setBulkBusy(false);
    }
  };

  const columns: ProColumns<ElasticIpItem>[] = [
    {
      title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
      dataIndex: 'public_ip',
      render: (_, r) => (
        <Space size={6} wrap>
          <Typography.Text copyable code>
            {r.public_ip || '-'}
          </Typography.Text>
          {r.name && <Tag color="blue">{r.name}</Tag>}
        </Space>
      ),
    },
    {
      title: 'Allocation ID',
      dataIndex: 'allocation_id',
      render: (_, r) => (
        <Typography.Text copyable code>
          {r.allocation_id}
        </Typography.Text>
      ),
    },
    {
      title: lang === 'zh' ? '绑定状态' : 'Status',
      dataIndex: 'is_attached',
      render: (_, r) => {
        if (r.instance_id) {
          return <Tag color="success">{lang === 'zh' ? '已绑定实例' : 'Associated (EC2)'}</Tag>;
        }
        if (r.is_attached) {
          return (
            <Tag color="processing">
              {lang === 'zh' ? '已绑定网卡 / NAT' : 'Associated (ENI / NAT)'}
            </Tag>
          );
        }
        return (
          <Tag color="warning">
            {lang === 'zh' ? '未绑定（闲置 $0.005/h）' : 'Unassociated ($0.005/hr)'}
          </Tag>
        );
      },
    },
    {
      title: lang === 'zh' ? '关联资源' : 'Target',
      render: (_, r) => {
        if (r.instance_id) {
          return (
            <Space direction="vertical" size={2}>
              <Space size={6} wrap>
                {r.instance_name && <Typography.Text strong>{r.instance_name}</Typography.Text>}
                <Typography.Text copyable code>
                  {r.instance_id}
                </Typography.Text>
              </Space>
              {r.private_ip && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {lang === 'zh' ? '内网' : 'Private'}: {r.private_ip}
                </Typography.Text>
              )}
            </Space>
          );
        }
        if (r.network_interface_id) {
          return (
            <Space direction="vertical" size={2}>
              <Typography.Text code>{r.network_interface_id}</Typography.Text>
              {r.private_ip && (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {lang === 'zh' ? '内网' : 'Private'}: {r.private_ip}
                </Typography.Text>
              )}
            </Space>
          );
        }
        return <Typography.Text type="secondary">-</Typography.Text>;
      },
    },
    {
      title: lang === 'zh' ? '网络域' : 'Domain',
      dataIndex: 'domain',
      width: 100,
      render: (_, r) => <Tag>{(r.domain || 'vpc').toUpperCase()}</Tag>,
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 240,
      render: (_, r) => {
        const busy = busyId === r.allocation_id;
        const actions: React.ReactNode[] = [];
        if (!r.is_attached) {
          actions.push(
            <Button
              key="bind"
              size="small"
              icon={<LinkOutlined />}
              loading={busy}
              onClick={() => {
                setBindTarget(r);
                setBindInstanceId(bindableInstances[0]?.instance_id);
              }}
            >
              {lang === 'zh' ? '绑定实例' : 'Associate'}
            </Button>
          );
        } else if (r.association_id) {
          actions.push(
            <Popconfirm
              key="unbind"
              title={
                lang === 'zh'
                  ? `确认解绑弹性 IP ${r.public_ip}？`
                  : `Disassociate Elastic IP ${r.public_ip}?`
              }
              description={
                lang === 'zh'
                  ? '解绑后该 EIP 将保留在账户中并继续按 $0.005/小时 计费；原运行中 EC2 实例会重新获得动态公网 IP。'
                  : 'The EIP remains allocated ($0.005/hr). Running EC2 instances receive a new dynamic public IP.'
              }
              onConfirm={() => handleDisassociate(r)}
            >
              <Button size="small" icon={<DisconnectOutlined />} loading={busy}>
                {lang === 'zh' ? '解绑' : 'Disassociate'}
              </Button>
            </Popconfirm>
          );
        }
        actions.push(
          <Popconfirm
            key="release"
            title={
              r.is_attached
                ? lang === 'zh'
                  ? `确认解绑并永久释放 ${r.public_ip}？`
                  : `Disassociate & permanently release ${r.public_ip}?`
                : lang === 'zh'
                  ? `确认永久释放闲置弹性 IP ${r.public_ip}？`
                  : `Permanently release idle EIP ${r.public_ip}?`
            }
            description={
              r.is_attached
                ? lang === 'zh'
                  ? '释放后该公网 IP 将永久归还 AWS 无法找回；绑定该 IP 的实例/网卡将失去此固定 IP。'
                  : 'Once released, this IP cannot be recovered.'
                : lang === 'zh'
                  ? '释放后即停止按小时计费。'
                  : 'Releasing stops hourly IPv4 billing immediately.'
            }
            okButtonProps={{ danger: true }}
            onConfirm={() => handleRelease(r)}
          >
            <Button size="small" danger icon={<DeleteOutlined />} loading={busy}>
              {r.is_attached
                ? lang === 'zh'
                  ? '解绑并释放'
                  : 'Detach & Release'
                : lang === 'zh'
                  ? '释放'
                  : 'Release'}
            </Button>
          </Popconfirm>
        );
        return actions;
      },
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
        <Space wrap style={{ width: isMobile ? '100%' : undefined }}>
          <Select
            {...regionSelectProps}
            value={region}
            onChange={onRegionChange}
            style={{ width: isMobile ? '100%' : 320, minWidth: isMobile ? 220 : 320 }}
          />
          <Button
            type="primary"
            icon={<SearchOutlined />}
            loading={loading}
            onClick={() => onRefresh(region)}
          >
            {lang === 'zh' ? '检查弹性 IP' : 'Check Elastic IPs'}
          </Button>
        </Space>

        <Space wrap>
          <ModalForm
            title={lang === 'zh' ? `申请弹性 IP (${region})` : `Allocate Elastic IP (${region})`}
            width={480}
            trigger={
              <Button icon={<PlusOutlined />}>
                {lang === 'zh' ? '申请弹性 IP' : 'Allocate EIP'}
              </Button>
            }
            modalProps={{ destroyOnClose: true }}
            onFinish={async (vals: { name?: string; instance_id?: string }) => {
              try {
                const res = await api.allocateStandaloneEip(
                  region,
                  vals.name || '',
                  vals.instance_id || ''
                );
                message.success(
                  lang === 'zh'
                    ? `已申请弹性 IP: ${res.public_ip} (${res.allocation_id})`
                    : `Allocated Elastic IP: ${res.public_ip}`
                );
                await onRefresh(region);
                return true;
              } catch (e: any) {
                message.error(e.message);
                return false;
              }
            }}
          >
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 16 }}
              message={
                lang === 'zh'
                  ? '弹性 IP 属于当前区域的 VPC 域公网 IPv4，按 $0.005/小时（约 $3.6/月）计费。'
                  : 'VPC Elastic IPs are billed at $0.005/hr (~$3.6/mo) per public IPv4.'
              }
            />
            <ProFormText
              name="name"
              label={lang === 'zh' ? '备注名称（Name 标签，可选）' : 'Name Tag (Optional)'}
              placeholder="e.g. prod-web-eip"
            />
            <ProFormSelect
              name="instance_id"
              label={lang === 'zh' ? '申请后立即绑定到 EC2 实例（可选）' : 'Associate to EC2 Instance (Optional)'}
              placeholder={
                instanceOptions.length > 0
                  ? lang === 'zh'
                    ? '留空则仅申请，不绑定'
                    : 'Leave blank to allocate only'
                  : lang === 'zh'
                    ? '先点击「检查弹性 IP」加载当前区域可选实例，或留空直接申请'
                    : 'Click Check first to load instances, or leave blank'
              }
              allowClear
              showSearch
              options={instanceOptions}
            />
          </ModalForm>

          {idleEips.length > 0 && (
            <Popconfirm
              title={
                lang === 'zh'
                  ? `确认释放当前区域全部 ${idleEips.length} 个未绑定闲置弹性 IP？`
                  : `Release all ${idleEips.length} unassociated Elastic IP(s)?`
              }
              okButtonProps={{ danger: true }}
              onConfirm={handleReleaseAllIdle}
            >
              <Button danger icon={<DeleteOutlined />} loading={bulkBusy}>
                {lang === 'zh'
                  ? `释放全部闲置 IP (${idleEips.length})`
                  : `Release All Idle (${idleEips.length})`}
              </Button>
            </Popconfirm>
          )}
        </Space>
      </Space>

      {idleEips.length > 0 && (
        <Alert
          type="warning"
          showIcon
          message={
            lang === 'zh'
              ? `当前区域有 ${idleEips.length} 个未绑定的闲置弹性 IP（按 $0.005/小时 计费），如不再使用建议立即释放。`
              : `${idleEips.length} unassociated Elastic IP(s) in this region ($0.005/hr each). Consider releasing them if unused.`
          }
        />
      )}

      <ProTable<ElasticIpItem>
        rowKey="allocation_id"
        columns={columns}
        dataSource={eips}
        loading={loading}
        scroll={{ x: 'max-content' }}
        search={false}
        options={false}
        pagination={{ pageSize: 20, hideOnSinglePage: true }}
        locale={{
          emptyText:
            lang === 'zh'
              ? '当前区域暂无弹性 IP，可点击「检查弹性 IP」刷新或「申请弹性 IP」'
              : 'No Elastic IPs loaded. Click Check Elastic IPs or Allocate EIP.',
        }}
      />

      <Modal
        open={Boolean(bindTarget)}
        title={
          bindTarget
            ? lang === 'zh'
              ? `绑定弹性 IP (${bindTarget.public_ip}) 到 EC2 实例`
              : `Associate Elastic IP (${bindTarget.public_ip})`
            : ''
        }
        onCancel={() => {
          setBindTarget(null);
          setBindInstanceId(undefined);
        }}
        confirmLoading={bindSubmitting}
        okText={lang === 'zh' ? '确认绑定' : 'Associate'}
        cancelText={lang === 'zh' ? '取消' : 'Cancel'}
        okButtonProps={{ disabled: !bindInstanceId }}
        onOk={async () => {
          if (!bindTarget || !bindInstanceId) return;
          setBindSubmitting(true);
          try {
            await api.associateEip(region, bindTarget.allocation_id, bindInstanceId);
            message.success(
              lang === 'zh'
                ? `已将 ${bindTarget.public_ip} 绑定至 ${bindInstanceId}`
                : `Associated ${bindTarget.public_ip} to ${bindInstanceId}`
            );
            setBindTarget(null);
            setBindInstanceId(undefined);
            await onRefresh(region);
          } catch (e: any) {
            message.error(e.message);
          } finally {
            setBindSubmitting(false);
          }
        }}
      >
        <Space direction="vertical" size={12} style={{ width: '100%' }}>
          <Alert
            type="info"
            showIcon
            message={
              lang === 'zh'
                ? '绑定弹性 IP 后，AWS 会自动移除该实例原有的动态公网 IP（不会同时收取两个 IP 费用）。'
                : 'AWS automatically removes the existing dynamic public IP when associating an Elastic IP.'
            }
          />
          <Select
            style={{ width: '100%' }}
            showSearch
            optionFilterProp="label"
            placeholder={
              lang === 'zh'
                ? '选择当前区域的 EC2 实例'
                : 'Select an EC2 instance in this region'
            }
            value={bindInstanceId}
            onChange={setBindInstanceId}
            options={instanceOptions}
            notFoundContent={
              lang === 'zh'
                ? '当前区域暂无可绑定的运行中/已关机实例（请先点击检查刷新）'
                : 'No active instances found in this region'
            }
          />
        </Space>
      </Modal>
    </Space>
  );
};
