import { useEffect, useState } from 'react';
import {
  Alert,
  Button,
  Descriptions,
  Drawer,
  Input,
  Segmented,
  Select,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import { inventory, quotaCache, type Quota, type Scope } from '../../azure';
import { useInventory, LastQuery, QueryError } from '../instances/useInventory';
import { regionName } from './regions';
import SubscriptionTag from './SubscriptionTag';
import { matchesQuota, quotaLabel, relevantQuotas, type QuotaReason } from './quotaView';

type Props = { zh: boolean; scope: Scope; filter?: string; defaultRegion: string; onClose: () => void };
type Row = Quota['usage'][number];
type DisplayRow = { row: Row; reasons: QuotaReason[] };

export default function QuotaDrawer({ zh, scope, filter, defaultRegion, onClose }: Props) {
  const [selectedRegion, setRegion] = useState<string>();
  const [view, setView] = useState<'common' | 'all'>('common');
  const [search, setSearch] = useState('');
  const [selectedSize, setSelectedSize] = useState<string>();
  const cached = quotaCache.forScope(scope);
  const subscription = useInventory(cached.subscription);
  const lists = inventory.forScope(scope);
  const locations = subscription.data?.regions;
  const region = locations?.some((item) => item.value === selectedRegion) ? selectedRegion : undefined;
  useEffect(() => {
    if (!locations || region) return;
    let active = true;
    // Reuse an in-flight VM request without starting one from the IP page.
    void Promise.resolve(lists.vm.pending()).then(() => {
      if (active) setRegion(lists.preferredRegion(locations, filter, defaultRegion));
    });
    return () => {
      active = false;
    };
  }, [locations, region, lists, filter, defaultRegion]);
  const quotaList = cached.region(region ?? '');
  const quota = useInventory(quotaList, !!region);
  const sizeList = cached.sizes(region ?? '');
  const sizes = useInventory(sizeList, !!region);
  const availableSizes = sizes.data ?? [];
  const common = relevantQuotas(quota.data?.usage ?? [], availableSizes, selectedSize);
  const reasons = new Map(common.map((item) => [item.row.name.toLowerCase(), item.reasons]));
  const rows: DisplayRow[] =
    view === 'common'
      ? common.map(({ row, reasons }) => ({ row, reasons }))
      : (quota.data?.usage ?? []).map((row) => ({
          row,
          reasons: reasons.get(row.name.toLowerCase()) ?? [],
        }));
  const visible = rows.filter(({ row }) => matchesQuota(row, search, zh));
  const selected = availableSizes.find((size) => size.name === selectedSize);
  const selectedMissing =
    selectedSize &&
    (!selected?.family ||
      !quota.data?.usage.some((row) => row.name.toLowerCase() === selected.family?.toLowerCase()));
  const regionalMissing =
    quota.data &&
    ['cores', 'lowprioritycores'].some(
      (name) => !quota.data?.usage.some((row) => row.name.toLowerCase() === name)
    );
  const presetMissing =
    sizes.data && quota.data && !common.some((item) => item.reasons.includes('preset'));
  const info = subscription.data?.info;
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
          <Descriptions.Item label={zh ? '订阅类型' : 'Plan'}>
            <SubscriptionTag zh={zh} mode="details" scope={scope} />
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
          <Descriptions.Item label={zh ? '支出限制' : 'Spending limit'}>
            {info?.spending_limit || '—'}
          </Descriptions.Item>
          <Descriptions.Item label={zh ? '配额标识' : 'Quota ID'} span={2}>
            {info?.quota_id || '—'}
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
            placeholder={zh ? '请选择区域' : 'Select region'}
            loading={subscription.loading}
            value={region}
            onChange={(next) => {
              lists.rememberRegion(next);
              setRegion(next);
              setSelectedSize(undefined);
            }}
            options={locations?.map((r) => ({
              value: r.value,
              label: regionName(r.value, zh, r.label),
            }))}
          />
          <Button
            loading={subscription.loading || quota.loading || sizes.loading}
            onClick={() => {
              void cached.subscription.refresh();
              if (region) {
                void quotaList.refresh();
                void sizeList.refresh();
              }
            }}
          >
            {zh ? '刷新配额' : 'Refresh quotas'}
          </Button>
          <LastQuery zh={zh} time={quota.updatedAt} />
        </Space>
        {quota.error && <QueryError error={quota.error} hasData={!!quota.updatedAt} zh={zh} />}
        {sizes.error && (
          <Alert
            type="warning"
            showIcon
            message={
              zh
                ? '机型系列查询失败，可能显示旧数据，免费候选和所选机型可能无法匹配。请刷新或查看全部配额。'
                : 'Size metadata failed; cached data may be stale. Refresh or view all quotas.'
            }
            description={sizes.error}
          />
        )}
        {regionalMissing && (
          <Alert
            type="warning"
            showIcon
            message={
              zh
                ? '区域总量或 Spot 配额未返回，无法确认其限制。'
                : 'Regional or Spot quota was not returned and cannot be verified.'
            }
          />
        )}
        {presetMissing && !sizes.error && (
          <Alert
            type="info"
            showIcon
            message={
              zh
                ? '当前区域未匹配到免费候选机型的系列配额，请核对可用规格及全部配额。'
                : 'No free-candidate family quota matched in this region. Check available sizes and all quotas.'
            }
          />
        )}
        {selectedMissing && quota.data && (
          <Alert
            type="warning"
            showIcon
            message={
              zh
                ? '未找到所选机型的系列配额，请在 Azure 门户核对。'
                : 'The selected size family quota could not be found. Check Azure portal.'
            }
          />
        )}
        <Alert
          type="info"
          showIcon
          message={
            zh
              ? '常用配额包括区域总量、Spot、已使用的系列和免费候选系列；未展示不代表没有限制。配额充足也不保证库存。'
              : 'Common quotas include regional, Spot, used and free-preset families. Hidden quotas still apply, and quota does not guarantee capacity.'
          }
        />
        <Space wrap>
          <Segmented
            value={view}
            onChange={(value) => setView(value as 'common' | 'all')}
            options={[
              { value: 'common', label: zh ? '常用配额' : 'Common' },
              { value: 'all', label: zh ? '全部配额' : 'All quotas' },
            ]}
          />
          <Select
            aria-label={zh ? '选择实例机型' : 'Select instance size'}
            placeholder={zh ? '选择机型查看系列配额' : 'Choose a size to show its family'}
            style={{ width: 260 }}
            showSearch
            allowClear
            optionFilterProp="label"
            loading={sizes.loading}
            value={selectedSize}
            onChange={setSelectedSize}
            options={availableSizes.map((size) => ({ value: size.name, label: size.name }))}
          />
          <Input.Search
            aria-label={zh ? '搜索配额' : 'Search quotas'}
            placeholder={zh ? '搜索名称或代码' : 'Search name or code'}
            allowClear
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            style={{ width: 220 }}
          />
        </Space>
        <Table<DisplayRow>
          rowKey={(item) => item.row.name}
          size="small"
          loading={quota.loading}
          locale={region ? undefined : { emptyText: zh ? '请选择区域查看配额' : 'Select a region to see quotas' }}
          dataSource={visible}
          pagination={{ pageSize: 15, hideOnSinglePage: true }}
          scroll={{ x: 600 }}
          columns={[
            {
              title: zh ? '配额' : 'Quota',
              render: (_, item) => (
                <Space direction="vertical" size={0}>
                  <Space wrap>
                    <span>{quotaLabel(item.row, zh)}</span>
                    {item.reasons.map((reason) => (
                      <Tag key={reason} color={reason === 'selected' ? 'blue' : undefined}>
                        {zh
                          ? { selected: '所选机型', preset: '免费候选', used: '已使用' }[reason]
                          : { selected: 'Selected', preset: 'Free candidate', used: 'In use' }[
                              reason
                            ]}
                      </Tag>
                    ))}
                  </Space>
                  <Typography.Text type="secondary">{item.row.name}</Typography.Text>
                </Space>
              ),
            },
            {
              title: zh ? '已使用' : 'Used',
              render: (_, item) => item.row.current ?? '—',
            },
            {
              title: zh ? '上限' : 'Limit',
              render: (_, item) => item.row.limit ?? '—',
            },
            {
              title: zh ? '剩余' : 'Remaining',
              render: (_, item) => item.row.remaining ?? '—',
            },
          ]}
        />
      </Space>
    </Drawer>
  );
}
