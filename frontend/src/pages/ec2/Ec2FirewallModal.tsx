import { sizes } from '../instances/InstanceUI';
import React from 'react';
import { DeleteOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  ProCard,
  ProForm,
  ProFormDigit,
  ProFormSelect,
  ProFormText,
  ProTable,
} from '@ant-design/pro-components';
import { Alert, App, Button, Drawer, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import type { FormInstance } from 'antd';
import { useAwsApi } from '../../AwsScope';
import type { Ec2Instance } from '../../types';

interface Props {
  lang: 'zh' | 'en';
  isMobile: boolean;
  open: boolean;
  onClose: () => void;
  region: string;
  instance: Ec2Instance | null;
  loading: boolean;
  setLoading: (v: boolean) => void;
  groups: any[];
  selectedSg: string | undefined;
  setSelectedSg: (v: string | undefined) => void;
  form: FormInstance;
  onReload: (instanceId: string) => Promise<void>;
}

export const Ec2FirewallModal: React.FC<Props> = ({
  lang,
  isMobile,
  open,
  onClose,
  region,
  instance,
  loading,
  setLoading,
  groups,
  selectedSg,
  setSelectedSg,
  form,
  onReload,
}) => {
  const api = useAwsApi();
  const { message } = App.useApp();
  const activeSg = groups.find((g) => g.group_id === selectedSg) || groups[0];

  const quickAdd = async (proto: string, port: number, desc: string) => {
    if (!instance || !activeSg) return;
    setLoading(true);
    try {
      await api.manageEc2Firewall({
        region,
        instance_id: instance.instance_id,
        op: 'add_rule',
        group_id: activeSg.group_id,
        protocol: proto,
        from_port: port,
        to_port: port,
        cidr: 'both',
        description: desc,
      });
      message.success(lang === 'zh' ? `已放行 ${desc} (${port}/${proto.toUpperCase()})` : `Opened ${port}/${proto}`);
      await onReload(instance.instance_id);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  return (
    <Drawer
      open={open}
      onClose={onClose}
      footer={null}
      width={isMobile ? '100%' : sizes.firewall}
      title={
        lang === 'zh'
          ? `防火墙 · ${instance?.instance_id}`
          : `Firewall · ${instance?.instance_id}`
      }
    >
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {!loading && groups.length === 0 && (
          <Alert
            type="warning"
            showIcon
            message={
              instance?.state === 'terminated'
                ? lang === 'zh'
                  ? '该实例状态为已终止 (terminated)，AWS 已自动解绑其安全组，无法配置防火墙规则。请选择运行中或已停止的实例。'
                  : 'This instance is terminated and has no attached security groups.'
                : lang === 'zh'
                  ? '未检测到该实例绑定的安全组，请点击刷新重试。'
                  : 'No security groups found for this instance.'
            }
          />
        )}
        <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
          <Space wrap>
            <Select
              style={{ width: isMobile ? '100%' : 280, minWidth: isMobile ? 200 : 280 }}
              value={activeSg?.group_id}
              onChange={setSelectedSg}
              options={groups.map((g) => ({
                value: g.group_id,
                label: `${g.group_name} (${g.group_id})`,
              }))}
            />
            <Button
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={() => instance && onReload(instance.instance_id)}
            >
              {lang === 'zh' ? '刷新' : 'Refresh'}
            </Button>
          </Space>

          <Popconfirm
            title={
              lang === 'zh'
                ? '一键放行该安全组的全部入站端口（IPv4 0.0.0.0/0 + IPv6 ::/0）？'
                : 'Open all inbound ports (IPv4 & IPv6)?'
            }
            disabled={!activeSg}
            onConfirm={async () => {
              if (!instance || !activeSg) return;
              setLoading(true);
              try {
                await api.manageEc2Firewall({
                  region,
                  instance_id: instance.instance_id,
                  op: 'open_all',
                  group_id: activeSg.group_id,
                });
                message.success(lang === 'zh' ? '已一键放行全部入站端口' : 'Opened all inbound ports');
                await onReload(instance.instance_id);
              } catch (e: any) {
                message.error(e.message);
              } finally {
                setLoading(false);
              }
            }}
          >
            <Button type="primary" danger loading={loading} disabled={!activeSg}>
              {lang === 'zh' ? '一键放行全部端口' : 'Open All Ports'}
            </Button>
          </Popconfirm>
        </Space>

        <Space wrap>
          <Typography.Text type="secondary">
            {lang === 'zh' ? '快捷放行常用端口：' : 'Quick Presets:'}
          </Typography.Text>
          <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 22, 'SSH')}>+ SSH (22)</Button>
          <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 80, 'HTTP')}>+ HTTP (80)</Button>
          <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 443, 'HTTPS')}>+ HTTPS (443)</Button>
          <Button size="small" disabled={!activeSg} onClick={() => quickAdd('tcp', 3389, 'RDP')}>+ RDP (3389)</Button>
        </Space>

        <ProCard bordered title={lang === 'zh' ? '放行固定端口 / 端口段' : 'Add Custom Port Rule'}>
          <ProForm
            form={form}
            layout={isMobile ? 'vertical' : 'inline'}
            initialValues={{ protocol: 'tcp', from_port: 8080, to_port: 8080, cidr: 'both' }}
            submitter={{
              searchConfig: { submitText: lang === 'zh' ? '添加规则' : 'Add Rule' },
              resetButtonProps: { style: { display: 'none' } },
              submitButtonProps: { loading, disabled: !activeSg, icon: <PlusOutlined /> },
            }}
            onFinish={async (vals: any) => {
              if (!instance || !activeSg) return;
              setLoading(true);
              try {
                await api.manageEc2Firewall({
                  region,
                  instance_id: instance.instance_id,
                  op: 'add_rule',
                  group_id: activeSg.group_id,
                  protocol: vals.protocol,
                  from_port: vals.protocol === 'all' ? undefined : Number(vals.from_port),
                  to_port:
                    vals.protocol === 'all'
                      ? undefined
                      : Number(vals.to_port || vals.from_port),
                  cidr: vals.cidr || 'both',
                  description: vals.description || '',
                });
                message.success(lang === 'zh' ? '入站规则已添加' : 'Rule added');
                await onReload(instance.instance_id);
              } catch (e: any) {
                message.error(e.message);
              } finally {
                setLoading(false);
              }
            }}
          >
            <ProFormSelect
              name="protocol"
              label={lang === 'zh' ? '协议' : 'Proto'}
              width="xs"
              options={[
                { label: 'TCP', value: 'tcp' },
                { label: 'UDP', value: 'udp' },
                { label: 'ALL', value: 'all' },
                { label: 'ICMP', value: 'icmp' },
              ]}
            />
            <ProFormDigit name="from_port" label={lang === 'zh' ? '起始端口' : 'From'} width="xs" min={0} max={65535} />
            <ProFormDigit name="to_port" label={lang === 'zh' ? '结束端口' : 'To'} width="xs" min={0} max={65535} />
            <ProFormText name="cidr" label={lang === 'zh' ? '来源' : 'CIDR'} width="sm" placeholder="both / 0.0.0.0/0 / ::/0 / IP" />
            <ProFormText name="description" label={lang === 'zh' ? '备注' : 'Note'} width="xs" />
          </ProForm>
        </ProCard>

        <ProTable
          rowKey="id"
          size="small"
          loading={loading}
          search={false}
          options={false}
          pagination={false}
          scroll={{ x: 'max-content' }}
          dataSource={activeSg?.rules || []}
          locale={{ emptyText: lang === 'zh' ? '该安全组暂无入站规则' : 'No inbound rules' }}
          columns={[
            {
              title: lang === 'zh' ? '协议' : 'Protocol',
              dataIndex: 'protocol',
              width: 90,
              render: (_, r: any) => (
                <Tag color={r.protocol === 'all' ? 'volcano' : 'blue'}>
                  {String(r.protocol).toUpperCase()}
                </Tag>
              ),
            },
            {
              title: lang === 'zh' ? '端口范围' : 'Port Range',
              width: 130,
              render: (_, r: any) => {
                if (r.raw_protocol === '-1') return <Tag color="volcano">ALL (0-65535)</Tag>;
                if (r.from_port === r.to_port) return <Tag>{r.from_port}</Tag>;
                return <Tag>{`${r.from_port} - ${r.to_port}`}</Tag>;
              },
            },
            {
              title: lang === 'zh' ? '来源 CIDR' : 'Source CIDR',
              dataIndex: 'cidr',
              render: (_, r: any) => (
                <Space>
                  <Typography.Text code>{r.cidr}</Typography.Text>
                  {r.is_ipv6 && <Tag color="purple">IPv6</Tag>}
                </Space>
              ),
            },
            { title: lang === 'zh' ? '备注' : 'Description', dataIndex: 'description', render: (_, r: any) => r.description || '-' },
            {
              title: lang === 'zh' ? '操作' : 'Action',
              valueType: 'option',
              width: 80,
              render: (_, r: any) => [
                <Popconfirm
                  key="del"
                  title={lang === 'zh' ? '确认删除该入站规则？' : 'Revoke this rule?'}
                  onConfirm={async () => {
                    if (!instance || !activeSg) return;
                    setLoading(true);
                    try {
                      await api.manageEc2Firewall({
                        region,
                        instance_id: instance.instance_id,
                        op: 'revoke_rule',
                        group_id: activeSg.group_id,
                        protocol: r.raw_protocol,
                        from_port: r.from_port,
                        to_port: r.to_port,
                        cidr: r.cidr,
                        is_ipv6: r.is_ipv6,
                      });
                      message.success(lang === 'zh' ? '规则已删除' : 'Rule revoked');
                      await onReload(instance.instance_id);
                    } catch (e: any) {
                      message.error(e.message);
                    } finally {
                      setLoading(false);
                    }
                  }}
                >
                  <Button size="small" danger icon={<DeleteOutlined />} />
                </Popconfirm>,
              ],
            },
          ]}
        />
      </Space>
    </Drawer>
  );
};
