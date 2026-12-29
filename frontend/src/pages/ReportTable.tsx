import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Table, Typography, type TableColumnsType, type TableProps } from 'antd';
import './management.css';

// Share one set of fields between desktop columns and mobile labels.
export type ReportColumn<T> = {
  title: string;
  key?: string;
  width?: number;
  align?: 'left' | 'right';
  dataIndex?: keyof T & string;
  render?: (value: any, row: T) => ReactNode;
  sorter?: (a: T, b: T) => number;
  actions?: boolean;
};

type Props<T extends object> = Pick<TableProps<T>,
  'rowKey' | 'dataSource' | 'loading' | 'locale' | 'pagination' | 'size' | 'rowSelection'
> & {
  columns: ReportColumn<T>[];
  compactAt: number;
};

export function ReportTable<T extends object>({ columns, compactAt, ...props }: Props<T>) {
  const host = useRef<HTMLDivElement>(null);
  const [compact, setCompact] = useState<boolean>();
  useLayoutEffect(() => {
    const element = host.current!;
    const measure = () => {
      if (element.clientWidth) setCompact(element.clientWidth < compactAt);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [compactAt]);

  // Measure before mounting the rows. Otherwise a wide table first builds
  // the entire compact view and immediately discards it.
  if (compact === undefined) return <div className="report-table" ref={host} />;

  const fields = columns.map(({ dataIndex, render, actions, ...column }, index) => ({
    ...column,
    actions,
    key: column.key ?? dataIndex ?? String(index),
    render: (_: unknown, row: T) => {
      const value = dataIndex ? row[dataIndex] : undefined;
      return render ? render(value, row) : String(value ?? '—');
    },
  }));
  const sorted = fields.find((field) => field.sorter);
  const visible: TableColumnsType<T> = compact ? [{
    key: sorted?.key ?? 'summary',
    title: sorted?.title ?? (props.rowSelection ? fields[0]?.title : undefined),
    sorter: sorted?.sorter,
    render: (_, row) => (
      <div className="report-row">
        {fields.map(({ key, title, render, actions }, i) => (
          <div key={key} className={i === 0 ? 'report-identity' : actions ? 'report-actions' : 'report-pair'}>
            {i > 0 && !actions && <Typography.Text type="secondary">{title}</Typography.Text>}
            <div>{render(undefined, row)}</div>
          </div>
        ))}
      </div>
    ),
  }] : fields;
  return (
    <div className="report-table" ref={host}>
      <Table<T>
        size="small"
        tableLayout="fixed"
        {...props}
        pagination={props.pagination && { showSizeChanger: false, ...props.pagination, simple: compact }}
        columns={visible}
        showHeader={!compact || !!sorted || !!props.rowSelection}
      />
    </div>
  );
}
