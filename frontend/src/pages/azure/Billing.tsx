import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
import { ProCard } from '@ant-design/pro-components';
import { ReloadOutlined } from '@ant-design/icons';
import {
  Alert,
  Button,
  Col,
  Empty,
  Progress,
  Row,
  Segmented,
  Select,
  Skeleton,
  Space,
  Tag,
  Tooltip,
  Typography,
  theme,
} from 'antd';
import { quotaCache, type Scope } from '../../azure';
import { readSession, writeSession } from '../../storage';
import { GrowthAlerts, FreeMeters, IdleResources } from './CostTools';
import { LastQuery } from '../instances/useInventory';
import ScopePage, { type ScopeProps } from './ScopePage';
import { Trend, Breakdown } from './CostBreakdown';
import {
  billingMonths,
  grantStatus,
  groupCosts,
  money,
  summarize,
  type CostReport,
  type Grant,
  type Group,
} from './costSummary';

type Language = { zh: boolean };
type Entry = ReturnType<ReturnType<typeof quotaCache.forScope>['costs']>;
type Summary = ReturnType<typeof summarize>;

export default function Billing(props: ScopeProps) {
  return (
    <ScopePage {...props} billing>
      {(account, sub) => (
        <BillingTabs
          key={account.id + ':' + sub.id}
          zh={props.lang === 'zh'}
          scope={{ account_id: account.id, subscription: sub.id }}
        />
      )}
    </ScopePage>
  );
}

function BillingTabs({ zh, scope }: Language & { scope: Scope }) {
  const [tab, setTab] = useState(() => readSession('azure_billing_tab', { tab: 'cost' }).tab);
  return (
    <Space direction="vertical" size="middle" className="management">
      <Segmented
        className="manage-segments"
        value={tab}
        onChange={(value) => {
          setTab(value);
          writeSession('azure_billing_tab', { tab: value });
        }}
        options={[
          { value: 'cost', label: zh ? '费用明细' : 'Costs' },
          { value: 'idle', label: zh ? '费用优化' : 'Optimize' },
          { value: 'usage', label: zh ? '免费用量' : 'Free usage' },
        ]}
      />
      {tab === 'idle' ? (
        <IdleResources zh={zh} scope={scope} />
      ) : tab === 'usage' ? (
        <FreeMeters zh={zh} scope={scope} />
      ) : (
        <Dashboard zh={zh} scope={scope} />
      )}
    </Space>
  );
}

function useReport(entry: Entry) {
  const snapshot = useSyncExternalStore(entry.subscribe, entry.get);
  useEffect(() => {
    void entry.load();
  }, [entry]);
  return snapshot;
}

function Failure({ zh, error, previous }: Language & { error: string; previous: boolean }) {
  const delay = error.match(/CostRateLimited.*?(\d+) 秒/);
  const reason = delay
    ? zh
      ? 'Azure 已限流，请在 ' + delay[1] + ' 秒后重试。'
      : 'Azure throttled the request. Retry after ' + delay[1] + ' seconds.'
    : /AuthorizationFailed|Forbidden|AccessDenied|403/i.test(error)
      ? zh
        ? '无法读取费用，请检查此订阅的成本管理读取权限。'
        : 'Check the Cost Management Reader permissions on this subscription.'
      : zh
        ? '未能读取完整账单，请稍后重试。'
        : 'Could not load the full report. Retry later.';
  return (
    <Alert
      showIcon
      type="warning"
      message={reason}
      description={
        <>
          {previous && (
            <div>
              {zh ? '下方保留上次查询成功的数据。' : 'The last successful report is shown below.'}
            </div>
          )}
          {!delay && <Typography.Text type="secondary">{error}</Typography.Text>}
        </>
      }
    />
  );
}

function Currency({
  zh,
  summary,
  onChange,
}: Language & { summary: Summary; onChange: (value: string) => void }) {
  if (summary.currencies.length < 2) return null;
  return (
    <Select
      aria-label={zh ? '账单币种' : 'Billing currency'}
      value={summary.currency}
      options={summary.currencies.map((value) => ({ value, label: value }))}
      onChange={onChange}
    />
  );
}

