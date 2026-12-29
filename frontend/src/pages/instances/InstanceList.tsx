import { useLayoutEffect, useRef, useState, type Key, type ReactNode } from 'react';
import { Table, Typography, type TableColumnsType } from 'antd';

type Cell<T> = (row: T) => ReactNode;

type Props<T> = {
  zh: boolean;
  rows: T[];
  rowKey: (row: T) => string;
  name: (row: T) => string;
  selectedKeys: Key[];
  onSelect: (keys: Key[]) => void;
  disabled: (row: T) => boolean;
  loading: boolean;
  error?: string;
  empty: ReactNode;
  identityTitle: string;
  identity: Cell<T>;
  status: Cell<T>;
  region: Cell<T>;
  spec: Cell<T>;
  addresses: Cell<T>;
  traffic?: Cell<T>;
  actions: Cell<T>;
};

// The sidebar and card padding can leave very different space at the same viewport width.
export function InstanceList<T extends object>({
  zh, rows, rowKey, name, selectedKeys, onSelect, disabled, loading, error, empty,
  identityTitle, identity, status, region, spec, addresses, traffic, actions,
}: Props<T>) {
  const host = useRef<HTMLDivElement>(null);
  const wideAt = traffic ? 1240 : 1160;
  const [layout, setLayout] = useState<'compact' | 'medium' | 'wide'>();
  useLayoutEffect(() => {
    const element = host.current!;
    const measure = () => {
      const width = element.clientWidth;
      if (width) setLayout(width < 865 ? 'compact' : width < wideAt ? 'medium' : 'wide');
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [wideAt]);

  if (!layout) return <div ref={host} className="instance-list" />;

  const compact = layout === 'compact';
  const wide = layout === 'wide';
  const trafficTitle = zh ? '流量 (30天)' : 'Traffic (30d)';
  const trafficLine = (row: T) => traffic && (
    <Typography.Text type="secondary" className="instance-traffic">
      {trafficTitle} · <span style={{ whiteSpace: 'nowrap' }}>{traffic(row)}</span>
    </Typography.Text>
  );
  const columns: TableColumnsType<T> = compact ? [{
    key: 'summary',
    title: zh ? '本页全选' : 'Select page',
    render: (_, row) => (
      <div className="instance-summary">
        <div className="instance-heading">
          {identity(row)}
          {status(row)}
        </div>
        <div className="instance-meta">
          {spec(row)}
          <Typography.Text type="secondary">{region(row)}</Typography.Text>
          {trafficLine(row)}
        </div>
        <div className="instance-network">
          <Typography.Text type="secondary">{zh ? '公网 IP' : 'Public IP'}</Typography.Text>
          {addresses(row)}
        </div>
        {actions(row)}
      </div>
    ),
  }] : [
    { key: 'identity', title: identityTitle, render: (_, row) => identity(row) },
    {
      key: 'state', title: zh ? '状态' : 'State', width: zh ? 136 : 124,
      render: (_, row) => <>{status(row)}{!wide && trafficLine(row)}</>,
    },
    ...(wide ? [{
      key: 'region', title: zh ? '区域' : 'Region', width: '13%',
      render: (_: unknown, row: T) => region(row),
    }] : []),
    {
      key: 'spec', width: wide ? '14%' : '21%',
      title: wide ? (zh ? '规格 / 系统' : 'Size / OS') : (zh ? '规格 / 系统 / 区域' : 'Size / OS / Region'),
      render: (_, row) => (
        <>
          {spec(row)}
          {!wide && <Typography.Text type="secondary">{region(row)}</Typography.Text>}
        </>
      ),
    },
    { key: 'addresses', title: zh ? '公网 IP' : 'Public IP', width: wide ? '16%' : '21%', render: (_, row) => addresses(row) },
    ...(wide && traffic ? [{
      key: 'traffic', title: trafficTitle, width: 108, render: (_: unknown, row: T) => traffic(row),
    }] : []),
    {
      key: 'actions', title: zh ? '操作' : 'Actions',
      width: wide ? (zh ? 276 : 322) : (zh ? '25%' : '23%'),
      render: (_, row) => actions(row),
    },
  ];

  return (
    <div ref={host} className={`instance-list instance-list--${layout}`}>
      <Table<T>
        size="middle"
        tableLayout="fixed"
        rowKey={rowKey}
        columns={columns}
        dataSource={rows}
        loading={loading}
        pagination={{ pageSize: 15, hideOnSinglePage: true, showSizeChanger: false, size: 'small' }}
        rowSelection={{
          columnWidth: 36,
          selectedRowKeys: selectedKeys,
          onChange: onSelect,
          getCheckboxProps: (row) => ({
            disabled: disabled(row),
            'aria-label': (zh ? '选择 ' : 'Select ') + name(row),
          }),
        }}
        locale={{
          emptyText: loading ? (zh ? '正在查询实例…' : 'Loading instances…')
            : error ? (zh ? '查询失败，请重新查询' : 'Query failed. Try again.')
            : empty,
        }}
      />
    </div>
  );
}
