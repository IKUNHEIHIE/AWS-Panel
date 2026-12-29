import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertOutlined,
  CloudServerOutlined,
  DollarOutlined,
  HistoryOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { ProCard, ProTable } from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Badge,
  Button,
  Col,
  Row,
  Segmented,
  Select,
  Space,
  Statistic,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { CloudOverview, type CloudProps } from './CloudOverview';
import dayjs from 'dayjs';
import { api } from '../api';
import { awsChanges, outdated } from './instances/overviewChanges';
import { readSession, writeSession } from '../storage';
import type {
  AccountSummary,
  AuditLogEntry,
  OverviewAccountItem,
  OverviewIdleResourceItem,
  OverviewInstanceItem,
  OverviewSummaryResponse,
} from '../types';

type TargetService = 'ec2' | 'lightsail' | 'vpc' | 'costexplorer' | 'cloudfront';

interface Props extends CloudProps {
  lang: 'zh' | 'en';
  accounts: AccountSummary[];
  onNavigateService: (service: TargetService, accountId?: string) => void;
  onManageAccounts: () => void;
  onOpenSettings: () => void;
}

const OVERVIEW_CACHE_KEY = 'awspanel_overview_snapshot_v1';

interface OverviewCache {
  started?: number;
  scope: string; // 'all' | account_id
  includeCost: boolean;
  data: OverviewSummaryResponse | null;
}