function Metric({
  title,
  value,
  detail,
  color,
}: {
  title: string;
  value: string;
  detail: ReactNode;
  color?: string;
}) {
  return (
    <div style={{ minWidth: 0 }}>
      <Typography.Text type="secondary">{title}</Typography.Text>
      <div
        style={{
          fontSize: 24,
          fontWeight: 600,
          marginBlock: 5,
          fontVariantNumeric: 'tabular-nums',
          overflowWrap: 'anywhere',
          color,
        }}
      >
        {value}
      </div>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {detail}
      </Typography.Text>
    </div>
  );
}

function StudentCredit({ zh, grant }: Language & { grant: Grant }) {
  const { token } = theme.useToken();
  const { remaining, days, low, expiring } = grantStatus(grant);
  const amount = (value: number | null) => money(value, grant.currency);
  const warning =
    days <= 0
      ? zh
        ? '额度限制期已结束，请刷新账单核对。'
        : 'The spending limit period ended. Refresh to verify.'
      : grant.issue === 'currency'
        ? zh
          ? '账单与赠金币种不一致，无法估算余额。'
          : 'Currencies differ. A balance cannot be estimated.'
        : grant.issue
          ? zh
            ? '缺少完整的赠金周期账单，无法估算余额。'
            : 'Full-period costs are unavailable.'
          : null;
  return (
    <>
      <Col xs={12} lg={6}>
        <Metric
          title={zh ? '初始赠金' : 'Initial credit'}
          value={amount(grant.initial)}
          detail={(zh ? '额度生效 ' : 'Starts ') + grant.start.slice(0, 10)}
        />
      </Col>
      <Col xs={12} lg={6}>
        <Metric
          title={zh ? '周期累计消费' : 'Period cost'}
          value={amount(grant.spent)}
          detail={grant.through ? (zh ? '账单截至 ' : 'Through ') + grant.through : '—'}
        />
      </Col>
      <Col xs={12} lg={6}>
        <Metric
          title={zh ? '预计赠金余额' : 'Estimated credit left'}
          value={amount(remaining)}
          color={remaining === null ? undefined : low ? token.colorError : token.colorSuccess}
          detail={
            remaining !== null ? (
              <Progress
                percent={Math.round((remaining / grant.initial) * 1000) / 10}
                size="small"
                strokeColor={low ? token.colorError : token.colorSuccess}
                style={{ maxWidth: 220 }}
              />
            ) : zh ? (
              '暂无法估算'
            ) : (
              'Unavailable'
            )
          }
        />
      </Col>
      <Col span={24}>
        <Space wrap size={[10, 6]}>
          <Tag color={expiring ? 'orange' : 'blue'}>
            {zh ? '学生额度限制期至 ' : 'Student spending limit ends '}
            {grant.end.slice(0, 10)} UTC
          </Tag>
          {low && <Tag color="red">{zh ? '预计余额 ≤ 10%' : 'Estimated balance ≤ 10%'}</Tag>}
          {expiring && (
            <Tag color="orange">
              {zh ? '额度限制期还剩 ' + days + ' 天' : days + ' days left in the spending limit period'}
            </Tag>
          )}
          <Typography.Link
            target="_blank"
            rel="noreferrer"
            href="https://www.microsoftazuresponsorships.com/balance"
          >
            {zh ? '核对官方余额 ↗' : 'Verify balance ↗'}
          </Typography.Link>
        </Space>
        {warning && <Alert style={{ marginTop: 10 }} showIcon type="warning" message={warning} />}
        <div style={{ marginTop: 8 }}>
          <Typography.Text type="secondary" style={{ fontSize: 13 }}>
            {zh
              ? '预计余额按初始赠金减去生效日起的累计税前消费计算，最低为零。账单延迟、退款和不参与抵扣的费用会影响估算，实际余额以微软为准。'
              : 'Estimated credit equals the initial grant less pre-tax cost since its start date, floored at zero. Delays, refunds and ineligible charges can affect the estimate. Check Microsoft for the official balance.'}
          </Typography.Text>
        </div>
      </Col>
    </>
  );
}

