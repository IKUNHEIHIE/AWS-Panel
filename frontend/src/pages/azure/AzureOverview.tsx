import { useMemo, useState } from 'react';
import {
  AlertOutlined, CloudServerOutlined, DollarOutlined, ReloadOutlined,
  SafetyCertificateOutlined, ThunderboltOutlined, UserOutlined,
} from '@ant-design/icons';
import { ProCard } from '@ant-design/pro-components';
import {
  Alert, App, Button, Col, Row, Select, Space, Statistic, Switch, Tag, Tooltip, Typography,
} from 'antd';
import dayjs from 'dayjs';
import { readSession, writeSession } from '../../storage';
import type { CloudProps } from '../CloudOverview';
import { ReportTable } from '../ReportTable';
import { Addresses, InstanceStatus } from '../instances/InstanceUI';
import { TrafficCell } from '../instances/InstanceList';
import { requestSheet } from './Estimate';
import SubscriptionTag from './SubscriptionTag';
import { money } from './costSummary';
import { regionName, sizeName } from './regions';
import { azureSummary, formatAmounts, refreshAzure, type OverviewRow } from './overview';
import { useAzureSources, type AzureSource } from './useAzureSources';

type Props = CloudProps & {
  zh: boolean;
  onManage: () => void;
  onRefreshed: () => Promise<void>;
};
const filterKey = 'awspanel_azure_overview';
const all = { account: 'all', subscription: 'all' };
const pagination = { pageSize: 10, hideOnSinglePage: true };

function Identity({ source }: { source: AzureSource }) {
  return (
    <>
      <strong>{source.account.name}</strong>
      <div><Typography.Text type="secondary" title={source.sub.id}>
        {source.sub.name} · {source.sub.id.slice(-6)}
      </Typography.Text></div>
    </>
  );
}

