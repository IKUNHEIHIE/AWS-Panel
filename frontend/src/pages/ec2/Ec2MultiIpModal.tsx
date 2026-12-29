import React from 'react';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { ProCard, ProTable } from '@ant-design/pro-components';
import { App, Button, Modal, Popconfirm, Space, Tag, Typography } from 'antd';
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
  interfaces: any[];
  onReloadEnis: (instanceId: string) => Promise<void>;
  onReloadInstances: (region: string) => Promise<void>;
}

export const Ec2MultiIpModal: React.FC<Props> = ({
  lang,
  isMobile,
  open,
  onClose,
  region,
  instance,
  loading,
  interfaces,
  onReloadEnis,
  onReloadInstances,
}) => {
  const api = useAwsApi();
  const { message } = App.useApp();

  return (
    <Modal
      open={open}
      onCancel={onClose}
      footer={null}
      width={isMobile ? 'calc(100vw - 16px)' : 780}
      title={lang === 'zh' ? `管理多 IP (${instance?.instance_id})` : `Manage IPs (${instance?.instance_id})`}
    >
      {interfaces.map((eni) => (
        <ProCard
          key={eni.network_interface_id}
          title={`ENI: ${eni.network_interface_id}`}
          bordered
          style={{ marginBottom: 12 }}
          extra={
            <Button
              size="small"
              type="primary"
              icon={<PlusOutlined />}
              loading={loading}
              onClick={async () => {
                if (!instance) return;
                try {
                  await api.manageIps({
                    region,
                    instance_id: instance.instance_id,
                    op: 'assign_secondary',
                    network_interface_id: eni.network_interface_id,
                  });
                  message.success(lang === 'zh' ? '已新增辅助内网 IP' : 'Secondary private IP assigned');
                  await onReloadEnis(instance.instance_id);
                } catch (e: any) {
                  message.error(e.message);
                }
              }}
            >
              {lang === 'zh' ? '新增内网 IP' : 'Add Private IP'}
            </Button>
          }
        >
          <ProTable
            rowKey="private_ip"
            size="small"
            search={false}
            options={false}
            pagination={false}
            loading={loading}
            dataSource={eni.ips || []}
            columns={[
              {
                title: lang === 'zh' ? '内网 IP' : 'Private IP',
                dataIndex: 'private_ip',
                render: (_, r: any) => (
                  <Space>
                    <Typography.Text code>{r.private_ip}</Typography.Text>
                    {r.primary && <Tag color="blue">{lang === 'zh' ? '主IP' : 'Primary'}</Tag>}
                  </Space>
                ),
              },
              {
                title: lang === 'zh' ? '公网 IP' : 'Public IP',
                dataIndex: 'public_ip',
                render: (_, r: any) =>
                  r.public_ip ? <Typography.Text copyable code>{r.public_ip}</Typography.Text> : '-',
              },
              { title: 'Allocation ID', dataIndex: 'allocation_id', render: (_, r: any) => r.allocation_id || '-' },
              {
                title: lang === 'zh' ? '操作' : 'Action',
                valueType: 'option',
                render: (_, r: any) => [
                  !r.allocation_id && (
                    <Button
                      key="bind"
                      size="small"
                      onClick={async () => {
                        if (!instance) return;
                        try {
                          await api.manageIps({
                            region,
                            instance_id: instance.instance_id,
                            op: 'bind_eip',
                            network_interface_id: eni.network_interface_id,
                            private_ip: r.private_ip,
                          });
                          message.success(lang === 'zh' ? '已分配并绑定 EIP' : 'EIP bound');
                          await onReloadEnis(instance.instance_id);
                          await onReloadInstances(region);
                        } catch (e: any) {
                          message.error(e.message);
                        }
                      }}
                    >
                      {lang === 'zh' ? '绑定新 EIP' : 'Bind EIP'}
                    </Button>
                  ),
                  r.allocation_id && (
                    <Popconfirm
                      key="rel"
                      title={lang === 'zh' ? '解绑并释放该 EIP？' : 'Release this EIP?'}
                      onConfirm={async () => {
                        if (!instance) return;
                        try {
                          await api.manageIps({
                            region,
                            instance_id: instance.instance_id,
                            op: 'release_eip',
                            allocation_id: r.allocation_id,
                            association_id: r.association_id,
                          });
                          message.success(lang === 'zh' ? 'EIP 已释放' : 'EIP released');
                          await onReloadEnis(instance.instance_id);
                          await onReloadInstances(region);
                        } catch (e: any) {
                          message.error(e.message);
                        }
                      }}
                    >
                      <Button size="small" danger>
                        {lang === 'zh' ? '释放 EIP' : 'Release EIP'}
                      </Button>
                    </Popconfirm>
                  ),
                  !r.primary && (
                    <Popconfirm
                      key="unassign"
                      title={lang === 'zh' ? '移除该辅助内网 IP？' : 'Unassign secondary IP?'}
                      onConfirm={async () => {
                        if (!instance) return;
                        try {
                          await api.manageIps({
                            region,
                            instance_id: instance.instance_id,
                            op: 'unassign_secondary',
                            network_interface_id: eni.network_interface_id,
                            private_ip: r.private_ip,
                          });
                          message.success(lang === 'zh' ? '已移除内网 IP' : 'Unassigned');
                          await onReloadEnis(instance.instance_id);
                        } catch (e: any) {
                          message.error(e.message);
                        }
                      }}
                    >
                      <Button size="small" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  ),
                ],
              },
            ]}
          />
        </ProCard>
      ))}
    </Modal>
  );
};