function Overview({ zh, data, summary }: Language & { data: CostReport; summary: Summary }) {
  const { token } = theme.useToken();
  const top = useMemo(() => groupCosts(summary.rows, 'service')[0], [summary.rows]);
  const amount = (v: number | null) => money(v, summary.currency);
  const forecast = (
    <Tooltip
      title={
        zh
          ? '按本月累计费用除以账单截止日的日序，再乘本月天数。一次性费用可能放大预测。'
          : 'Cost to date divided by the last reported day number, multiplied by days in the month. One-time charges can distort this projection.'
      }
    >
      <span style={{ cursor: 'help', borderBottom: '1px dotted' }}>
        {zh ? '月末预估 ' : 'Forecast '}
        {amount(summary.forecast)}
      </span>
    </Tooltip>
  );
  return (
    <Row gutter={[20, 16]}>
      <Col xs={12} lg={data.grant ? 6 : 8}>
        <Metric
          title={zh ? '本月税前消费' : 'Month to date, pre-tax'}
          value={amount(summary.total)}
          color={token.colorPrimary}
          detail={forecast}
        />
      </Col>
      {data.grant ? (
        <StudentCredit grant={data.grant} zh={zh} />
      ) : (
        <>
          <Col xs={12} lg={8}>
            <Metric
              title={zh ? '日均消费' : 'Daily average'}
              value={amount(
                summary.through && summary.total !== null
                  ? summary.total / Number(summary.through.slice(-2))
                  : null
              )}
              detail={zh ? '按账单截止日计算' : 'Through the last reported day'}
            />
          </Col>
          <Col xs={24} lg={8}>
            <Metric
              title={zh ? '消费最高的服务' : 'Top service'}
              value={top ? amount(top.cost) : '—'}
              detail={top ? top.name || (zh ? '未分类' : 'Unclassified') : '—'}
            />
          </Col>
        </>
      )}
      <Col span={24}>
        <Space wrap size={[12, 6]}>
          <Typography.Text type="secondary">
            {summary.through
              ? (zh ? '本月账单截至 ' : 'Month reported through ') + summary.through + ' UTC'
              : zh
                ? '本月暂无账单记录'
                : 'No records yet this month'}
          </Typography.Text>
          {data.free_tier_end && (
            <Tag color="blue">
              {zh ? '免费服务到期 ' : 'Free services end '}
              {data.free_tier_end.slice(0, 10)} UTC
            </Tag>
          )}
          {data.subscription_unavailable && (
            <Typography.Text type="secondary">
              {zh ? '未能读取免费服务期限' : 'Free service dates unavailable'}
            </Typography.Text>
          )}
          {!data.kind && (
            <Typography.Text type="warning">
              {zh
                ? '未能读取计费属性，无法核实赠金。'
                : 'Billing properties unavailable. Credits could not be verified.'}
            </Typography.Text>
          )}
          {data.kind === 'student' && !data.grant && (
            <Typography.Text type="warning">
              {zh
                ? '未能确认唯一有效的学生额度及限制期，暂不估算。'
                : 'A single active grant and period could not be confirmed.'}
            </Typography.Text>
          )}
        </Space>
      </Col>
    </Row>
  );
}

function Dashboard({ zh, scope }: Language & { scope: Scope }) {
  const months = billingMonths();
  const current = months[0];
  const [currency, setCurrency] = useState<string>();
  const cache = quotaCache.forScope(scope);
  const plan = useSyncExternalStore(cache.subscriptionType.subscribe, cache.subscriptionType.get);
  const entry = cache.costs(current, false);
  const report = useReport(entry);
  const planChanged = !!report.data?.kind && !!plan.data && report.data.kind !== plan.data.kind;
  const summary = useMemo(
    () => report.data && summarize(report.data, currency),
    [report.data, currency]
  );
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <ProCard bordered>
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <Typography.Text strong style={{ fontSize: 16 }}>
              {zh ? '本月费用与权益' : 'Current costs & benefits'}
            </Typography.Text>
            <Space wrap>
              {summary && <Currency zh={zh} summary={summary} onChange={setCurrency} />}
              <LastQuery zh={zh} time={report.updatedAt} />
              <Button
                type="primary"
                icon={<ReloadOutlined />}
                loading={report.loading}
                onClick={() => void entry.refresh()}
              >
                {zh ? '刷新账单' : 'Refresh costs'}
              </Button>
            </Space>
          </div>
          {report.error && <Failure zh={zh} error={report.error} previous={!!report.data} />}
          {report.data && !report.loading && !report.error && <GrowthAlerts zh={zh} report={report.data} />}
          {planChanged && (
            <Alert
              type="warning"
              showIcon
              message={
                zh
                  ? '订阅类型已变化，请刷新账单核对权益。'
                  : 'Plan changed. Refresh costs to check benefits.'
              }
            />
          )}
          {report.data && summary ? (
            <Overview
              zh={zh}
              data={planChanged ? { ...report.data, grant: null, kind: plan.data!.kind } : report.data}
              summary={summary}
            />
          ) : (
            !report.error && <Skeleton active paragraph={{ rows: 2 }} />
          )}
        </Space>
      </ProCard>
      <Details zh={zh} scope={scope} months={months} currency={currency} setCurrency={setCurrency} />
    </Space>
  );
}

