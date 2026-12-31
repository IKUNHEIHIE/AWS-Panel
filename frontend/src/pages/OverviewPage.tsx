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
import { ProCard } from '@ant-design/pro-components';
import { ReportTable, type ReportColumn } from './ReportTable';
import { scopeOverview, usableOverview } from './overviewData';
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
import { AzureOverview } from './azure/AzureOverview';
import dayjs from 'dayjs';
import { api } from '../api';
import { awsChanges, outdated } from './instances/overviewChanges';
import { readSession, replaceSnapshot, writeSession } from '../storage';
import type {
  AccountSummary,
  AuditLogEntry,
  OverviewAccountItem,
  OverviewIdleResourceItem,
  OverviewInstanceItem,
  OverviewSummaryResponse,
  RegionInfo,
} from '../types';

type TargetService = 'ec2' | 'lightsail' | 'vpc' | 'costexplorer' | 'cloudfront';

interface Props extends CloudProps {
  regions: RegionInfo[];
  lang: 'zh' | 'en';
  accounts: AccountSummary[];
  onNavigateService: (service: TargetService, accountId?: string) => void;
  onManageAccounts: (tab?: 'aws' | 'azure') => void;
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
  regions,
  onNavigateService,
  onManageAccounts,
  onOpenSettings,
  azureAccounts,
  onAzure,
}) => {
  const { message } = App.useApp();
  const [cached, setCached] = useState(() => {
    const saved = readSession<OverviewCache>(OVERVIEW_CACHE_KEY, {
      scope: 'all', includeCost: false, data: null,
    });
    if (!usableOverview(saved.data)) saved.data = null;
    return saved;
  });

  const [tab, setTab] = useState<'all' | 'aws' | 'azure'>('all');
  const detail = tab === 'aws';
  const zh = lang === 'zh';
  const [scope, setScope] = useState(() =>
    accounts.some((a) => a.id === cached.scope) ? cached.scope : 'all'
  );
  const [includeCost, setIncludeCost] = useState(scope === cached.scope && !!cached.includeCost);
  const [failed, setFailed] = useState(false);
  const [auditFailed, setAuditFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const { data, started = 0 } = cached;
  const changes = React.useSyncExternalStore(awsChanges.subscribe, awsChanges.get);
  const staleAws = useMemo(() => new Set(data?.accounts.filter((a) =>
    outdated(changes, a.account_id, a.region, started)
  ).map((a) => a.account_id)), [data, changes, started]);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);

  // Scope local activity separately from cloud inventory and ignore late responses.
  const auditRevision = React.useRef(0);
  const activeTab = React.useRef(tab);
  const loadAuditLogs = useCallback(async () => {
    if (tab === 'all' || activeTab.current !== tab) return;
    const revision = ++auditRevision.current;
    setAuditLoading(true);
    try {
      const logs = await api.listAuditLogs(8, tab === 'azure');
      if (revision !== auditRevision.current) return;
      setAuditLogs(logs || []);
      setAuditFailed(false);
    } catch {
      if (revision === auditRevision.current) setAuditFailed(true);
    } finally {
      if (revision === auditRevision.current) setAuditLoading(false);
    }
  }, [tab]);

  useEffect(() => {
    activeTab.current = tab;
    setAuditLogs([]);
    setAuditFailed(false);
    void loadAuditLogs();
    return () => { ++auditRevision.current; };
  }, [tab, loadAuditLogs]);

  const handleRefreshOverview = async () => {
    if (loading || !accounts.length) return;
    setLoading(true);
    try {
      const accountIds = scope === 'all' ? [] : [scope];
      const requested = Date.now();
      const res = await api.getOverviewSummary(accountIds, includeCost);
      if (!usableOverview(res)) throw new Error(zh ? '总览数据不完整' : 'Incomplete overview response');
      setFailed(false);
      const snapshot = { started: requested, scope, includeCost, data: res };
      setCached(snapshot);
      replaceSnapshot(OVERVIEW_CACHE_KEY, snapshot);
      await loadAuditLogs();
      message.success(zh ? '已刷新 ' + res.accounts.length + ' 个账户的快照' : 'Updated snapshots for ' + res.accounts.length + ' accounts');
    } catch (e: any) {
      setFailed(true);
      message.error(e.message);
    } finally {
      setLoading(false);
    }
  };

  const month = new Date().toISOString().slice(0, 7);
  const view = useMemo(() => scopeOverview(detail ? accounts : [], detail ? data : null, staleAws, scope, month),
    [detail, accounts, data, staleAws, scope, month]);
  const mergedAccountRows = view.rows;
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

  const freePlanCount = mergedAccountRows.filter((a) => a.account_type === 'free_plan').length;
  const idleTotal = view.idle.length;
  const idleEstMonthly = view.idle.reduce((sum, row) => sum + row.est_monthly_usd, 0);
  const single = scope === 'all' ? undefined : scope;
  const partial = !!data && (!view.complete || !view.idleComplete || (view.hasCosts && view.cost === null));

  const accountColumns: ReportColumn<OverviewAccountItem>[] = [
    {
      title: lang === 'zh' ? '账户' : 'Account',
      dataIndex: 'account_name',
      render: (_, r) => (
        <Space direction="vertical" size={0}>
          <Space size={6} wrap>
            <Typography.Text strong>{r.account_name}</Typography.Text>
            {r.error && <Tag color="warning">{zh ? '读取失败' : 'Read failed'}</Tag>}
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
        r.inventory_complete && typeof r.ec2_running === 'number' ? (
          <Space size={4} wrap>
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
        r.inventory_complete && typeof r.lightsail_running === 'number' ? (
          <Space size={4} wrap>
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
        if (!r.idle_complete || typeof r.idle_eips !== 'number') {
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
    ...(view.hasCosts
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
          } as ReportColumn<OverviewAccountItem>,
        ]
      : []),
    {
      title: lang === 'zh' ? '快捷进入' : 'Quick Jump',
      actions: true,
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

  const idleColumns: ReportColumn<OverviewIdleResourceItem>[] = [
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
      actions: true,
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

  const instanceColumns: ReportColumn<OverviewInstanceItem>[] = [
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
      actions: true,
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

  const auditColumns: ReportColumn<AuditLogEntry>[] = [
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
    <Space direction="vertical" size={16} className="management">
      <Segmented
        className="manage-segments"
        value={tab}
        onChange={setTab}
        options={[
          { value: 'all', label: lang === 'zh' ? '多云总览' : 'Cloud overview' },
          { value: 'aws', label: zh ? 'AWS 总览' : 'AWS overview' },
          { value: 'azure', label: zh ? 'Azure 总览' : 'Azure overview' },
        ]}
      />
      {tab === 'all' ? (
        <CloudOverview
          zh={lang === 'zh'}
          regions={regions}
          accounts={accounts}
          staleAws={staleAws}
          azureAccounts={azureAccounts}
          data={data}
          onAzure={onAzure}
          onAws={onNavigateService}
          onManage={onManageAccounts}
          showOverview={setTab}
        />
      ) : tab === 'azure' ? (
        <AzureOverview zh={zh} azureAccounts={azureAccounts} onAzure={onAzure}
          onManage={() => onManageAccounts('azure')} onRefreshed={loadAuditLogs} />
      ) : (
      <>
      <ProCard bordered size="small">
        <Space wrap style={{ width: '100%', justifyContent: 'space-between', alignItems: 'center' }}>
          <Space wrap size={12}>
            <Select
              aria-label={zh ? 'AWS 统计范围' : 'AWS scope'}
              value={scope}
              showSearch
              disabled={loading}
              optionFilterProp="label"
              onChange={(v) => {
                setScope(v);
                setIncludeCost(false);
                setFailed(false);
                writeSession<OverviewCache>(OVERVIEW_CACHE_KEY, { scope: v, includeCost: false });
              }}
              style={{ width: 240, maxWidth: '100%' }}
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
                  aria-label={zh ? '含本月账单' : 'Include MTD Cost'}
                  disabled={loading}
                  checked={includeCost}
                  onChange={(v) => {
                    setIncludeCost(v);
                    writeSession<OverviewCache>(OVERVIEW_CACHE_KEY, { includeCost: v });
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
              disabled={!accounts.length}
              onClick={handleRefreshOverview}
            >
              {lang === 'zh' ? '一键刷新概览' : 'Refresh Overview'}
            </Button>
          </Space>
          <Space wrap size={8}>
            {view.covered > 0 && data?.fetched_at ? (
              <Tag color="green" style={{ margin: 0 }}>
                {lang === 'zh' ? '已缓存' : 'Cached'} · {dayjs(data.fetched_at).format('YYYY-MM-DD HH:mm')}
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
        {includeCost && (
          <Alert style={{ marginTop: 12 }} type="warning" showIcon message={
            zh ? '手动刷新会对所选的 ' + view.rows.length + ' 个账户分别发起付费账单查询。'
              : 'Refreshing will request paid billing data for each selected account (' + view.rows.length + ').'
          } />
        )}
      </ProCard>
      {failed && <Alert type="error" showIcon message={view.covered
        ? (zh ? '刷新失败，下方保留上次快照。' : 'Refresh failed. Showing the previous snapshot.')
        : (zh ? '刷新失败，请稍后重试。' : 'Refresh failed. Please retry.')} />}
      {(partial || view.outdated) && view.rows.length > 0 && (
        <Alert type="warning" showIcon message={zh
          ? '数据不完整或已变更。仅显示匹配所选账户和默认区域的记录，未确认的合计显示为 —。请手动刷新。'
          : 'Data is incomplete or out of date. Only matching default regions are shown. Unverified totals show —. Refresh to update.'} />
      )}
      <Row gutter={[12, 12]} style={{ marginInline: 0 }}>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={() => onManageAccounts('aws')}>
            <Statistic title={zh ? '所选 AWS 账户' : 'AWS accounts'} value={view.rows.length}
              prefix={<UserOutlined style={{ color: '#1677ff' }} />}
              suffix={freePlanCount ? <Tag color="purple">{freePlanCount} Free</Tag> : undefined} />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={() => onNavigateService('ec2', single)}>
            <Statistic title={zh ? '运行中实例（默认区）' : 'Running instances'}
              value={view.running ?? '—'} prefix={<CloudServerOutlined />} />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small">
            <Statistic title={zh ? '闲置收费资源' : 'Idle paid resources'}
              value={view.idleComplete ? idleTotal : '—'}
              prefix={idleTotal ? <AlertOutlined style={{ color: '#fa541c' }} /> : <SafetyCertificateOutlined />} />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={() => onNavigateService('costexplorer', single)}>
            <Statistic title={view.hasCosts ? (zh ? '本月消费' : 'MTD spend') : (zh ? '赠金余量' : 'Credits')}
              value={view.hasCosts
                ? (view.cost === null ? '—' : '$' + view.cost.toFixed(2))
                : (cachedCreditsSummary.totalCredits === null ? '—' : '$' + cachedCreditsSummary.totalCredits.toFixed(2))}
              prefix={<DollarOutlined />} />
            {view.hasCosts && cachedCreditsSummary.totalCredits !== null && (
              <Typography.Text type="secondary">
                {zh ? '赠金余量 ' : 'Credits '}${cachedCreditsSummary.totalCredits.toFixed(2)}
              </Typography.Text>
            )}
            {!view.hasCosts && cachedCreditsSummary.daysLeft !== null && (
              <Typography.Text type="secondary">
                {zh ? '最早到期剩 ' + cachedCreditsSummary.daysLeft + ' 天' : cachedCreditsSummary.daysLeft + 'd to first expiry'}
              </Typography.Text>
            )}
          </ProCard>
        </Col>
      </Row>
      {view.idle.length > 0 && (
        <ProCard
          bordered
          headerBordered
          size="small"
          title={
            <Space size={8}>
              <AlertOutlined style={{ color: '#fa541c' }} />
              <span>
                {lang === 'zh'
                  ? `发现 ${view.idle.length} 项闲置收费资源（预计每月浪费 ~$${idleEstMonthly.toFixed(2)}）`
                  : `${view.idle.length} Idle Paid Resource(s) (~$${idleEstMonthly.toFixed(2)}/mo)`}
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
          <ReportTable<OverviewIdleResourceItem> compactAt={820}
            rowKey={(r) => `${r.account_id}-${r.region}-${r.kind}-${r.resource_id}`}
            size="small"
            columns={idleColumns}
            dataSource={view.idle}
            pagination={false}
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
          <Button size="small" onClick={() => onManageAccounts('aws')}>
            {lang === 'zh' ? '管理账户' : 'Manage Accounts'}
          </Button>
        }
      >
        <ReportTable<OverviewAccountItem> compactAt={1240}
          rowKey="account_id"
          size="small"
          loading={loading}
          columns={accountColumns}
          dataSource={mergedAccountRows}
          pagination={false}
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
                  ? `默认地区活跃实例 (${view.instances.length})`
                  : `Active Instances in Default Regions (${view.instances.length})`}
              </span>
            </Space>
          }
        >
          <ReportTable<OverviewInstanceItem> compactAt={970}
            rowKey={(r) => `${r.service}-${r.account_id}-${r.region}-${r.id}`}
            size="small"
            columns={instanceColumns}
            dataSource={view.instances}
            pagination={{ pageSize: 10, hideOnSinglePage: true }}
            locale={{
              emptyText:
                lang === 'zh'
                  ? '各账户默认地区暂无运行中或已关机的 EC2 / Lightsail 实例'
                  : 'No active EC2 or Lightsail instances in default regions',
            }}
          />
        </ProCard>
      )}

      </>
      )}
      {tab !== 'all' && (
      <ProCard
        bordered
        headerBordered
        size="small"
        title={
          <Space size={8}>
            <HistoryOutlined />
            <span>{zh ? '最近操作审计' : 'Recent Activity'}
              {tab === 'azure' && (zh ? ' · 全部 Azure 账户' : ' · All Azure accounts')}</span>
          </Space>
        }
        extra={
          <Button size="small" type="link" onClick={onOpenSettings}>
            {lang === 'zh' ? '查看全部日志' : 'View All Logs'}
          </Button>
        }
      >
        <ReportTable<AuditLogEntry> compactAt={760}
          rowKey="id"
          size="small"
          loading={auditLoading}
          columns={auditColumns}
          dataSource={auditLogs}
          pagination={false}
          locale={{
            emptyText: auditFailed ? (zh ? '操作日志读取失败' : 'Activity unavailable')
              : zh ? '暂无操作审计记录' : 'No recent activity',
          }}
        />
      </ProCard>
      )}
    </Space>
  );
};