export const OverviewPage: React.FC<Props> = ({
  lang,
  accounts,
  onNavigateService,
  onManageAccounts,
  onOpenSettings,
  azureAccounts,
  onAzure,
}) => {
  const { message } = App.useApp();
  const cached = readSession<OverviewCache>(OVERVIEW_CACHE_KEY, {
    scope: 'all',
    includeCost: false,
    data: null,
  });

  const [detail, setDetail] = useState(false);
  const [scope, setScope] = useState<string>(cached.scope || 'all');
  const [includeCost, setIncludeCost] = useState<boolean>(Boolean(cached.includeCost));
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<OverviewSummaryResponse | null>(cached.data);
  const [started, setStarted] = useState(cached.started ?? 0);
  const changes = React.useSyncExternalStore(awsChanges.subscribe, awsChanges.get);
  const staleAws = new Set(data?.accounts.filter((a) =>
    outdated(changes, a.account_id, a.region, started)
  ).map((a) => a.account_id));
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  // Load recent local audit logs only (zero AWS API calls on mount)
  const loadAuditLogs = useCallback(async () => {
    setAuditLoading(true);
    try {
      const logs = await api.listAuditLogs(8);
      setAuditLogs(logs || []);
    } catch {
      // ignore audit load error
    } finally {
      setAuditLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAuditLogs();
  }, [loadAuditLogs]);

  const handleRefreshOverview = async () => {
    setLoading(true);
    try {
      const accountIds = scope === 'all' ? [] : [scope];
      const requested = Date.now();
      const res = await api.getOverviewSummary(accountIds, includeCost);
      setData(res);
      setStarted(requested);
      writeSession<OverviewCache>(OVERVIEW_CACHE_KEY, {
        started: requested,
        scope,
        includeCost,
        data: res,
      });
      await loadAuditLogs();
      message.success(
        lang === 'zh'
          ? `已刷新 ${res.totals.accounts} 个账户概览（活跃实例 ${res.totals.ec2_running + res.totals.lightsail_running} 台，闲置告警 ${res.totals.idle_total} 项）`
          : `Refreshed ${res.totals.accounts} account(s)`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  // Merge local accounts list with latest live overview snapshot
  const mergedAccountRows = useMemo<OverviewAccountItem[]>(() => {
    const liveMap = new Map((data?.accounts || []).map((a) => [a.account_id, a]));
    const filtered = scope === 'all' ? accounts : accounts.filter((a) => a.id === scope);
    return filtered.map((acc) => {
      const live = liveMap.get(acc.id);
      if (live) return live;
      return {
        account_id: acc.id,
        account_name: acc.name,
        aws_account_id: acc.account_id,
        note: acc.note,
        region: acc.default_region,
        account_type: acc.profile?.account_type || 'standard',
        plan_type: acc.profile?.account_type === 'free_plan' ? 'FREE' : null,
        remaining_credits_usd: acc.profile?.plan_remaining_credits ?? null,
        credits_expiration: acc.profile?.plan_expiration ?? null,
        mtd_cost_usd: null,
      };
    });
  }, [accounts, data, scope]);

  const cachedCreditsSummary = useMemo(() => {
    let totalCredits = 0;
    let hasCredits = false;
    let earliestExp: string | null = null;
    for (const row of mergedAccountRows) {
      if (typeof row.remaining_credits_usd === 'number') {
        totalCredits += row.remaining_credits_usd;
        hasCredits = true;
      }
      if (row.credits_expiration) {
        if (!earliestExp || row.credits_expiration < earliestExp) {
          earliestExp = row.credits_expiration;
        }
      }
    }
    const daysLeft = earliestExp
      ? Math.max(0, dayjs(earliestExp).diff(dayjs().startOf('day'), 'day'))
      : null;
    return {
      totalCredits: hasCredits ? Math.round(totalCredits * 100) / 100 : null,
      earliestExp,
      daysLeft,
    };
  }, [mergedAccountRows]);

  const freePlanCount = useMemo(
    () => accounts.filter((a) => a.profile?.account_type === 'free_plan').length,
    [accounts]
  );

  const idleTotal = data?.totals.idle_total ?? 0;
  const idleEstMonthly = useMemo(
    () =>
      Math.round(
        (data?.idle_resources || []).reduce((sum, r) => sum + (r.est_monthly_usd || 0), 0) * 100
      ) / 100,
    [data]
  );

  const accountColumns: ProColumns<OverviewAccountItem>[] = [
    {
      title: lang === 'zh' ? '账户' : 'Account',
      dataIndex: 'account_name',
      render: (_, r) => (
        <Space direction="vertical" size={0}>
          <Space size={6} wrap>
            <Typography.Text strong>{r.account_name}</Typography.Text>
            {r.account_type === 'free_plan' ? (
              <Tag color="purple" style={{ margin: 0 }}>
                Free Plan
              </Tag>
            ) : (
              <Tag style={{ margin: 0 }}>{lang === 'zh' ? '标准' : 'Standard'}</Tag>
            )}
          </Space>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {r.aws_account_id ? `ID ${r.aws_account_id}` : ''}
            {r.note ? `${r.aws_account_id ? ' · ' : ''}${r.note}` : ''}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '默认地区' : 'Default Region',
      dataIndex: 'region',
      width: 140,
      render: (_, r) => <Tag color="geekblue">{r.region}</Tag>,
    },
    {
      title: 'EC2',
      width: 120,
      render: (_, r) =>
        typeof r.ec2_running === 'number' ? (
          <Space size={4}>
            <Tag color={r.ec2_running > 0 ? 'success' : 'default'}>
              {r.ec2_running} {lang === 'zh' ? '运行' : 'run'}
            </Tag>
            {(r.ec2_stopped || 0) > 0 && (
              <Tag color="default">
                {r.ec2_stopped} {lang === 'zh' ? '停机' : 'stop'}
              </Tag>
            )}
          </Space>
        ) : (
          <Typography.Text type="secondary">-</Typography.Text>
        ),
    },
    {
      title: 'Lightsail',
      width: 120,
      render: (_, r) =>
        typeof r.lightsail_running === 'number' ? (
          <Space size={4}>
            <Tag color={r.lightsail_running > 0 ? 'success' : 'default'}>
              {r.lightsail_running} {lang === 'zh' ? '运行' : 'run'}
            </Tag>
            {(r.lightsail_stopped || 0) > 0 && (
              <Tag color="default">
                {r.lightsail_stopped} {lang === 'zh' ? '停机' : 'stop'}
              </Tag>
            )}
          </Space>
        ) : (
          <Typography.Text type="secondary">-</Typography.Text>
        ),
    },
    {
      title: lang === 'zh' ? '闲置告警' : 'Idle Alerts',
      width: 130,
      render: (_, r) => {
        if (typeof r.idle_eips !== 'number') {
          return <Typography.Text type="secondary">-</Typography.Text>;
        }
        const total = (r.idle_eips || 0) + (r.idle_static_ips || 0) + (r.orphaned_volumes || 0);
        if (total === 0) {
          return <Badge status="success" text={lang === 'zh' ? '无闲置' : 'Clean'} />;
        }
        return (
          <Tag color="warning">
            {total} {lang === 'zh' ? '项收费闲置' : 'idle'}
          </Tag>
        );
      },
    },
    {
      title: lang === 'zh' ? '赠金余量 / 到期' : 'Credits / Expiry',
      width: 190,
      render: (_, r) => {
        if (typeof r.remaining_credits_usd !== 'number' && !r.credits_expiration) {
          return <Typography.Text type="secondary">-</Typography.Text>;
        }
        const daysLeft = r.credits_expiration
          ? Math.max(0, dayjs(r.credits_expiration).diff(dayjs().startOf('day'), 'day'))
          : null;
        return (
          <Space direction="vertical" size={0}>
            {typeof r.remaining_credits_usd === 'number' && (
              <Typography.Text strong style={{ color: '#52c41a' }}>
                ${r.remaining_credits_usd.toFixed(2)}
              </Typography.Text>
            )}
            {r.credits_expiration && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {r.credits_expiration}
                {daysLeft !== null
                  ? lang === 'zh'
                    ? ` (剩 ${daysLeft} 天)`
                    : ` (${daysLeft}d left)`
                  : ''}
              </Typography.Text>
            )}
          </Space>
        );
      },
    },
    ...(data?.include_cost
      ? [
          {
            title: lang === 'zh' ? '本月账单' : 'MTD Cost',
            width: 110,
            render: (_: any, r: OverviewAccountItem) =>
              typeof r.mtd_cost_usd === 'number' ? (
                <Typography.Text strong>${r.mtd_cost_usd.toFixed(2)}</Typography.Text>
              ) : (
                <Typography.Text type="secondary">-</Typography.Text>
              ),
          } as ProColumns<OverviewAccountItem>,
        ]
      : []),
    {
      title: lang === 'zh' ? '快捷进入' : 'Quick Jump',
      valueType: 'option',
      width: 220,
      render: (_, r) => [
        <Button
          key="ec2"
          type="link"
          size="small"
          style={{ paddingInline: 4 }}
          onClick={() => onNavigateService('ec2', r.account_id)}
        >
          EC2
        </Button>,
        <Button
          key="ls"
          type="link"
          size="small"
          style={{ paddingInline: 4 }}
          onClick={() => onNavigateService('lightsail', r.account_id)}
        >
          Lightsail
        </Button>,
        <Button
          key="vpc"
          type="link"
          size="small"
          style={{ paddingInline: 4 }}
          onClick={() => onNavigateService('vpc', r.account_id)}
        >
          VPC/EIP
        </Button>,
        <Button
          key="ce"
          type="link"
          size="small"
          style={{ paddingInline: 4 }}
          onClick={() => onNavigateService('costexplorer', r.account_id)}
        >
          {lang === 'zh' ? '账单' : 'Cost'}
        </Button>,
      ],
    },
  ];

  const idleColumns: ProColumns<OverviewIdleResourceItem>[] = [
    {
      title: lang === 'zh' ? '类型' : 'Type',
      dataIndex: 'kind',
      width: 150,
      render: (_, r) => {
        if (r.kind === 'ec2_eip') return <Tag color="orange">{lang === 'zh' ? '闲置弹性 IP' : 'Idle EIP'}</Tag>;
        if (r.kind === 'lightsail_static_ip') {
          return <Tag color="gold">{lang === 'zh' ? 'Lightsail 静态 IP' : 'Lightsail Static IP'}</Tag>;
        }
        return <Tag color="volcano">{lang === 'zh' ? '孤立 EBS 卷' : 'Orphaned EBS'}</Tag>;
      },
    },
    {
      title: lang === 'zh' ? '账户 / 区域' : 'Account / Region',
      render: (_, r) => (
        <Space size={6} wrap>
          <Typography.Text>{r.account_name}</Typography.Text>
          <Tag>{r.region}</Tag>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '资源标识' : 'Resource',
      render: (_, r) => (
        <Space size={6} wrap>
          <Typography.Text copyable code>
            {r.label || r.resource_id}
          </Typography.Text>
          {r.label && r.resource_id && r.label !== r.resource_id && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {r.resource_id}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '预计月费浪费' : 'Est. Monthly',
      dataIndex: 'est_monthly_usd',
      width: 130,
      render: (_, r) => (
        <Typography.Text type="danger" strong>
          ~${r.est_monthly_usd.toFixed(2)}/mo
        </Typography.Text>
      ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Action',
      valueType: 'option',
      width: 120,
      render: (_, r) => [
        <Button
          key="go"
          size="small"
          type="link"
          onClick={() => {
            if (r.kind === 'ec2_eip') onNavigateService('vpc', r.account_id);
            else if (r.kind === 'lightsail_static_ip') onNavigateService('lightsail', r.account_id);
            else onNavigateService('ec2', r.account_id);
          }}
        >
          {lang === 'zh' ? '前往清理' : 'Clean Up'}
        </Button>,
      ],
    },
  ];

  const instanceColumns: ProColumns<OverviewInstanceItem>[] = [
    {
      title: lang === 'zh' ? '服务' : 'Service',
      dataIndex: 'service',
      width: 100,
      render: (_, r) =>
        r.service === 'ec2' ? (
          <Tag color="orange">EC2</Tag>
        ) : (
          <Tag color="gold">Lightsail</Tag>
        ),
    },
    {
      title: lang === 'zh' ? '账户 / 区域' : 'Account / Region',
      render: (_, r) => (
        <Space size={6} wrap>
          <Typography.Text>{r.account_name}</Typography.Text>
          <Tag color="geekblue">{r.region}</Tag>
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '实例' : 'Instance',
      render: (_, r) => (
        <Space direction="vertical" size={0}>
          <Typography.Text copyable code>
            {r.id}
          </Typography.Text>
          {r.name && r.name !== r.id && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {r.name}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '状态' : 'State',
      dataIndex: 'state',
      width: 110,
      render: (_, r) => (
        <Badge
          status={r.state === 'running' ? 'success' : r.state === 'stopped' ? 'error' : 'processing'}
          text={r.state}
        />
      ),
    },
    {
      title: lang === 'zh' ? '规格' : 'Spec',
      dataIndex: 'spec',
      width: 130,
      render: (_, r) => <Tag color="blue">{r.spec || '-'}</Tag>,
    },
    {
      title: lang === 'zh' ? '公网 IPv4' : 'Public IPv4',
      dataIndex: 'public_ip',
      render: (_, r) =>
        r.public_ip ? <Typography.Text copyable code>{r.public_ip}</Typography.Text> : '-',
    },
    {
      title: lang === 'zh' ? '操作' : 'Action',
      valueType: 'option',
      width: 100,
      render: (_, r) => [
        <Button
          key="go"
          size="small"
          type="link"
          onClick={() => onNavigateService(r.service, r.account_id)}
        >
          {lang === 'zh' ? '管理' : 'Manage'}
        </Button>,
      ],
    },
  ];

  const auditColumns: ProColumns<AuditLogEntry>[] = [
    {
      title: lang === 'zh' ? '时间' : 'Time',
      dataIndex: 'timestamp',
      width: 155,
      render: (_, r) => (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {dayjs(r.timestamp).format('MM-DD HH:mm:ss')}
        </Typography.Text>
      ),
    },
    {
      title: lang === 'zh' ? '操作' : 'Action',
      dataIndex: 'action',
      width: 170,
      render: (_, r) => <Tag color={r.ok ? 'blue' : 'error'}>{r.action}</Tag>,
    },
    {
      title: lang === 'zh' ? '区域' : 'Region',
      dataIndex: 'region',
      width: 120,
      render: (_, r) => <Tag>{r.region || '-'}</Tag>,
    },
    {
      title: lang === 'zh' ? '目标与详情' : 'Target & Detail',
      render: (_, r) => (
        <Space size={6} wrap>
          {r.target && <Typography.Text code>{r.target}</Typography.Text>}
          <Typography.Text type="secondary">{r.detail}</Typography.Text>
        </Space>
      ),
    },
  ];

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Segmented
        value={detail ? 'aws' : 'all'}
        onChange={(value) => setDetail(value === 'aws')}
        options={[
          { value: 'all', label: lang === 'zh' ? '多云总览' : 'Cloud overview' },
          { value: 'aws', label: lang === 'zh' ? 'AWS 详情与刷新' : 'AWS details & refresh' },
        ]}
      />
      {!detail ? (
        <CloudOverview
          zh={lang === 'zh'}
          accounts={accounts}
          staleAws={staleAws}
          azureAccounts={azureAccounts}
          data={data}
          onAzure={onAzure}
          onAws={onNavigateService}
          onManage={onManageAccounts}
          showAws={() => setDetail(true)}
        />
      ) : (
      <>
      {staleAws.size > 0 && (
        <Alert type="warning" showIcon message={lang === 'zh'
          ? '有账户的资源已变更，下方保留上次快照，请手动刷新。'
          : 'Resources changed since this snapshot. Refresh to update the AWS details.'} />
      )}
      <ProCard bordered size="small">
        <Space wrap style={{ width: '100%', justifyContent: 'space-between', alignItems: 'center' }}>
          <Space wrap size={12}>
            <Select
              value={scope}
              onChange={(v) => {
                setScope(v);
                writeSession<OverviewCache>(OVERVIEW_CACHE_KEY, {
                  scope: v,
                  includeCost,
                  data,
                });
              }}
              style={{ width: 240 }}
              options={[
                {
                  value: 'all',
                  label:
                    lang === 'zh'
                      ? `全部账户 (${accounts.length})`
                      : `All Accounts (${accounts.length})`,
                },
                ...accounts.map((a) => ({
                  value: a.id,
                  label: `${a.name} (${a.default_region})`,
                })),
              ]}
            />
            <Tooltip
              title={
                lang === 'zh'
                  ? '开启后会调用 AWS Cost Explorer API 查询本月累计消费（AWS 官方计费 $0.01/次），默认关闭；Free Plan 赠金查询完全免费。'
                  : 'Queries AWS Cost Explorer for MTD spend ($0.01/request). Free Plan credit check is always free.'
              }
            >
              <Space size={6}>
                <Switch
                  size="small"
                  checked={includeCost}
                  onChange={(v) => {
                    setIncludeCost(v);
                    writeSession<OverviewCache>(OVERVIEW_CACHE_KEY, {
                      scope,
                      includeCost: v,
                      data,
                    });
                  }}
                />
                <Typography.Text type="secondary">
                  {lang === 'zh' ? '含本月账单 (CE)' : 'Include MTD Cost'}
                </Typography.Text>
              </Space>
            </Tooltip>
            <Button
              type="primary"
              icon={<ReloadOutlined />}
              loading={loading}
              onClick={handleRefreshOverview}
            >
              {lang === 'zh' ? '一键刷新概览' : 'Refresh Overview'}
            </Button>
          </Space>
          <Space wrap size={8}>
            {data?.fetched_at ? (
              <Tag color="green" style={{ margin: 0 }}>
                {lang === 'zh' ? '已缓存' : 'Cached'} · {dayjs(data.fetched_at).format('HH:mm:ss')}
              </Tag>
            ) : (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {lang === 'zh'
                  ? '按需手动刷新，打开页面不自动请求 AWS API'
                  : 'Manual refresh only — zero automatic AWS API calls'}
              </Typography.Text>
            )}
          </Space>
        </Space>
      </ProCard>

      {/* Top 4 KPI Cards */}
      <Row gutter={[12, 12]}>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={onManageAccounts}>
            <Statistic
              title={lang === 'zh' ? '已纳管账户' : 'AWS Accounts'}
              value={accounts.length}
              prefix={<UserOutlined style={{ color: '#1677ff' }} />}
              suffix={
                freePlanCount > 0 ? (
                  <Tag color="purple" style={{ marginInlineStart: 6 }}>
                    {freePlanCount} Free
                  </Tag>
                ) : undefined
              }
            />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={() => onNavigateService('ec2')}>
            <Statistic
              title={lang === 'zh' ? '运行中实例（默认区）' : 'Running Instances'}
              value={data ? data.totals.ec2_running + data.totals.lightsail_running : '-'}
              prefix={<CloudServerOutlined style={{ color: '#52c41a' }} />}
              suffix={
                data ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    EC2 {data.totals.ec2_running} / LS {data.totals.lightsail_running}
                  </Typography.Text>
                ) : undefined
              }
            />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small">
            <Statistic
              title={lang === 'zh' ? '闲置收费资源' : 'Idle Paid Resources'}
              value={data ? idleTotal : '-'}
              valueStyle={data ? { color: idleTotal > 0 ? '#fa541c' : '#52c41a' } : undefined}
              prefix={
                idleTotal > 0 ? (
                  <AlertOutlined style={{ color: '#fa541c' }} />
                ) : (
                  <SafetyCertificateOutlined style={{ color: '#52c41a' }} />
                )
              }
              suffix={
                data && idleTotal > 0 ? (
                  <Typography.Text type="danger" style={{ fontSize: 12 }}>
                    ~${idleEstMonthly.toFixed(2)}/mo
                  </Typography.Text>
                ) : undefined
              }
            />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={() => onNavigateService('costexplorer')}>
            <Statistic
              title={
                data?.include_cost && typeof data.totals.mtd_cost_usd === 'number'
                  ? lang === 'zh'
                    ? '本月消费 / 赠金余量'
                    : 'MTD Spend / Credits'
                  : lang === 'zh'
                    ? 'Free Plan 赠金余量'
                    : 'Remaining Credits'
              }
              value={
                cachedCreditsSummary.totalCredits !== null
                  ? `$${cachedCreditsSummary.totalCredits.toFixed(2)}`
                  : data?.include_cost && typeof data.totals.mtd_cost_usd === 'number'
                    ? `$${data.totals.mtd_cost_usd.toFixed(2)}`
                    : '-'
              }
              prefix={<DollarOutlined style={{ color: '#52c41a' }} />}
              suffix={
                cachedCreditsSummary.daysLeft !== null ? (
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {lang === 'zh'
                      ? `剩 ${cachedCreditsSummary.daysLeft} 天`
                      : `${cachedCreditsSummary.daysLeft}d left`}
                  </Typography.Text>
                ) : undefined
              }
            />
          </ProCard>
        </Col>
      </Row>

      {/* Idle Paid Resources Warning Card */}
      {data && data.idle_resources.length > 0 && (
        <ProCard
          bordered
          headerBordered
          size="small"
          title={
            <Space size={8}>
              <AlertOutlined style={{ color: '#fa541c' }} />
              <span>
                {lang === 'zh'
                  ? `发现 ${data.idle_resources.length} 项闲置收费资源（预计每月浪费 ~$${idleEstMonthly.toFixed(2)}）`
                  : `${data.idle_resources.length} Idle Paid Resource(s) (~$${idleEstMonthly.toFixed(2)}/mo)`}
              </span>
            </Space>
          }
        >
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message={
              lang === 'zh'
                ? '以下未绑定的弹性 IP、Lightsail 静态 IP 或未挂载 EBS 卷会持续产生小时/月度费用，建议及时清理。'
                : 'Unassociated Elastic IPs, unattached Static IPs, and available EBS volumes incur ongoing AWS charges.'
            }
          />
          <ProTable<OverviewIdleResourceItem>
            rowKey={(r) => `${r.account_id}-${r.region}-${r.kind}-${r.resource_id}`}
            size="small"
            columns={idleColumns}
            dataSource={data.idle_resources}
            search={false}
            options={false}
            pagination={false}
            scroll={{ x: 'max-content' }}
          />
        </ProCard>
      )}

      {/* Multi-Account Assets & Credits Summary */}
      <ProCard
        bordered
        headerBordered
        size="small"
        title={
          <Space size={8}>
            <ThunderboltOutlined style={{ color: '#faad14' }} />
            <span>{lang === 'zh' ? '多账户资产与赠金概览' : 'Accounts & Assets Overview'}</span>
          </Space>
        }
        extra={
          <Button size="small" onClick={onManageAccounts}>
            {lang === 'zh' ? '管理账户' : 'Manage Accounts'}
          </Button>
        }
      >
        <ProTable<OverviewAccountItem>
          rowKey="account_id"
          size="small"
          loading={loading}
          columns={accountColumns}
          dataSource={mergedAccountRows}
          search={false}
          options={false}
          pagination={false}
          scroll={{ x: 'max-content' }}
          locale={{
            emptyText: lang === 'zh' ? '暂未配置 AWS 账户，请前往「账户」添加' : 'No AWS accounts configured',
          }}
        />
      </ProCard>

      {/* Active Instances Across Inspected Accounts */}
      {data && (
        <ProCard
          bordered
          headerBordered
          size="small"
          title={
            <Space size={8}>
              <CloudServerOutlined style={{ color: '#fa8c16' }} />
              <span>
                {lang === 'zh'
                  ? `默认地区活跃实例 (${data.instances.length})`
                  : `Active Instances in Default Regions (${data.instances.length})`}
              </span>
            </Space>
          }
        >
          <ProTable<OverviewInstanceItem>
            rowKey={(r) => `${r.service}-${r.account_id}-${r.region}-${r.id}`}
            size="small"
            columns={instanceColumns}
            dataSource={data.instances}
            search={false}
            options={false}
            pagination={{ pageSize: 10, hideOnSinglePage: true }}
            scroll={{ x: 'max-content' }}
            locale={{
              emptyText:
                lang === 'zh'
                  ? '各账户默认地区暂无运行中或已关机的 EC2 / Lightsail 实例'
                  : 'No active EC2 or Lightsail instances in default regions',
            }}
          />
        </ProCard>
      )}

      {/* Recent Local Audit Logs */}
      <ProCard
        bordered
        headerBordered
        size="small"
        title={
          <Space size={8}>
            <HistoryOutlined />
            <span>{lang === 'zh' ? '最近操作审计' : 'Recent Activity'}</span>
          </Space>
        }
        extra={
          <Button size="small" type="link" onClick={onOpenSettings}>
            {lang === 'zh' ? '查看全部日志' : 'View All Logs'}
          </Button>
        }
      >
        <ProTable<AuditLogEntry>
          rowKey="id"
          size="small"
          loading={auditLoading}
          columns={auditColumns}
          dataSource={auditLogs}
          search={false}
          options={false}
          pagination={false}
          scroll={{ x: 'max-content' }}
          locale={{
            emptyText: lang === 'zh' ? '暂无操作审计记录' : 'No recent activity',
          }}
        />
      </ProCard>
      </>
      )}
    </Space>
  );
};