function Details({
  zh,
  scope,
  months,
  currency,
  setCurrency,
}: Language & {
  scope: Scope;
  months: string[];
  currency?: string;
  setCurrency: (value: string) => void;
}) {
  const [selected, setMonth] = useState<string>();
  const month = selected && months.includes(selected) ? selected : months[0];
  const [group, setGroup] = useState<Group>('service');
  const [day, setDay] = useState<number>();
  const resources = group === 'region' || group === 'resource';
  const entry = quotaCache.forScope(scope).costs(month, resources);
  const report = useReport(entry);
  const summary = useMemo(
    () => report.data && summarize(report.data, currency),
    [report.data, currency]
  );
  const separate = resources || month !== months[0];
  useEffect(() => {
    setDay(undefined);
  }, [month, summary?.currency, resources]);
  return (
    <ProCard bordered>
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <div
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
          }}
        >
          <Space wrap>
            <Typography.Text strong>{zh ? '账单分析' : 'Cost analysis'}</Typography.Text>
            <Select
              aria-label={zh ? '账单月份' : 'Billing month'}
              value={month}
              style={{ width: 148 }}
              onChange={(value) => {
                setDay(undefined);
                setMonth(value);
              }}
              options={months.map((value, i) => ({
                value,
                label: i === 0 ? value + (zh ? ' · 本月' : ' · MTD') : value,
              }))}
            />
            {summary && separate && (
              <Currency
                zh={zh}
                summary={summary}
                onChange={(v) => {
                  setDay(undefined);
                  setCurrency(v);
                }}
              />
            )}
          </Space>
          <div className="manage-analysis">
            <Segmented
              className="manage-segments"
              value={group}
              options={[
                { value: 'service', label: zh ? '服务' : 'Service' },
                { value: 'meter', label: zh ? '计费项' : 'Meter' },
                { value: 'region', label: zh ? '区域' : 'Region' },
                { value: 'resource', label: zh ? '资源' : 'Resource' },
              ]}
              onChange={(value) => setGroup(value as Group)}
            />
            {separate && (
              <Button
                icon={<ReloadOutlined />}
                loading={report.loading}
                onClick={() => void entry.refresh()}
              >
                {zh ? '刷新明细' : 'Refresh details'}
              </Button>
            )}
          </div>
        </div>
        {separate && (
          <Space wrap>
            <LastQuery time={report.updatedAt} zh={zh} />
            {resources && (
              <Typography.Text type="secondary">
                {zh
                  ? '区域和资源明细按需查询，更新时间可能与本月概览不同。'
                  : 'Region and resource data is fetched separately and may differ in freshness.'}
              </Typography.Text>
            )}
          </Space>
        )}
        {report.error && separate && <Failure zh={zh} error={report.error} previous={!!report.data} />}
        {summary?.through ? (
          <>
            <Space wrap>
              <Typography.Text>
                {month} · {money(summary.total, summary.currency)} ({summary.currency})
              </Typography.Text>
              <Typography.Text type="secondary">
                {zh ? '账单截至 ' : 'Through '}
                {summary.through} UTC
              </Typography.Text>
            </Space>
            <Trend zh={zh} month={month} summary={summary} day={day} setDay={setDay} />
            <Breakdown
              key={[month, group, day, summary.currency].join(':')}
              zh={zh}
              group={group}
              summary={summary}
              day={day}
            />
          </>
        ) : report.loading || report.stale ? (
          <Skeleton active paragraph={{ rows: 5 }} />
        ) : (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              report.error
                ? zh
                  ? '明细不可用'
                  : 'Breakdown unavailable'
                : zh
                  ? '该月暂无账单记录'
                  : 'No cost records this month'
            }
          />
        )}
      </Space>
    </ProCard>
  );
}
