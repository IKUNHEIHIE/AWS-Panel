import { sizes, InstanceStatus } from '../instances/InstanceUI';
import React from 'react';
import { ProDescriptions } from '@ant-design/pro-components';
import { Drawer, Space, Tag, Typography } from 'antd';
import type { Ec2Instance } from '../../types';

interface Props {
  lang: 'zh' | 'en';
  isMobile: boolean;
  instance: Ec2Instance | null;
  onClose: () => void;
}

export const Ec2DetailDrawer: React.FC<Props> = ({ lang, isMobile, instance, onClose }) => (
  <Drawer
    rootClassName="instance-drawer"
    open={Boolean(instance)}
    onClose={onClose}
    width={isMobile ? '100%' : sizes.detail}
    title={
      instance
        ? (lang === 'zh' ? '实例详情 · ' : 'Instance details · ') +
          (instance.name || instance.instance_id)
        : ''
    }
  >
    {instance && (
      <ProDescriptions
        size="small"
        column={1}
        bordered
        dataSource={instance}
        columns={[
          { title: 'Instance ID', dataIndex: 'instance_id', copyable: true },
          { title: lang === 'zh' ? '名称' : 'Name', dataIndex: 'name' },
          {
            title: lang === 'zh' ? '状态' : 'State',
            render: (_, r) => <InstanceStatus state={r.state} zh={lang === 'zh'} />,
          },
          { title: lang === 'zh' ? '机型' : 'Instance Type', dataIndex: 'instance_type' },
          {
            title: lang === 'zh' ? '磁盘大小' : 'Disk Size',
            render: (_, r) => {
              const vols = r.volumes || [];
              if (vols.length === 0) {
                return r.total_disk_gb ? `${r.total_disk_gb} GB` : '-';
              }
              const total = r.total_disk_gb ?? vols.reduce((s, v) => s + v.size_gb, 0);
              return (
                <Space direction="vertical" size={4}>
                  <Typography.Text strong>
                    {lang === 'zh' ? `总计 ${total} GB` : `Total ${total} GB`}
                  </Typography.Text>
                  <Space wrap size={6}>
                    {vols.map((v) => (
                      <Tag key={v.volume_id} color="blue" style={{ margin: 0 }}>
                        {v.device_name} · {v.size_gb} GB{v.volume_type ? ` (${v.volume_type})` : ''}
                      </Tag>
                    ))}
                  </Space>
                </Space>
              );
            },
          },
          {
            title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
            dataIndex: 'public_ip',
            copyable: true,
          },
          {
            title: lang === 'zh' ? '内网 IPv4' : 'Private IPv4',
            dataIndex: 'private_ip',
            copyable: true,
          },
          { title: 'IPv6', dataIndex: 'ipv6', copyable: true },
          { title: 'EIP Allocation ID', dataIndex: 'eip_allocation_id' },
          { title: lang === 'zh' ? '可用区' : 'Availability Zone', dataIndex: 'availability_zone' },
          { title: 'VPC ID', dataIndex: 'vpc_id', copyable: true },
          { title: 'Subnet ID', dataIndex: 'subnet_id', copyable: true },
          { title: 'ENI ID', dataIndex: 'network_interface_id', copyable: true },
          { title: lang === 'zh' ? '密钥对' : 'Key Name', dataIndex: 'key_name' },
          { title: lang === 'zh' ? '平台' : 'Platform', dataIndex: 'platform' },
          { title: lang === 'zh' ? '启动时间' : 'Launch Time', dataIndex: 'launch_time' },
        ]}
      />
    )}
  </Drawer>
);