export function AzureOverview({ azureAccounts, zh, onAzure, onManage, onRefreshed }: Props) {
  const { message } = App.useApp();
  const [filters, setFilters] = useState(() => readSession(filterKey, all));
  const [withCosts, setWithCosts] = useState(false);
  const [loading, setLoading] = useState(false);
  const month = new Date().toISOString().slice(0, 7);
  const { sources, snapshots } = useAzureSources(azureAccounts, month);
  const account = azureAccounts.find(a => a.id === filters.account);
  const options = useMemo(() => sources.filter(s => !account || s.account === account), [sources, account]);
  const single = options.find(s => s.key === filters.subscription);
  const selection = useMemo(() => single ? [single] : options, [options, single]);
  const view = useMemo(() => azureSummary(selection), [selection, snapshots]);
  const count = single || account ? 1 : azureAccounts.length;
  const busy = loading || view.busy;
  const target = selection.length === 1 ? selection[0] : undefined;
  const labels = zh ? ['实例', '闲置', '账单'] : ['VMs', 'Idle', 'Costs'];
  const idleLabels = zh
    ? { vm: '已关机，仍分配', ip: '未绑定 IPv4', disk: '未挂载磁盘' }
    : { vm: 'Stopped, allocated', ip: 'Unbound IPv4', disk: 'Unattached disk' };
  const showCosts = withCosts || view.billed > 0;
  const estimate = zh ? '预估 ' : 'Est. ';
  const go = (s: AzureSource, tab: Parameters<typeof onAzure>[2]) => onAzure(s.account.id, s.sub.id, tab);
  const time = (stamp: number) => dayjs(stamp).format('MM-DD HH:mm');

  function change(next: typeof all) {
    setFilters(next);
    writeSession(filterKey, next);
    setWithCosts(false);
  }
  async function refresh() {
    if (busy || !selection.length) return;
    setLoading(true);
    try {
      await refreshAzure(selection, withCosts, requestSheet);
      const result = azureSummary(selection);
      if (result.error) message.warning(zh ? '部分数据未能刷新，请查看订阅提示。' : 'Some data could not be refreshed.');
      else message.success(zh ? '已刷新 ' + selection.length + ' 个订阅' : 'Subscriptions refreshed: ' + selection.length);
      await onRefreshed();
    } catch {
      message.error(zh ? '刷新未完成，请稍后重试。' : 'Refresh incomplete. Please retry.');
    } finally {
      setLoading(false);
    }
  }

  return (
    <Space direction="vertical" size={16} className="management">
      <ProCard bordered size="small">
        <div className="manage-bar">
          <div className="manage-group azure-overview-scope">
            <Select
              aria-label={zh ? 'Azure 账户' : 'Azure account'}
              showSearch optionFilterProp="label" style={{ width: 220 }} disabled={busy}
              value={account?.id ?? 'all'} onChange={value => change({ ...all, account: value })}
              options={[
                { value: 'all', label: (zh ? '全部账户' : 'All accounts') + ' (' + azureAccounts.length + ')' },
                ...azureAccounts.map(a => ({ value: a.id, label: a.name })),
              ]}
            />
            <Select
              aria-label={zh ? 'Azure 订阅' : 'Azure subscription'}
              showSearch optionFilterProp="label" style={{ width: 230 }} disabled={busy || !options.length}
              value={single?.key ?? 'all'}
              onChange={value => change({ account: account?.id ?? 'all', subscription: value })}
              options={[
                { value: 'all', label: (zh ? '全部订阅' : 'All subscriptions') + ' (' + options.length + ')' },
                ...options.map(s => ({
                  value: s.key,
                  label: (account ? '' : s.account.name + ' · ') + s.sub.name + ' · ' + s.sub.id.slice(-6),
                })),
              ]}
            />
            <Space size={6}>
              <Switch size="small" aria-label={zh ? '含本月账单' : 'Include MTD Cost'}
                disabled={busy || !selection.length} checked={withCosts} onChange={setWithCosts} />
              <Typography.Text type="secondary">{zh ? '含本月账单' : 'Include MTD cost'}</Typography.Text>
            </Space>
            <Button type="primary" icon={<ReloadOutlined />} loading={busy}
              disabled={!selection.length} onClick={refresh}>
              {zh ? '一键刷新概览' : 'Refresh Overview'}
            </Button>
          </div>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {view.oldest
              ? (zh ? '实例缓存 ' : 'VM cache ') + view.covered + '/' + view.subscriptions + ' · ' + time(view.oldest)
              : zh ? '按需手动刷新，打开页面不自动请求 Azure API' : 'Manual refresh only. No automatic Azure queries.'}
          </Typography.Text>
        </div>
      </ProCard>
      {view.rows.length > view.subscriptions && (
        <Alert type="info" showIcon message={zh
          ? '部分账户可访问同一订阅。合计和资源列表按订阅去重，使用最近查询实例的账户。'
          : 'Shared subscriptions are counted once using the most recent VM snapshot.'} />
      )}
      {view.error && <Alert type="warning" showIcon message={zh
        ? '部分数据不完整或已变更。请检查标记的订阅，未确认的合计显示为 —。'
        : 'Some data is incomplete or out of date. Check the marked subscriptions. Unconfirmed totals show —.'} />}
      <Row gutter={[12, 12]} style={{ marginInline: 0 }}>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable onClick={onManage}>
            <Statistic title={zh ? '所选 Azure 账户' : 'Azure accounts'} value={count}
              prefix={<UserOutlined style={{ color: '#1677ff' }} />} />
            <Typography.Text type="secondary">{view.subscriptions}{zh ? ' 个订阅' :
              view.subscriptions === 1 ? ' subscription' : ' subscriptions'}</Typography.Text>
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable={!!target} onClick={target && (() => go(target, 'vm'))}>
            <Statistic title={zh ? '运行中实例（全部区域）' : 'Running VMs (all regions)'}
              value={view.running ?? '—'} prefix={<CloudServerOutlined />} />
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable={!!target} onClick={target && (() => go(target, 'idle'))}>
            <Statistic title={zh ? '闲置收费资源' : 'Idle paid resources'} value={view.idleCount ?? '—'}
              prefix={view.idle.length ? <AlertOutlined style={{ color: '#fa541c' }} /> : <SafetyCertificateOutlined />} />
            {!!view.idle.length && <Typography.Text type="secondary">
              {loading ? (zh ? '正在更新报价…' : 'Updating prices…')
                : view.monthly == null ? (zh ? '报价不完整' : 'Partial pricing')
                : '≈ ' + money(view.monthly, 'USD', 2) + (zh ? '/月' : '/mo')}
            </Typography.Text>}
          </ProCard>
        </Col>
        <Col xs={12} md={6}>
          <ProCard bordered size="small" hoverable={!!target} onClick={target && (() => go(target, 'cost'))}>
            <Statistic title={showCosts ? (zh ? '本月消费' : 'MTD spend') : (zh ? '预计赠金余额' : 'Estimated credits')}
              value={showCosts
                ? view.billed === view.subscriptions ? formatAmounts(view.costs) : '—'
                : formatAmounts(view.credits)}
              prefix={<DollarOutlined />} />
            {showCosts && view.billed < view.subscriptions && (
              <Typography.Text type="secondary">{zh ? '已有账单 ' : 'Bills '}{view.billed}/{view.subscriptions}</Typography.Text>
            )}
            {view.credited > 0 && <div><Typography.Text type="secondary">
              {showCosts && (zh ? '赠金预估 ' : 'Est. credits ') + formatAmounts(view.credits) + ' · '}
              {view.credited}{zh ? ' 个学生订阅' : view.credited === 1 ? ' student plan' : ' student plans'}
            </Typography.Text></div>}
          </ProCard>
        </Col>
      </Row>

      {!!view.idle.length && (
        <ProCard bordered headerBordered size="small" title={<Space>
          <AlertOutlined style={{ color: '#fa541c' }} />
          {zh ? '发现 ' + view.idle.length + ' 项闲置收费资源'
            : view.idle.length === 1 ? '1 idle paid resource' : view.idle.length + ' idle paid resources'}
        </Space>}>
          <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={zh
            ? '参考月费按公开零售价估算，未扣除免费额度和赠金。请先核对用途，再前往费用优化处理。'
            : 'Retail estimates exclude allowances and credits. Verify usage before cleanup.'} />
          <ReportTable compactAt={870} dataSource={view.idle} pagination={pagination}
            rowKey={r => r.source.key + ':' + r.candidate.item.id}
            columns={[
              { title: zh ? '类型' : 'Type', render: (_, r) => <Tag color="orange">{idleLabels[r.candidate.kind]}</Tag> },
              { title: zh ? '账户 / 订阅' : 'Account / Subscription', render: (_, r) => <Identity source={r.source} /> },
              { title: zh ? '资源 / 资源组' : 'Resource / Group', render: (_, { candidate: c }) => (
                <>{c.item.name}<div><Typography.Text type="secondary">{c.item.group}
                  {c.kind === 'ip' && ' · ' + c.item.address}</Typography.Text></div></>
              ) },
              { title: zh ? '区域' : 'Region', render: (_, r) => regionName(r.candidate.item.region, zh) },
              { title: zh ? '参考月费' : 'Retail / mo', width: 110,
                render: (_, r) => r.monthly == null ? '—' : money(r.monthly, 'USD', 2) },
              { title: zh ? '操作' : 'Action', actions: true, width: 104,
                render: (_, r) => <Button type="link" size="small" onClick={() => go(r.source, 'idle')}>
                  {zh ? '费用优化' : 'Optimize'}</Button> },
            ]}
          />
        </ProCard>
      )}

      <ProCard bordered headerBordered size="small"
        title={<Space><ThunderboltOutlined style={{ color: '#faad14' }} />
          {zh ? '多账户资产与赠金概览' : 'Accounts & Assets Overview'}</Space>}
        extra={<Button size="small" onClick={onManage}>{zh ? '管理账户' : 'Manage Accounts'}</Button>}>
        <ReportTable<OverviewRow> compactAt={1120} dataSource={view.rows}
          pagination={pagination} rowKey={r => r.source.key}
          locale={{ emptyText: zh ? '暂无可用订阅，请在账户管理中添加或验证 Azure 账户' : 'Add or verify an Azure account to see subscriptions.' }}
          columns={[
            { title: zh ? '账户 / 订阅' : 'Account / Subscription', render: (_, r) => (
              <>
                <Identity source={r.source} />
                <Tooltip title={r.times.map((t, i) => <div key={i}>{labels[i]} · {t ? time(t) : '—'}</div>)}>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    {r.times[0] ? time(r.times[0]) : zh ? '未查询实例' : 'VMs not queried'}
                  </Typography.Text>
                </Tooltip>
                {r.busy ? <Tag color="processing">{zh ? '更新中' : 'Updating'}</Tag>
                  : r.error || r.old ? <Tag color="orange">{r.error ? (zh ? '需更新' : 'Check data')
                    : zh ? '超过 24 小时' : 'Over 24h old'}</Tag> : null}
              </>
            ) },
            { title: zh ? '订阅类型' : 'Plan', width: 132, render: (_, r) => r.kind
              ? <SubscriptionTag zh={zh} mode="cached" scope={r.source.scope} /> : '—' },
            { title: zh ? '虚拟机' : 'VMs', width: 124, render: (_, r) => r.running == null ? '—' : (
              <Space size={2} wrap>
                <Tag color="green">{r.running}{zh ? ' 运行' : ' running'}</Tag>
                <Typography.Text type="secondary">{zh ? '共 ' : 'Total '}{r.machines?.length}</Typography.Text>
              </Space>
            ) },
            { title: zh ? '闲置' : 'Idle', width: 65, render: (_, r) => r.idleCount
              ? <Tag color="orange">{r.idleCount}</Tag> : r.idleCount ?? '—' },
            { title: zh ? '赠金余额' : 'Credits', width: 130,
              render: (_, r) => r.credit ? estimate + money(r.credit.amount, r.credit.currency) : '—' },
            { title: zh ? '免费服务到期' : 'Free services end', width: 125,
              render: (_, r) => r.freeEnd ? dayjs(r.freeEnd).format('YYYY-MM-DD') : '—' },
            ...(showCosts ? [{ title: zh ? '本月账单' : 'MTD cost', width: 112,
              render: (_: unknown, r: OverviewRow) => formatAmounts(r.amounts) }] : []),
            { title: zh ? '快捷进入' : 'Quick Jump', actions: true, width: zh ? 226 : 252, render: (_, r) => (
              <Space size={0} wrap>
                {(['vm', 'ip', 'cost', 'idle'] as const).map((tab, index) => (
                  <Button size="small" type="link" key={tab} onClick={() => go(r.source, tab)}>
                    {(zh ? ['实例', '公网 IP', '费用', '优化'] : ['VMs', 'IPs', 'Costs', 'Optimize'])[index]}
                  </Button>
                ))}
              </Space>
            ) },
          ]}
        />
      </ProCard>
      <ProCard bordered headerBordered size="small" title={<Space>
        <CloudServerOutlined style={{ color: '#1677ff' }} />
        {zh ? '全部区域虚拟机' : 'VMs across all regions'}
        {view.machines.length > 0 && '(' + view.machines.length + ')'}
      </Space>}>
        <ReportTable compactAt={1060} rowKey={r => r.source.key + ':' + r.vm.id}
          pagination={pagination} dataSource={view.machines} locale={{ emptyText: view.running == null
            ? (zh ? '暂无完整实例数据，请点击「一键刷新概览」' : 'Refresh the overview to load VM data.')
            : (zh ? '所选订阅暂无虚拟机' : 'No VMs in this selection') }}
          columns={[
            { title: zh ? '账户 / 订阅' : 'Account / Subscription', render: (_, r) => <Identity source={r.source} /> },
            { title: zh ? '实例 / 资源组' : 'VM / Group', render: (_, { vm }) => (
              <>{vm.name}<div><Typography.Text type="secondary">{vm.group}</Typography.Text></div></>
            ) },
            { title: zh ? '区域' : 'Region', render: (_, r) => regionName(r.vm.region, zh) },
            { title: zh ? '状态' : 'State', width: 125, render: (_, r) => <InstanceStatus state={r.vm.state} zh={zh} azure /> },
            { title: zh ? '规格 / 系统' : 'Size / OS', render: (_, { vm }) => (
              <>{sizeName(vm.size, zh)}<div><Typography.Text type="secondary">{vm.os}{vm.spot && ' · Spot'}</Typography.Text></div></>
            ) },
            { title: zh ? '公网 IP' : 'Public IP', width: 173,
              render: (_, r) => <Addresses ips={r.vm.public_ips ?? []} /> },
            { title: zh ? '流量 (30天)' : 'Traffic (30d)', width: 108,
              render: (_, r) => <TrafficCell vm={r.vm} zh={zh} azure /> },
            { title: zh ? '操作' : 'Action', width: 90, actions: true,
              render: (_, r) => <Button type="link" size="small" onClick={() => go(r.source, 'vm')}>
                {zh ? '管理' : 'Manage'}</Button> },
          ]}
        />
      </ProCard>
    </Space>
  );
}
