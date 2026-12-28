import { useEffect, useSyncExternalStore } from 'react';
import { Alert } from 'antd';
import type { InventoryList } from './inventory';

export function useInventory<T>(list: InventoryList<T>, enabled = true) {
  const result = useSyncExternalStore(list.subscribe, list.get);
  useEffect(() => {
    if (enabled && result.stale && !result.loading) void list.load();
  }, [list, result, enabled]);
  return { ...result, busy: result.stale || result.loading };
}

export { LastQuery } from './InstanceUI';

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
