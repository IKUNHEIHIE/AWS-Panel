import { useEffect, useSyncExternalStore } from 'react';
import { Alert, Typography } from 'antd';
import type { InventoryList } from './inventoryCache';

export function useInventory<T>(list: InventoryList<T>) {
  const result = useSyncExternalStore(list.subscribe, list.get);
  useEffect(() => {
    if (result.stale && !result.loading) void list.load();
  }, [list, result]);
  return { ...result, busy: result.stale || result.loading };
}

export function LastQuery({ time, zh }: { time?: number; zh: boolean }) {
  if (!time) return null;
  return (
    <Typography.Text
      type="secondary"
      style={{ fontSize: 12 }}
      title={
        zh
          ? '在 Azure 门户或其他标签页修改后，请手动查询。'
          : 'Refresh manually after changes in the portal or another tab.'
      }
    >
      {zh ? '上次查询 ' : 'Last checked '}
      {new Date(time).toLocaleString(zh ? 'zh-CN' : 'en-US', {
        month: 'numeric',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })}
    </Typography.Text>
  );
}

export function QueryError({
  error,
  hasData,
  zh,
}: {
  error: string;
  hasData: boolean;
  zh: boolean;
}) {
  return (
    <Alert
      type="error"
      showIcon
      message={error}
      description={
        hasData
          ? zh
            ? '当前显示上次成功查询的结果，请稍后手动重试。'
            : 'Showing the last successful result. Retry manually later.'
          : zh
            ? '查询失败，请稍后手动重试。'
            : 'Query failed. Retry manually later.'
      }
    />
  );
}
