import { useMemo, useState } from 'react';
import { Input, Progress, Space, Tag, Tooltip, Typography, theme } from 'antd';
import { ReportTable } from '../ReportTable';
import { shortRegionName } from './regions';
import { groupCosts, money, type CostGroup, type Group, type summarize } from './costSummary';

type Language = { zh: boolean };
type Summary = ReturnType<typeof summarize>;

export function Trend({
  zh,
  month,
  summary,
  day,
  setDay,
}: Language & {
  month: string;
  summary: Summary;
  day?: number;
  setDay: (value?: number) => void;
}) {
  const { token } = theme.useToken();
  const { daily, currency } = summary;
  const values = daily.map((v) => v ?? 0);
  const min = Math.min(0, ...values);
  const max = Math.max(0, ...values);
  const span = max - min || 1;
  const zero = (-min / span) * 100;
  const amount = (n: number) => money(n, currency, 6);
  return (
    <div>
      <Space wrap>
        <Typography.Text strong>{zh ? '每日消费' : 'Daily cost'}</Typography.Text>
        <Typography.Text type="secondary">
          {zh ? '点击柱条筛选当日明细' : 'Select a bar to filter the breakdown'}
        </Typography.Text>
        {day && (
          <Tag color="blue" closable onClose={() => setDay(undefined)}>
            {month + '-' + String(day).padStart(2, '0')} · {daily[day - 1] == null ? (zh ? '无记录' : 'No records') : amount(values[day - 1])}
          </Tag>
        )}
      </Space>
      <div
        style={{
          display: 'flex',
          gap: 8,
          padding: '20px 0 32px',
          fontSize: 11,
          color: token.colorTextSecondary,
        }}
      >
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            textAlign: 'right',
            fontVariantNumeric: 'tabular-nums',
          }}
        >
          <span>{max ? money(max, currency) : '0'}</span>
          <span>{min ? money(min, currency) : max ? '0' : ''}</span>
        </div>
        <div
          style={{
            position: 'relative',
            display: 'flex',
            gap: '0.55%',
            height: 138,
            flex: 1,
            minWidth: 0,
          }}
        >
          {[0, 50, 100].map((y) => (
            <div
              key={y}
              style={{
                position: 'absolute',
                bottom: y + '%',
                width: '100%',
                borderTop: '1px dashed ' + token.colorBorderSecondary,
              }}
            />
          ))}
          <div
            style={{
              position: 'absolute',
              bottom: zero + '%',
              width: '100%',
              borderTop: '1px solid ' + token.colorBorder,
            }}
          />
          {daily.map((cost, i) => {
            const n = i + 1;
            const label =
              month +
              '-' +
              String(n).padStart(2, '0') +
              ' · ' +
              (cost === null ? (zh ? '无记录' : 'No data') : amount(cost));
            return (
              <Tooltip key={n} title={label}>
                <button
                  type="button"
                  aria-label={label}
                  aria-pressed={day === n}
                  aria-disabled={cost === null}
                  onClick={() => {
                    if (cost !== null) setDay(day === n ? undefined : n);
                  }}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    position: 'relative',
                    background: 'transparent',
                    border: 0,
                    padding: 0,
                    cursor: cost === null ? 'default' : 'pointer',
                    color: 'inherit',
                  }}
                >
                  {cost !== null && (
                    <span
                      style={{
                        position: 'absolute',
                        left: 0,
                        right: 0,
                        bottom: zero + (Math.min(cost, 0) / span) * 100 + '%',
                        height: (Math.abs(cost) / span) * 100 + '%',
                        minHeight: cost === 0 ? 2 : 3,
                        borderRadius: 3,
                        background:
                          cost < 0
                            ? token.colorWarning
                            : cost === 0
                              ? token.colorSuccess
                              : token.colorPrimary,
                        opacity: day ? (day === n ? 1 : 0.35) : 0.8,
                      }}
                    />
                  )}
                  {(n === 1 || n % 5 === 0) && (
                    <span
                      style={{
                        position: 'absolute',
                        top: '100%',
                        left: '50%',
                        transform: 'translateX(-50%)',
                        marginTop: 5,
                        fontSize: 11,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      {String(n).padStart(2, '0')}
                    </span>
                  )}
                </button>
              </Tooltip>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function Breakdown({
  zh,
  summary,
  group,
  day,
}: Language & { summary: Summary; group: Group; day?: number }) {
  const [search, setSearch] = useState('');
  const rows = useMemo(() => groupCosts(summary.rows, group, day), [summary.rows, group, day]);
  const label = (row: CostGroup) => {
    if (!row.name) return zh ? '未分类' : 'Unclassified';
    if (group === 'region') return shortRegionName(row.name, zh);
    if (group === 'resource') return row.name.split('/').filter(Boolean).at(-1) || row.name;
    return row.name;
  };
  const sum = rows.reduce((total, row) => total + Math.abs(row.cost), 0);
  const match = search.trim().toLowerCase();
  const visible = rows.filter((row) =>
    [label(row), row.name, row.parent].some((text) => text.toLowerCase().includes(match))
  );
  return (
    <>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 8,
          alignItems: 'center',
          marginBottom: 12,
        }}
      >
        <Typography.Text strong>
          {zh ? '费用明细' : 'Cost breakdown'} · {visible.length}
          {visible.length > 0 &&
            ' · ' +
              money(
                visible.reduce((total, row) => total + row.cost, 0),
                summary.currency
              )}
        </Typography.Text>
        <Input
          allowClear
          style={{ width: 230, maxWidth: '100%' }}
          value={search}
          aria-label={zh ? '搜索费用明细' : 'Search costs'}
          placeholder={zh ? '搜索费用明细' : 'Search costs'}
          onChange={(e) => setSearch(e.target.value)}
        />
      </div>
      <ReportTable<CostGroup>
        compactAt={580}
        locale={{ emptyText: match ? (zh ? '没有匹配的费用明细' : 'No matching costs') : '—' }}
        size="small"
        rowKey="key"
        dataSource={visible}
        pagination={{ pageSize: 10, showSizeChanger: false, hideOnSinglePage: true }}
        columns={[
          {
            title: {
              service: zh ? '服务' : 'Service',
              meter: zh ? '计费项' : 'Meter',
              region: zh ? '区域' : 'Region',
              resource: zh ? '资源' : 'Resource',
            }[group],
            render: (_, row) => (
              <div style={{ overflowWrap: 'anywhere' }}>
                <Typography.Text strong>{label(row)}</Typography.Text>
                {group === 'resource' && row.name.includes('/') && (
                  <Typography.Paragraph
                    copyable
                    type="secondary"
                    style={{ fontSize: 12, margin: 0, maxWidth: 520 }}
                    ellipsis={{ rows: 1, expandable: true, symbol: zh ? '展开' : 'More' }}
                  >
                    {row.name}
                  </Typography.Paragraph>
                )}
                {row.parent && (
                  <div>
                    <Typography.Text type="secondary">
                      {group === 'resource' ? shortRegionName(row.parent, zh) : row.parent}
                    </Typography.Text>
                  </div>
                )}
              </div>
            ),
          },
          {
            title: zh ? '费用占比' : 'Share',
            width: 150,
            render: (_, row) =>
              sum ? (
                <Progress
                  size="small"
                  percent={Math.round((Math.abs(row.cost) / sum) * 1000) / 10}
                  status="normal"
                  strokeColor={row.cost < 0 ? '#faad14' : undefined}
                />
              ) : (
                '—'
              ),
          },
          {
            title: (zh ? '税前费用' : 'Pre-tax') + ' (' + summary.currency + ')',
            align: 'right',
            width: 175,
            sorter: (a, b) => a.cost - b.cost,
            render: (_, row) => (
              <Typography.Text
                type={row.cost === 0 ? 'secondary' : undefined}
                style={{ fontVariantNumeric: 'tabular-nums' }}
              >
                {money(row.cost, summary.currency, 6)}
              </Typography.Text>
            ),
          },
        ]}
      />
      {rows.some((row) => row.cost < 0) && (
        <Typography.Text type="secondary">
          {zh
            ? '含负数调整，费用占比按各项绝对值计算。'
            : 'Includes adjustments. Shares use absolute amounts.'}
        </Typography.Text>
      )}
    </>
  );
}
