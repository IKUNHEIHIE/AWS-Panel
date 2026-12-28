import { useState } from 'react';
import { Alert, Button, Descriptions, Drawer, Select, Space, Table, Tag, Typography } from 'antd';
import { quotaCache, type Quota, type Scope } from '../../azure';
import { useInventory, LastQuery, QueryError } from '../instances/useInventory';
import { regionName } from './regions';

type Props = { zh: boolean; scope: Scope; defaultRegion: string; onClose: () => void };
type Row = Quota['usage'][number];

export default function QuotaDrawer({ zh, scope, defaultRegion, onClose }: Props) {
  const [region, setRegion] = useState(defaultRegion);
  const cached = quotaCache.forScope(scope);
  const subscription = useInventory(cached.subscription);
  const quotaList = cached.region(region);
  const quota = useInventory(quotaList, !!region);
  const info = subscription.data?.info;
  const locations = subscription.data?.regions ?? [{ value: defaultRegion, label: defaultRegion }];
  const states: Record<string, string> = {
    Enabled: '已启用',
    Warned: '警告',
    PastDue: '逾期',
    Disabled: '已禁用',
    Deleted: '已删除',
  };
  return (
    <Drawer
      open
      title={zh ? '订阅与区域配额' : 'Subscription & regional quotas'}
      width="min(900px, 100vw)"
      onClose={onClose}
    >
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        {subscription.error && (
          <QueryError error={subscription.error} hasData={!!subscription.updatedAt} zh={zh} />
        )}
        {subscription.data?.info_error && (
          <Alert type="warning" showIcon message={subscription.data.info_error} />
        )}
        {subscription.data?.regions_error && (
          <Alert type="warning" showIcon message={subscription.data.regions_error} />
        )}
        <Descriptions bordered size="small" column={{ xs: 1, sm: 2 }}>
          <Descriptions.Item label={zh ? '订阅名称' : 'Subscription'}>
            {info?.name || '—'}
          </Descriptions.Item>
          <Descriptions.Item label={zh ? '订阅状态' : 'Status'}>
            {info?.state ? (
              <Tag color={info.state === 'Enabled' ? 'green' : 'orange'}>
                {zh ? states[info.state] || info.state : info.state}
              </Tag>
            ) : (
              '—'
            )}
          </Descriptions.Item>
          <Descriptions.Item label={zh ? '配额标识' : 'Quota ID'}>
            {info?.quota_id || '—'}
          </Descriptions.Item>
          <Descriptions.Item label={zh ? '支出限制' : 'Spending limit'}>
            {info?.spending_limit || '—'}
          </Descriptions.Item>
        </Descriptions>
        <Typography.Text type="secondary">
          {zh
            ? '配额标识由 Azure 返回，不等同于订阅优惠类型或赠金余额。'
            : 'The quota ID is not an offer type or credit balance.'}
        </Typography.Text>
        <Space wrap>
          <Select
            aria-label={zh ? '配额区域' : 'Quota region'}
            showSearch
            optionFilterProp="label"
            style={{ minWidth: 260 }}
            value={region}
            onChange={setRegion}
            options={locations.map((r) => ({
              value: r.value,
              label: regionName(r.value, zh, r.label),
            }))}
          />
          <Button
            loading={subscription.loading || quota.loading}
            onClick={() => {
              void cached.subscription.refresh();
              void quotaList.refresh();
            }}
          >
            {zh ? '刷新配额' : 'Refresh quotas'}
          </Button>
          <LastQuery zh={zh} time={quota.updatedAt} />
        </Space>
        {quota.error && <QueryError error={quota.error} hasData={!!quota.updatedAt} zh={zh} />}
        <Alert
          type="info"
          showIcon
          message={
            zh
              ? '展示当前区域计算资源配额，包含区域总 vCPU 和各机型系列。配额充足不代表当前区域或可用区有库存。'
              : 'Compute quotas include regional and VM-family vCPUs. Sufficient quota does not guarantee capacity.'
          }
        />
        <Table<Row>
          rowKey="name"
          size="small"
          loading={quota.loading}
          dataSource={quota.data?.usage ?? []}
          pagination={{ pageSize: 15, hideOnSinglePage: true }}
          scroll={{ x: 600 }}
          columns={[
            {
              title: zh ? '配额' : 'Quota',
              render: (_, row) => (
                <Space direction="vertical" size={0}>
                  <span>{row.label}</span>
                  <Typography.Text type="secondary">{row.name}</Typography.Text>
                </Space>
              ),
            },
            {
              title: zh ? '已使用' : 'Used',
              dataIndex: 'current',
              render: (v: number | null) => v ?? '—',
            },
            {
              title: zh ? '上限' : 'Limit',
              dataIndex: 'limit',
              render: (v: number | null) => v ?? '—',
            },
            {
              title: zh ? '剩余' : 'Remaining',
              dataIndex: 'remaining',
              render: (v: number | null) => v ?? '—',
            },
          ]}
        />
      </Space>
    </Drawer>
  );
}
