import React from 'react';
import { DeleteOutlined, GlobalOutlined, RadarChartOutlined, WarningOutlined } from '@ant-design/icons';
import { ProTable } from '@ant-design/pro-components';
import { Alert, App, Badge, Button, Popconfirm, Space, Tag, Typography } from 'antd';
import { useAwsApi } from '../../AwsScope';
import { formatDuration } from '../../api';
import type { OrphanedEipItem, ScannedInstanceItem } from '../../types';

export interface Ec2ScanData {
  scanned_regions: string[];
  instances: ScannedInstanceItem[];
  orphaned_eips: OrphanedEipItem[];
}

interface Props {
  lang: 'zh' | 'en';
  scanLoading: boolean;
  scanData: Ec2ScanData | null;
  setScanData: React.Dispatch<React.SetStateAction<Ec2ScanData | null>>;
  onScanAll: (scope: 'popular' | 'all') => Promise<void>;
  onJumpToRegion: (region: string) => Promise<void>;
  onTerminated: (region: string) => void;
}

export const Ec2ScanTab: React.FC<Props> = ({
  lang,
  scanLoading,
  scanData,
  setScanData,
  onScanAll,
  onJumpToRegion,
  onTerminated,
}) => {
  const api = useAwsApi();
  const { message } = App.useApp();

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Space wrap>
        <Button
          type="primary"
          icon={<RadarChartOutlined />}
          loading={scanLoading}
          onClick={() => onScanAll('popular')}
        >
          {lang === 'zh' ? '扫描常用区域 (11区)' : 'Scan Popular Regions'}
        </Button>
        <Button
          icon={<GlobalOutlined />}
          loading={scanLoading}
          onClick={() => onScanAll('all')}
        >
          {lang === 'zh' ? '扫描全部已启用区域' : 'Scan All Regions'}
        </Button>
      </Space>

      {!scanData ? (
        <Alert
          type="info"
          showIcon
          message={
            lang === 'zh'
              ? '并发扫描多个 AWS 区域，汇总所有未终止的 EC2 实例与未绑定实例的收费弹性 IP，防止遗忘闲置资源扣光赠金。'
              : 'Concurrently scans multiple AWS regions to find all active instances and unassociated paid EIPs.'
          }
        />
      ) : (
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {scanData.orphaned_eips.length > 0 && (
            <Alert
              type="warning"
              showIcon
              icon={<WarningOutlined />}
              message={
                lang === 'zh'
                  ? `发现 ${scanData.orphaned_eips.length} 个未绑定实例的弹性 IP（AWS 按小时计费），建议及时释放！`
                  : `Found ${scanData.orphaned_eips.length} unassociated Elastic IP(s)!`
              }
              description={
                <ProTable<OrphanedEipItem>
                  rowKey={(r) => `${r.region}-${r.allocation_id}`}
                  size="small"
                  search={false}
                  options={false}
                  pagination={false}
                  scroll={{ x: 'max-content' }}
                  dataSource={scanData.orphaned_eips}
                  columns={[
                    { title: lang === 'zh' ? '区域' : 'Region', dataIndex: 'region', render: (_, r) => <Tag>{r.region}</Tag> },
                    { title: 'Allocation ID', dataIndex: 'allocation_id', render: (_, r) => <Typography.Text code>{r.allocation_id}</Typography.Text> },
                    { title: 'Public IP', dataIndex: 'public_ip', render: (_, r) => <Typography.Text copyable code>{r.public_ip}</Typography.Text> },
                    {
                      title: lang === 'zh' ? '操作' : 'Action',
                      valueType: 'option',
                      render: (_, r) => [
                        <Popconfirm
                          key="rel"
                          title={lang === 'zh' ? `确认释放 ${r.public_ip} (${r.region})？` : `Release ${r.public_ip}?`}
                          onConfirm={async () => {
                            try {
                              await api.releaseEip(r.region, r.allocation_id);
                              message.success(lang === 'zh' ? 'EIP 已释放' : 'EIP released');
                              setScanData((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      orphaned_eips: prev.orphaned_eips.filter(
                                        (x) => x.allocation_id !== r.allocation_id
                                      ),
                                    }
                                  : null
                              );
                            } catch (e: any) {
                              message.error(e.message);
                            }
                          }}
                        >
                          <Button size="small" danger>
                            {lang === 'zh' ? '释放 EIP' : 'Release EIP'}
                          </Button>
                        </Popconfirm>,
                      ],
                    },
                  ]}
                />
              }
            />
          )}

          <ProTable<ScannedInstanceItem>
            rowKey={(r) => `${r.region}-${r.instance_id}`}
            size="small"
            scroll={{ x: 'max-content' }}
            search={false}
            options={false}
            pagination={{ pageSize: 15, hideOnSinglePage: true }}
            dataSource={scanData.instances}
            locale={{
              emptyText:
                lang === 'zh'
                  ? `已扫描 ${scanData.scanned_regions.length} 个区域，未发现运行中或已停止的 EC2 实例`
                  : `Scanned ${scanData.scanned_regions.length} regions, no active instances found`,
            }}
            columns={[
              { title: lang === 'zh' ? '区域' : 'Region', dataIndex: 'region', render: (_, r) => <Tag color="geekblue">{r.region}</Tag> },
              {
                title: lang === 'zh' ? '实例ID' : 'Instance',
                dataIndex: 'instance_id',
                render: (_, r) => (
                  <Space direction="vertical" size={0}>
                    <Typography.Text copyable code>{r.instance_id}</Typography.Text>
                    {r.name && <Typography.Text type="secondary">{r.name}</Typography.Text>}
                  </Space>
                ),
              },
              {
                title: lang === 'zh' ? '状态' : 'State',
                dataIndex: 'state',
                render: (_, r) => (
                  <Badge
                    status={r.state === 'running' ? 'success' : r.state === 'stopped' ? 'error' : 'processing'}
                    text={r.state}
                  />
                ),
              },
              { title: lang === 'zh' ? '机型' : 'Type', dataIndex: 'instance_type', render: (_, r) => <Tag color="blue">{r.instance_type}</Tag> },
              {
                title: 'IPv4',
                dataIndex: 'public_ip',
                render: (_, r) => (r.public_ip ? <Typography.Text copyable code>{r.public_ip}</Typography.Text> : '-'),
              },
              {
                title: lang === 'zh' ? '运行时长' : 'Duration',
                dataIndex: 'duration_seconds',
                render: (_, r) => formatDuration(r.duration_seconds, lang),
              },
              {
                title: lang === 'zh' ? '操作' : 'Action',
                valueType: 'option',
                render: (_, r) => [
                  <Button
                    key="go"
                    size="small"
                    onClick={() => onJumpToRegion(r.region)}
                  >
                    {lang === 'zh' ? '切换管理' : 'Manage'}
                  </Button>,
                  <Popconfirm
                    key="term"
                    title={lang === 'zh' ? `确认删除 ${r.region} 的 ${r.instance_id}？` : `Terminate ${r.instance_id}?`}
                    onConfirm={async () => {
                      try {
                        await api.instanceAction(r.region, [r.instance_id], 'terminate');
                        onTerminated(r.region);
                        message.success(`Terminated ${r.instance_id}`);
                        setScanData((prev) =>
                          prev
                            ? {
                                ...prev,
                                instances: prev.instances.filter((x) => x.instance_id !== r.instance_id),
                              }
                            : null
                        );
                      } catch (e: any) {
                        message.error(e.message);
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
      )}
    </Space>
  );
};
