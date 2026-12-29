import React, { useCallback, useEffect, useState } from 'react';
import {
  CalendarOutlined,
  CheckCircleOutlined,
  ClockCircleOutlined,
  DollarOutlined,
  GiftOutlined,
  ReloadOutlined,
  SearchOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { ProCard, StatisticCard } from '@ant-design/pro-components';
import { ReportTable, type ReportColumn } from './ReportTable';
import './instances/instances.css';
import { Alert, App, Badge, Button, DatePicker, Empty, Grid, Progress, Segmented, Space, Switch, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { billingPeriod, billingPreset, inclusiveEnd, type BillingRange } from './costDates';
import { AccountSelect } from '../AccountSelect';
import { useAwsApi } from '../AwsScope';
import type { AccountSummary, CostRow, CostServiceRow, CreditItem, CreditsResponse, FreeTierActivity } from '../types';

interface Props {
  lang: 'zh' | 'en';
  accountKey: string;
  accounts: AccountSummary[];
  activeAccount: AccountSummary | null;
  onSelectAccount: (id: string) => AccountSummary | null;
  onManageAccounts: () => void;
}

type BillingSummary = {
  total: string; unit: string; start: string; end: string;
  granularity?: 'MONTHLY' | 'DAILY'; grouped?: boolean; updatedAt?: string;
};

interface CeSessionCache {
  creditsData?: CreditsResponse | null;
  creditsUpdatedAt?: string | null;
  rows?: CostRow[];
  services?: CostServiceRow[];
  groupByService?: boolean;
  summary?: BillingSummary | null;
}

function readCache(key: string): CeSessionCache {
  try {
    const raw = sessionStorage.getItem(`awspanel_ce_${key}`);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function writeCache(key: string, patch: Partial<CeSessionCache>) {
  try {
    const next = { ...readCache(key), ...patch };
    sessionStorage.setItem(`awspanel_ce_${key}`, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

export const CostExplorerPage: React.FC<Props> = ({
  lang,
  accountKey,
  accounts,
  activeAccount,
  onSelectAccount,
  onManageAccounts,
}) => {
  const zh = lang === 'zh';
  const api = useAwsApi();
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  // Free Credits state (manual trigger on user click, persisted per account in sessionStorage)
  const [creditsFailed, setCreditsFailed] = useState(false);
  const [creditsLoading, setCreditsLoading] = useState(false);
  const [creditsData, setCreditsData] = useState<CreditsResponse | null>(
    () => readCache(accountKey).creditsData ?? null
  );
  const [creditsUpdatedAt, setCreditsUpdatedAt] = useState<string | null>(
    () => readCache(accountKey).creditsUpdatedAt ?? null
  );

  // Cost Explorer billing state (manual click, $0.01/request, persisted per account in sessionStorage)
  const [range, setRange] = useState<BillingRange>(() => billingPreset('current'));
  const [granularity, setGranularity] = useState<'MONTHLY' | 'DAILY'>('MONTHLY');
  const [queryFailed, setQueryFailed] = useState(false);
  const [groupByService, setGroupByService] = useState<boolean>(
    () => readCache(accountKey).groupByService ?? true
  );
  const [loading, setLoading] = useState(false);
  const [rows, setRows] = useState<CostRow[]>(() => readCache(accountKey).rows ?? []);
  const [services, setServices] = useState<CostServiceRow[]>(
    () => readCache(accountKey).services ?? []
  );
  const [summary, setSummary] = useState<BillingSummary | null>(
    () => readCache(accountKey).summary ?? null
  );

  useEffect(() => {
    const cached = readCache(accountKey);
    setCreditsData(cached.creditsData ?? null);
    setCreditsUpdatedAt(cached.creditsUpdatedAt ?? null);
    setRows(cached.rows ?? []);
    setServices(cached.services ?? []);
    setGroupByService(cached.groupByService ?? true);
    setSummary(cached.summary ?? null);
    setQueryFailed(false);
    setGranularity(cached.summary?.granularity ?? 'MONTHLY');
    setRange(cached.summary
      ? [dayjs(cached.summary.start), dayjs(inclusiveEnd(cached.summary.end))]
      : billingPreset('current'));
  }, [accountKey]);

  const loadCredits = useCallback(async () => {
    if (creditsLoading) return;
    setCreditsLoading(true);
    try {
      const res = await api.getCredits(lang);
      if (res.credits_error) throw new Error(res.credits_error);
      setCreditsFailed(false);
      const updatedAt = dayjs().format('YYYY-MM-DD HH:mm:ss');
      setCreditsData(res);
      setCreditsUpdatedAt(updatedAt);
      writeCache(accountKey, { creditsData: res, creditsUpdatedAt: updatedAt });
      message.success(lang === 'zh' ? '赠金余量已刷新' : 'Credits refreshed');
    } catch (e: any) {
      setCreditsFailed(true);
      message.error(e.message);
    } finally {
      setCreditsLoading(false);
    }
  }, [api, lang, accountKey, creditsLoading, message]);

  const period = billingPeriod(range);
  const changed = summary && (summary.start !== period.start || summary.end !== period.end ||
    summary.granularity !== granularity || summary.grouped !== groupByService);

  const handleQuery = async () => {
    if (loading) return;
    if (period.start >= period.end) {
      message.error(lang === 'zh' ? '请选择有效日期范围' : 'Select a valid range');
      return;
    }
    setLoading(true);
    try {
      const res = await api.queryCost({
        ...period,
        granularity,
        group_by_service: groupByService,
      });
      const nextSummary = {
        total: res.total, unit: res.unit, start: res.start, end: res.end,
        granularity, grouped: groupByService, updatedAt: dayjs().format('YYYY-MM-DD HH:mm:ss'),
      };
      setQueryFailed(false);
      setRows(res.rows);
      setServices(res.services || []);
      setSummary(nextSummary);
      writeCache(accountKey, {
        rows: res.rows,
        services: res.services || [],
        summary: nextSummary,
      });
      message.success(lang === 'zh' ? '账单查询完成' : 'Billing data loaded');
    } catch (e: any) {
      setQueryFailed(true);
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  const creditSummary = creditsData?.credits_error ? null : creditsData?.summary;
  const remainingPct =
    creditSummary && creditSummary.total_initial > 0
      ? Math.round((creditSummary.total_estimated_remaining / creditSummary.total_initial) * 100)
      : 0;

  const daysTagColor = (days: number | null) => {
    if (days === null) return 'default';
    if (days <= 15) return 'red';
    if (days <= 60) return 'orange';
    return 'green';
  };

  const creditColumns: ReportColumn<CreditItem>[] = [
    {
      title: lang === 'zh' ? '赠金项目' : 'Credit Description',
      dataIndex: 'description',
      render: (_, r) => (
        <Space direction="vertical" size={0}>
          <Typography.Text strong>{r.description || r.credit_id}</Typography.Text>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            ID: {r.credit_id} · {r.credit_type}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'status',
      width: 100,
      render: (_, r) => (
        <Badge
          status={r.status === 'ENABLED' || r.status === 'ACTIVE' ? 'success' : 'default'}
          text={r.status}
        />
      ),
    },
    {
      title: lang === 'zh' ? '初始额度' : 'Initial',
      dataIndex: 'initial_amount',
      render: (_, r) => `${r.initial_amount.toFixed(2)} ${r.currency}`,
    },
    {
      title: lang === 'zh' ? '预计余量' : 'Est. Remaining',
      dataIndex: 'estimated_amount',
      render: (_, r) => (
        <Tag color={r.estimated_amount > 0 ? 'green' : 'default'}>
          ${r.estimated_amount.toFixed(2)} {r.currency}
        </Tag>
      ),
    },
    {
      title: lang === 'zh' ? '已使用' : 'Used',
      dataIndex: 'used_amount',
      render: (_, r) => `$${r.used_amount.toFixed(2)}`,
    },
    {
      title: lang === 'zh' ? '生效日期' : 'Start Date',
      dataIndex: 'start_date',
    },
    {
      title: lang === 'zh' ? '预计到期时间' : 'Expiration Date',
      dataIndex: 'end_date',
      render: (_, r) => (
        <Space wrap>
          <Typography.Text strong>{r.end_date || '-'}</Typography.Text>
          {r.days_remaining !== null && (
            <Tag color={daysTagColor(r.days_remaining)}>
              {r.days_remaining >= 0
                ? lang === 'zh'
                  ? `剩 ${r.days_remaining} 天`
                  : `${r.days_remaining}d left`
                : lang === 'zh'
                  ? '已过期'
                  : 'Expired'}
            </Tag>
          )}
        </Space>
      ),
    },
  ];

  const activityColumns: ReportColumn<FreeTierActivity>[] = [
    { title: lang === 'zh' ? '新用户赠金任务' : 'Free Tier Credit Activity', dataIndex: 'title' },
    {
      title: lang === 'zh' ? '奖励额度' : 'Reward',
      render: (_, r) =>
        r.reward?.credit ? (
          <Tag color="gold">
            +${r.reward.credit.amount.toFixed(2)} {r.reward.credit.unit}
          </Tag>
        ) : (
          '-'
        ),
    },
    {
      title: lang === 'zh' ? '状态' : 'Status',
      dataIndex: 'status',
      render: (_, r) => (
        <Tag
          icon={r.status === 'COMPLETED' ? <CheckCircleOutlined /> : <ClockCircleOutlined />}
          color={r.status === 'COMPLETED' ? 'success' : 'processing'}
        >
          {r.status}
        </Tag>
      ),
    },
  ];

  const costColumns: ReportColumn<CostRow>[] = [
    { title: lang === 'zh' ? '开始' : 'Start', dataIndex: 'start' },
    { title: lang === 'zh' ? '结束' : 'End', dataIndex: 'end', render: (_, row) => inclusiveEnd(row.end) },
    {
      title: lang === 'zh' ? '费用' : 'Cost',
      dataIndex: 'amount',
      render: (_, r) => <Tag color={r.amount_num > 0 ? 'gold' : 'green'}>{r.amount}</Tag>,
    },
    { title: lang === 'zh' ? '单位' : 'Unit', dataIndex: 'unit' },
  ];

  if (!activeAccount) return (
    <ProCard bordered>
      <Empty description={zh ? '尚未配置 AWS 账户' : 'No AWS accounts configured'}>
        <Button type="primary" onClick={onManageAccounts}>{zh ? '添加 AWS 账户' : 'Add AWS account'}</Button>
      </Empty>
    </ProCard>
  );
  const presets = [
    { label: zh ? '本月' : 'This month', value: billingPreset('current') },
    { label: zh ? '上月' : 'Last month', value: billingPreset('previous') },
    { label: zh ? '近 7 天' : 'Last 7 days', value: billingPreset(7) },
    { label: zh ? '近 30 天' : 'Last 30 days', value: billingPreset(30) },
  ];
  return (
    <Space direction="vertical" size={16} className="management">
      <ProCard bordered size="small">
        <div className="instance-scope">
          <div className="instance-field">
            <Typography.Text strong>
              <UserOutlined style={{ color: '#52c41a' }} /> {zh ? '当前账户' : 'Account'}
            </Typography.Text>
            <AccountSelect
              accounts={accounts}
              value={activeAccount.id}
              onChange={(id) => onSelectAccount(id)}
              lang={lang}
              onManageAccounts={onManageAccounts}
              style={{ width: 260 }}
            />
          </div>
          <div className="instance-scope-meta">
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {activeAccount.account_id ? 'ID ' + activeAccount.account_id : activeAccount.access_key_preview}
              {activeAccount.note && ' · ' + activeAccount.note}
            </Typography.Text>
            <Button type="link" onClick={onManageAccounts}>{zh ? '管理账户' : 'Manage accounts'}</Button>
          </div>
        </div>
      </ProCard>

      {/* Card 1: Free Credits & Expiration (Free AWS Billing API) */}
      <ProCard
        title={lang === 'zh' ? '新用户免费赠金与抵扣金余量' : 'AWS Free Credits & Expiration'}
        tooltip={
          lang === 'zh'
            ? '通过 AWS Billing GetCredits & Free Tier 接口实时获取（免费接口，不产生 API 费用）'
            : 'Fetched live via AWS Billing GetCredits & Free Tier APIs (free of charge)'
        }
        direction="column"
        ghost={false}
        bordered
        headerBordered
        extra={
          <Space wrap>
            {creditsUpdatedAt && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {lang === 'zh' ? `上次查询 ${creditsUpdatedAt}` : `Updated ${creditsUpdatedAt}`}
              </Typography.Text>
            )}
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              loading={creditsLoading}
              onClick={loadCredits}
            >
              {lang === 'zh' ? '刷新赠金' : 'Refresh Credits'}
            </Button>
          </Space>
        }
      >
        <Space direction="vertical" size={16} style={{ width: '100%' }}>
          {creditsFailed && (
            <Alert type="warning" showIcon message={creditSummary
              ? (zh ? '赠金查询失败，下方保留上次成功的结果。' : 'Credits refresh failed. Showing previous results.')
              : (zh ? '未能读取赠金，请重试。' : 'Could not load credits. Please retry.')} />
          )}
          {creditsData?.credits_error && (
            <Alert
              type="warning"
              showIcon
              message={creditsData.credits_error}
            />
          )}

          {creditSummary && (
            <StatisticCard.Group bordered wrap direction={isMobile ? 'column' : 'row'}>
              <StatisticCard
                colSpan={{ xs: 24, md: 8 }}
                statistic={{
                  title: lang === 'zh' ? '预计剩余赠金' : 'Est. Remaining Credits',
                  value: `$${creditSummary.total_estimated_remaining.toFixed(2)}`,
                  suffix: creditSummary.currency,
                  icon: <GiftOutlined style={{ fontSize: 28, color: '#52c41a' }} />,
                  description:
                    creditSummary.total_initial > 0 ? (
                      <Progress
                        percent={remainingPct}
                        size="small"
                        strokeColor="#52c41a"
                        style={{ marginTop: 4 }}
                      />
                    ) : undefined,
                }}
              />
              <StatisticCard
                colSpan={{ xs: 24, md: 8 }}
                statistic={{
                  title: lang === 'zh' ? '初始总额 / 已消耗' : 'Initial / Used',
                  value: `$${creditSummary.total_initial.toFixed(2)}`,
                  description: (
                    <Typography.Text type="secondary">
                      {lang === 'zh'
                        ? `已消耗 $${creditSummary.total_used.toFixed(2)} · 生效项 ${creditSummary.active_count} 笔`
                        : `Used $${creditSummary.total_used.toFixed(2)} · ${creditSummary.active_count} active`}
                    </Typography.Text>
                  ),
                }}
              />
              <StatisticCard
                colSpan={{ xs: 24, md: 8 }}
                statistic={{
                  title: lang === 'zh' ? '最早预计到期时间' : 'Est. Expiration Date',
                  value: creditSummary.earliest_expiration || '-',
                  icon: <CalendarOutlined style={{ fontSize: 26, color: '#1677ff' }} />,
                  description:
                    creditSummary.earliest_days_remaining !== null ? (
                      <Tag color={daysTagColor(creditSummary.earliest_days_remaining)}>
                        {creditSummary.earliest_days_remaining >= 0
                          ? lang === 'zh'
                            ? `距离到期约 ${creditSummary.earliest_days_remaining} 天`
                            : `~${creditSummary.earliest_days_remaining} days remaining`
                          : lang === 'zh'
                            ? '已到期'
                            : 'Expired'}
                      </Tag>
                    ) : undefined,
                }}
              />
            </StatisticCard.Group>
          )}

          <ReportTable<CreditItem> compactAt={940}
            rowKey="credit_id"
            columns={creditColumns}
            dataSource={creditsData?.credits || []}
            loading={creditsLoading}
            pagination={false}
            locale={{
              emptyText: creditsLoading ? (zh ? '正在查询赠金…' : 'Loading credits…')
                : creditsFailed || creditsData?.credits_error ? '—'
                : creditsData
                ? lang === 'zh'
                  ? '当前账号暂无生效的赠金抵扣记录'
                  : 'No active promotional credits found'
                : lang === 'zh'
                  ? '点击「刷新赠金」查看余量和预计到期时间'
                  : 'Click "Refresh Credits" to query remaining credits and expiration date',
            }}
          />

          {creditsData?.activities && creditsData.activities.length > 0 && (
            <ProCard
              title={lang === 'zh' ? '新用户赠金任务进度 (AWS Free Tier Credits)' : 'Free Tier Credit Activities'}
              bordered
              collapsible
              defaultCollapsed={false}
            >
              <ReportTable<FreeTierActivity> compactAt={570}
                rowKey="activityId"
                size="small"
                columns={activityColumns}
                dataSource={creditsData.activities}
                pagination={false}
              />
            </ProCard>
          )}
        </Space>
      </ProCard>

      {/* Card 2: Cost Explorer Billing ($0.01/request, manual trigger) */}
      <ProCard direction="column" title={lang === 'zh' ? '查看账单 (Cost Explorer)' : 'View Billing (Cost Explorer)'} bordered headerBordered>
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message={
            lang === 'zh'
              ? '提示：AWS Cost Explorer 账单明细 API 每次调用会产生 $0.01 费用，仅在你手动点击「检查」时发起查询。上方免费赠金查询完全免费。'
              : 'Note: AWS Cost Explorer billing queries cost $0.01 per request and only run when you click Check. The Free Credits panel above is completely free.'
          }
        />

        <div className="manage-group" style={{ marginBottom: 16 }}>
          {isMobile ? (
            <>
              <div className="cost-dates">
                {range.map((d, index) => (
                  <DatePicker
                    key={index}
                    aria-label={index === 0 ? (zh ? '开始日期' : 'Start date') : (zh ? '结束日期' : 'End date')}
                    allowClear={false}
                    inputReadOnly
                    value={d}
                    onChange={(v) => v && setRange(index ? [range[0], v] : [v, range[1]])}
                  />
                ))}
              </div>
              <div className="cost-presets">
                {presets.map(({ label, value }) => (
                  <Button size="small" key={label} onClick={() => setRange(value)}>{label}</Button>
                ))}
              </div>
            </>
          ) : (
            <DatePicker.RangePicker
              value={range}
              allowClear={false}
              onChange={(vals) => {
                if (vals && vals[0] && vals[1]) setRange([vals[0], vals[1]]);
              }}
              presets={presets}
            />
          )}
          <Segmented
            value={granularity}
            onChange={(v) => setGranularity(v as 'MONTHLY' | 'DAILY')}
            options={[
              { label: lang === 'zh' ? '按月' : 'Monthly', value: 'MONTHLY' },
              { label: lang === 'zh' ? '按天' : 'Daily', value: 'DAILY' },
            ]}
          />
          <Space size={6}>
            <Switch
              checked={groupByService}
              onChange={(v) => {
                setGroupByService(v);
                writeCache(accountKey, { groupByService: v });
              }}
              size="small"
            />
            <Typography.Text type="secondary">
              {lang === 'zh' ? '按服务拆账' : 'Group by Service'}
            </Typography.Text>
          </Space>
          <Button type="primary" icon={<SearchOutlined />} loading={loading} onClick={handleQuery}>
            {lang === 'zh' ? '检查' : 'Check'}
          </Button>
        </div>

        {queryFailed && !summary && <Alert type="error" showIcon
          message={zh ? '未能获取账单，请核对条件后重试。' : 'Billing request failed. Check your filters before retrying.'} />}
        {summary && (
          <div style={{ marginBottom: 12 }}>
            {(changed || queryFailed) && (
              <Alert type="warning" showIcon message={queryFailed
                ? (lang === 'zh' ? '查询失败，下方保留上次成功的结果。' : 'Query failed. Showing the last successful result.')
                : (lang === 'zh' ? '当前条件与下方账单不同，点击「检查」后更新。' : 'Filters differ from these results. Click Check to update.')} />
            )}
            <Typography.Text type="secondary">
              {lang === 'zh' ? '上次查询 ' : 'Last checked '}{summary.updatedAt ?? '—'}
              {summary.granularity && ' · ' + (summary.granularity === 'DAILY'
                ? (lang === 'zh' ? '按天' : 'Daily') : (lang === 'zh' ? '按月' : 'Monthly'))}
              {summary.grouped && (lang === 'zh' ? ' · 按服务拆账' : ' · Grouped by service')}
            </Typography.Text>
          </div>
        )}
        {summary && (
          <StatisticCard.Group
            bordered
            direction={isMobile ? 'column' : 'row'}
            style={{ marginBottom: 16 }}
          >
            <StatisticCard
              statistic={{
                title: lang === 'zh' ? '区间总费用 (UnblendedCost)' : 'Total Cost (Unblended)',
                value: `${summary.total} ${summary.unit}`,
                icon: <DollarOutlined style={{ fontSize: 28, color: '#52c41a' }} />,
              }}
            />
            <StatisticCard
              statistic={{
                title: lang === 'zh' ? '统计周期' : 'Period',
                value: `${summary.start} ~ ${inclusiveEnd(summary.end)}`,
              }}
            />
          </StatisticCard.Group>
        )}

        <ReportTable<CostRow> compactAt={470}
          rowKey={(r) => `${r.start}-${r.end}`}
          columns={costColumns}
          dataSource={rows}
          loading={loading}
          pagination={false}
          locale={{
            emptyText: loading ? (zh ? '正在查询账单…' : 'Loading billing data…')
              : queryFailed && !summary ? '—'
              : summary ? (zh ? '该时段没有账单记录' : 'No billing records for this period')
              : lang === 'zh' ? '请选择时间范围并点击检查查看账单' : 'Select a date range and click Check',
          }}
        />

        {services.length > 0 && (
          <ProCard
            title={lang === 'zh' ? '按 AWS 服务费用拆解 (GroupBy: SERVICE)' : 'Cost Breakdown by AWS Service'}
            bordered
            style={{ marginTop: 16 }}
          >
            <ReportTable<CostServiceRow> compactAt={600}
              rowKey="service"
              size="small"
              dataSource={services}
              pagination={false}
              columns={[
                { title: lang === 'zh' ? 'AWS 服务' : 'Service', dataIndex: 'service' },
                {
                  title: lang === 'zh' ? '费用' : 'Cost',
                  dataIndex: 'amount',
                  width: 140,
                  render: (_, r) => (
                    <Tag color={r.amount_num > 0 ? 'gold' : 'green'}>
                      {r.amount} {r.unit}
                    </Tag>
                  ),
                },
                {
                  title: lang === 'zh' ? '占比' : 'Share',
                  dataIndex: 'pct',
                  width: 180,
                  render: (_, r) => (
                    <Progress
                      percent={Math.max(0, Math.min(100, r.pct))}
                      size="small"
                      format={() => `${r.pct.toFixed(1)}%`}
                    />
                  ),
                },
              ]}
            />
          </ProCard>
        )}
      </ProCard>
    </Space>
  );
};
