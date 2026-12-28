import { Alert, Button, Space, Typography } from 'antd';
import { quotaCache, type Scope, type Size } from '../../azure';
import { useInventory } from '../instances/useInventory';
import { quotaSummary } from './quotaSummary';

export default function QuotaInline({
  scope,
  region,
  sku,
  spot,
  zh,
}: {
  scope: Scope;
  region: string;
  sku?: Size;
  spot: boolean;
  zh: boolean;
}) {
  const list = quotaCache.forScope(scope).region(region);
  const data = useInventory(list);
  const summary = data.data && sku ? quotaSummary(data.data, sku, spot) : undefined;
  const description = summary?.matched
    .map(
      (q) => q.label + ': ' + (q.remaining === null ? '—' : q.remaining) + ' / ' + (q.limit ?? '—')
    )
    .join(' · ');
  const text = data.error
    ? zh
      ? '配额查询失败，请检查权限或手动重试。'
      : 'Quota query failed. Check permissions or retry.'
    : data.loading
      ? zh
        ? '正在查询区域配额…'
        : 'Checking regional quotas…'
      : summary?.insufficient
        ? zh
          ? '可用 vCPU 配额可能不足，请刷新并核对区域和机型系列。'
          : 'Available vCPU quota may be insufficient. Refresh and check region and family.'
        : summary?.missing
          ? zh
            ? '部分配额无法确认，请在 Azure 门户核对。'
            : 'Some quotas could not be verified. Check Azure portal.'
          : zh
            ? '配额仅供参考，实际创建仍取决于 Azure 库存和策略。'
            : 'Quota is informational; deployment still depends on Azure capacity and policies.';
  return (
    <Alert
      showIcon
      type={data.error || summary?.insufficient || summary?.missing ? 'warning' : 'info'}
      message={text}
      description={
        <Space wrap>
          {description && <Typography.Text>{description}</Typography.Text>}
          {data.updatedAt && (
            <Typography.Text type="secondary">
              {zh ? '查询于 ' : 'Checked '}
              {new Date(data.updatedAt).toLocaleString()}
            </Typography.Text>
          )}
          <Button
            type="link"
            size="small"
            loading={data.loading}
            onClick={() => void list.refresh()}
          >
            {zh ? '刷新配额' : 'Refresh quota'}
          </Button>
        </Space>
      }
    />
  );
}
