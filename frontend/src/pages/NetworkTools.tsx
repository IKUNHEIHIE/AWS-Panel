import { useState, type ReactNode } from 'react';
import { Button, Empty, Input, Select, Typography } from 'antd';
import { SearchOutlined } from '@ant-design/icons';
import { LastQuery } from './instances/InstanceUI';
import './network.css';

export function useAddressFilters<T>(
  rows: T[],
  idle: (row: T) => boolean,
  fields: (row: T) => (string | null | undefined)[],
  zh: boolean,
) {
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState<'idle' | 'linked'>();
  const term = search.trim().toLowerCase();
  return {
    visible: rows.filter((row) =>
      (!status || idle(row) === (status === 'idle')) &&
      (!term || fields(row).some((field) => field?.toLowerCase().includes(term)))
    ),
    filtered: !!term || !!status,
    reset: () => { setSearch(''); setStatus(undefined); },
    controls: (
      <>
        <Input
          allowClear
          prefix={<SearchOutlined />}
          aria-label={zh ? '搜索地址' : 'Search addresses'}
          placeholder={zh ? '搜索 IP、名称或资源 ID' : 'IP, name or resource ID'}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Select
          allowClear
          aria-label={zh ? '绑定状态' : 'Association status'}
          value={status}
          placeholder={zh ? '全部状态' : 'All'}
          onChange={setStatus}
          options={[
            { value: 'idle', label: zh ? '闲置' : 'Idle' },
            { value: 'linked', label: zh ? '已关联' : 'Linked' },
          ]}
        />
      </>
    ),
  };
}

export function NetworkTools({
  zh, title, time, count, total, actions, children,
}: {
  zh: boolean;
  title: string;
  time?: number;
  count: number;
  total: number;
  actions: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="network-tools">
      <div className="manage-bar">
        <div className="manage-group">
          <Typography.Text strong style={{ fontSize: 16 }}>
            {title}
            {!!time && <Typography.Text type="secondary"> ({count === total ? total : count + ' / ' + total})</Typography.Text>}
          </Typography.Text>
          <LastQuery time={time} zh={zh} />
        </div>
        <div className="manage-group">{actions}</div>
      </div>
      <div className="network-filters">{children}</div>
    </div>
  );
}

export function networkEmpty(
  zh: boolean, loading: boolean, time?: number, failed?: boolean, reset?: () => void,
) {
  if (loading) return zh ? '正在查询…' : 'Loading…';
  if (failed) return zh ? '查询失败，请重新查询' : 'Query failed. Try again.';
  if (!time) return zh ? '请选择区域并查询' : 'Select a region and run a query';
  if (!reset) return zh ? '当前范围内没有资源' : 'No resources in this scope';
  return (
    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={zh ? '没有匹配的资源' : 'No matching resources'}>
      <Button onClick={reset}>{zh ? '清除筛选' : 'Clear filters'}</Button>
    </Empty>
  );
}
