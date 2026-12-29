import { useMemo, useState, useSyncExternalStore } from 'react';
import { ProCard } from '@ant-design/pro-components';
import {
  Button,
  Col,
  Input,
  Row,
  Select,
  Space,
  Statistic,
  Empty,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { ReportTable } from './ReportTable';
import { byAccount, scopeOverview } from './overviewData';
import { SearchOutlined } from '@ant-design/icons';
import { inventory, quotaCache, type AzureAccount, type Scope } from '../azure';
import type { AccountSummary, OverviewSummaryResponse } from '../types';
import { type Grant, grantStatus, money, summarize } from './azure/costSummary';
import { typeExpired } from './azure/quotaCache';
import { candidates, spikes } from './azure/optimization';

export type CloudProps = {
  azureAccounts: AzureAccount[];
  onAzure: (id: string, subscription: string, tab: 'vm' | 'cost' | 'idle') => void;
};
type Props = CloudProps & {
  staleAws: Set<string>;
  zh: boolean;
  accounts: AccountSummary[];
  data: OverviewSummaryResponse | null;
  onAws: (target: 'ec2' | 'lightsail' | 'costexplorer', id: string) => void;
  showAws: () => void;
  onManage: (tab?: 'aws' | 'azure') => void;
};
type Item = {
  id: string;
  cloud: 'AWS' | 'Azure';
  name: string;
  detail: string;
  searchText: string;
  running?: number;
  idle?: number;
  credits?: string;
  grant?: Grant;
  costs: Map<string, number>;
  dates: (number | undefined)[];
  error?: boolean;
  alerts?: string[];
  resources: string[];
  actions: React.ReactNode;
};
function watch(scope: Scope, month: string) {
  const { vm, ip, idle } = inventory.forScope(scope);
  const cache = quotaCache.forScope(scope);
  const costs = cache.costs(month, false);
  return { vm, ip, idle, costs, plan: cache.subscriptionType };
}
function totals(rows: Item[]) {
  const costs = new Map<string, number>();
  for (const row of rows)
    for (const [currency, amount] of row.costs)
      costs.set(currency, (costs.get(currency) ?? 0) + amount);
  const sum = (key: 'running' | 'idle') => {
    const counted = rows.filter((r) => r[key] !== undefined);
    return {
      count: counted.length,
      value: counted.length ? counted.reduce((a, r) => a + r[key]!, 0) : '—',
    };
  };
  return {
    running: sum('running'),
    idle: sum('idle'),
    costs,
    count: rows.filter((r) => r.costs.size > 0).length,
  };
}
function formatCosts(costs: Map<string, number>) {
  return [...costs].map(([currency, amount]) => money(amount, currency)).join(' · ') || '—';
}
export function CloudOverview({
  accounts,
  staleAws,
  azureAccounts,
  data,
  zh,
  onAzure,
  onAws,
  showAws,
  onManage,
}: Props) {
  const [platform, setPlatform] = useState('all');
  const [search, setSearch] = useState('');
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const sources = useMemo(
    () =>
      azureAccounts.flatMap((account) =>
        account.subscriptions.map((sub) => ({
          account,
          sub,
          lists: watch({ account_id: account.id, subscription: sub.id }, month),
        }))
      ),
    [azureAccounts, month]
  );
  // Subscribe once per scope. React checks for a change during mount, so
  // an unchanged inventory doesn't need a second initial render.
  const observer = useMemo(() => {
    const lists = sources.flatMap(source => Object.values(source.lists));
    let previous = lists.map(list => list.get());
    return {
      subscribe(notify: () => void) {
        const stops = lists.map(list => list.subscribe(notify));
        return () => stops.forEach(stop => stop());
      },
      get() {
        if (lists.some((list, index) => previous[index] !== list.get())) {
          previous = lists.map(list => list.get());
        }
        return previous;
      },
    };
  }, [sources]);
  const snapshots = useSyncExternalStore(observer.subscribe, observer.get);
  const aws = useMemo(() => {
    const scoped = scopeOverview(accounts, data, staleAws, 'all', month);
    const cachedById = new Map(data?.accounts.map(row => [row.account_id, row]));
    const instancesById = byAccount(scoped.instances);
    const idleById = byAccount(scoped.idle);
    return scoped.rows.map<Item>((snapshot, index) => {
      const account = accounts[index];
      const cached = cachedById.get(account.id);
      const stale = staleAws.has(account.id) || (!!cached && cached.region !== account.default_region);
      const stamp = cached && !stale && data?.fetched_at ? Date.parse(data.fetched_at) : undefined;
      const credits = snapshot.remaining_credits_usd;
      const cost = snapshot.mtd_cost_usd;
      const instances = instancesById.get(account.id) ?? [];
      const idle = idleById.get(account.id) ?? [];
      return {
        cloud: 'AWS',
        id: 'aws:' + account.id,
        name: account.name,
        detail: [account.default_region, account.account_id].filter(Boolean).join(' · '),
        searchText: account.note ?? '',
        costs: new Map(typeof cost === 'number' ? [['USD', cost]] : []),
        running: snapshot?.inventory_complete
          ? snapshot.ec2_running! + snapshot.lightsail_running!
          : undefined,
        idle: snapshot?.idle_complete ? idle.length : undefined,
        credits: typeof credits === 'number' ? money(credits, 'USD') : undefined,
        dates: [stamp, stamp, typeof cost === 'number' ? stamp : undefined],
        error:
          stale ||
          (!!cached && (!snapshot.inventory_complete || !snapshot.idle_complete ||
            !!snapshot.error || (!!data?.include_cost && typeof cost !== 'number'))),
        resources: snapshot
          ? [
              ...instances.map((i) =>
                [i.name, i.id, i.public_ip, i.region, i.spec].filter(Boolean).join(' · ')
              ),
              ...idle.map((i) => [i.label, i.resource_id, i.region].join(' · ')),
            ]
          : [],
        actions: (
          <Space size={0} wrap>
            {(['ec2', 'lightsail', 'costexplorer'] as const).map((key, i) => (
              <Button key={key} size="small" type="link" onClick={() => onAws(key, account.id)}>
                {['EC2', 'Lightsail', zh ? '费用' : 'Costs'][i]}
              </Button>
            ))}
          </Space>
        ),
      };
    });
  }, [accounts, data, staleAws, month, zh, onAws]);
  const azure = useMemo(() => sources.map<Item>(({ account, sub, lists }) => {
    const vm = lists.vm.get(),
      ip = lists.ip.get(),
      idle = lists.idle.get(),
      costs = lists.costs.get();
    const scan = !idle.stale && !idle.error ? idle.data : undefined;
    const machines = !vm.stale && !vm.error && !vm.data?.partial ? vm.data?.vms : undefined;
    const useScan =
      scan &&
      !scan.errors.vm &&
      !scan.errors.power &&
      !scan.errors.unknown &&
      (!machines || (idle.updatedAt ?? 0) > (vm.updatedAt ?? 0));
    const vms = useScan ? scan.machines : machines;
    const items = scan ? candidates(scan) : [];
    const incomplete = scan && Object.keys(scan.errors).length > 0;
    const report = costs.data;
    const values = new Map<string, number>();
    if (report) {
      const summary = summarize(report);
      for (const currency of summary.currencies) {
        const amount = currency === summary.currency ? summary.total : summarize(report, currency).total;
        if (amount !== null) values.set(currency, amount);
      }
    }
    const grant = (lists.plan.get().data?.kind ?? report?.kind) === 'student' ? report?.grant : undefined;
    const addresses = !ip.stale && !ip.error ? (ip.data ?? []) : [];
    return {
      id: 'azure:' + account.id + ':' + sub.id,
      name: account.name,
      cloud: 'Azure',
      detail: sub.name + ' · ' + sub.id.slice(-6),
      searchText: sub.id,
      running:
        vms && !vms.some((v) => !v.state || v.state === 'unknown')
          ? vms.filter((v) => v.state === 'running').length
          : undefined,
      idle: scan && !incomplete ? items.length : undefined,
      grant: grant ?? undefined,
      costs: values,
      alerts:
        report && !costs.error && !typeExpired(costs.updatedAt)
          ? spikes(report).map(
              (a) => a.date + ' · ' + a.source.meter + ' · ' + money(a.total, a.currency)
            )
          : [],
      error: !!(
        vm.error ||
        (vm.stale && vm.data) ||
        vm.data?.partial ||
        idle.error ||
        incomplete ||
        costs.error ||
        (idle.stale && idle.data)
      ),
      dates: [
        useScan ? idle.updatedAt : machines ? vm.updatedAt : undefined,
        scan ? idle.updatedAt : undefined,
        costs.updatedAt,
      ],
      resources: [
        ...(vms ?? []).map((v) =>
          [
            v.name,
            v.group,
            v.region,
            v.size,
            ...('public_ips' in v && Array.isArray(v.public_ips) ? v.public_ips : []),
          ].join(' · ')
        ),
        ...addresses.map((i) => [i.name, i.address, i.group, i.region].join(' · ')),
        ...items
          .filter((r) => r.kind !== 'vm')
          .map((r) =>
            [
              r.item.name,
              r.item.group,
              r.item.region,
              r.kind === 'ip' ? r.item.address : r.item.sku,
            ].join(' · ')
          ),
      ],
      actions: (
        <Space size={0} wrap>
          {(['vm', 'cost', 'idle'] as const).map((key, i) => (
            <Button
              key={key}
              size="small"
              type="link"
              onClick={() => onAzure(account.id, sub.id, key)}
            >
              {(zh ? ['实例', '费用', '优化'] : ['VMs', 'Costs', 'Optimize'])[i]}
            </Button>
          ))}
        </Space>
      ),
    };
  }), [sources, snapshots, today, onAzure, zh]);
  const q = search.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(q);
  const rows = [...aws, ...azure].filter(
    (r) =>
      (platform === 'all' || platform === r.cloud) &&
      (!q || matches(r.name + ' ' + r.detail + ' ' + r.searchText) || r.resources.some(matches))
  );
  const sum = totals(rows);
  const count = (n: number) => (zh ? '数据覆盖 ' : 'Coverage ') + n + ' / ' + rows.length;
  const labels = zh ? ['实例', '闲置', '费用'] : ['Instances', 'Idle', 'Costs'];
  const date = (t?: number) => (t ? new Date(t).toLocaleString(zh ? 'zh-CN' : 'en-US') : '—');
  const info = [
    [
      zh ? '账户与订阅' : 'Accounts & subscriptions',
      rows.length,
      'AWS ' +
        rows.filter((r) => r.cloud === 'AWS').length +
        ' · Azure ' +
        rows.filter((r) => r.cloud === 'Azure').length,
    ],
    [zh ? '运行中实例' : 'Running instances', sum.running.value, count(sum.running.count)],
    [zh ? '闲置资源' : 'Idle resources', sum.idle.value, count(sum.idle.count)],
    [zh ? '本月费用' : 'Month to date', formatCosts(sum.costs), count(sum.count)],
  ];
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <Row gutter={[12, 12]} style={{ marginInline: 0 }}>
        {info.map(([label, value, extra]) => (
          <Col key={label} xs={12} lg={6}>
            <ProCard bordered size="small" style={{ height: '100%' }}>
              <Statistic
                title={label}
                value={value}
                formatter={() => value}
                valueStyle={{ fontSize: 21, overflowWrap: 'anywhere' }}
              />
              <Typography.Text type="secondary">{extra}</Typography.Text>
            </ProCard>
          </Col>
        ))}
      </Row>
      <ProCard bordered>
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <div className="manage-controls" style={{ marginBottom: 0 }}>
          <div className="manage-bar">
            <Select
              aria-label={zh ? '云平台' : 'Provider'}
              style={{ width: 135 }}
              value={platform}
              onChange={setPlatform}
              options={['all', 'AWS', 'Azure'].map((value) => ({
                value,
                label: value === 'all' ? (zh ? '全部云平台' : 'All providers') : value,
              }))}
            />
            <Input
              allowClear
              prefix={<SearchOutlined />}
              className="manage-search"
              aria-label={zh ? '搜索账户或资源' : 'Search accounts or resources'}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={
                zh
                  ? '搜索账户、订阅、资源名、区域或 IP'
                  : 'Account, subscription, resource, region or IP'
              }
            />
            <div className="manage-group">
            <Button onClick={showAws}>{zh ? '查看 AWS 详情' : 'AWS details'}</Button>
            <Button type="link" onClick={() => onManage(platform === 'Azure' ? 'azure' : 'aws')}>
              {zh ? '管理账户' : 'Manage accounts'}
            </Button>
            </div>
          </div>
          </div>
          <Typography.Text type="secondary">
            {zh
              ? '仅显示已有缓存。AWS 资源统计默认区域，费用需在 AWS 详情中手动勾选。Azure 按订阅统计全部区域，点击「费用」查询账单，点击「优化」扫描闲置资源。未查询或数据不全显示 —。'
              : 'Cached data only. AWS uses default regions and opt-in billing under AWS details. Azure spans each subscription. Open Costs or Optimize to query data. A dash indicates unknown coverage.'}
          </Typography.Text>
          <ReportTable<Item>
            compactAt={1000}
            locale={{
              emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={q || platform !== 'all'
                ? (zh ? '没有匹配的账户或资源' : 'No matching accounts or resources')
                : (zh ? '尚未添加云账户' : 'No cloud accounts yet')}>
                {q || platform !== 'all' ? (
                  <Button onClick={() => { setSearch(''); setPlatform('all'); }}>{zh ? '清除筛选' : 'Clear filters'}</Button>
                ) : <Button type="primary" onClick={() => onManage('aws')}>{zh ? '管理账户' : 'Manage accounts'}</Button>}
              </Empty>,
            }}
            size="small"
            dataSource={rows}
            rowKey="id"
            pagination={rows.length > 10 ? { pageSize: 10 } : false}
            columns={[
              {
                title: zh ? '账户 / 范围' : 'Account / Scope',
                width: 245,
                render: (_, r) => {
                  const hit = q && r.resources.find(matches);
                  return (
                    <>
                      <Tag color={r.cloud === 'AWS' ? 'orange' : 'blue'}>{r.cloud}</Tag>
                      <strong>{r.name}</strong>
                      <br />
                      <Typography.Text type="secondary">{r.detail}</Typography.Text>
                      {hit && (
                        <div>
                          <Typography.Text copyable>{hit}</Typography.Text>
                        </div>
                      )}
                    </>
                  );
                },
              },
              { title: zh ? '运行中' : 'Running', width: 87, render: (_, r) => r.running ?? '—' },
              {
                title: zh ? '闲置' : 'Idle',
                width: 72,
                render: (_, r) => (r.idle ? <Tag color="orange">{r.idle}</Tag> : (r.idle ?? '—')),
              },
              {
                title: zh ? '本月费用' : 'MTD',
                render: (_, r) => (
                  <>
                    {formatCosts(r.costs)}
                    {!!r.alerts?.length && !typeExpired(r.dates[2]) && (
                      <div>
                        <Tooltip title={r.alerts.join(' / ')}>
                          <Tag color="red">{zh ? '费用异常增长' : 'Cost spike'}</Tag>
                        </Tooltip>
                      </div>
                    )}
                  </>
                ),
              },
              {
                title: zh ? '赠金余额' : 'Credits',
                render: (_, r) => {
                  if (!r.grant) return r.credits ?? '—';
                  const { remaining } = grantStatus(r.grant);
                  return remaining === null ? '—' : (zh ? '预估 ' : 'Est. ') + money(remaining, r.grant.currency);
                },
              },
              {
                title: zh ? '缓存时间' : 'Cached',
                width: 213,
                render: (_, r) => {
                  const dated = r.dates.flatMap((t, i) => (t ? [{ t, label: labels[i] }] : []));
                  return (
                    <>
                      {dated.length
                        ? dated.map(({ t, label }) => (
                            <div key={label} style={{ fontSize: 12 }}>
                              <Typography.Text type={typeExpired(t) ? 'warning' : 'secondary'}>
                                {label} · {date(t)}
                                {typeExpired(t) && (zh ? ' · 超过 24 小时' : ' · Over 24h old')}
                              </Typography.Text>
                            </div>
                          ))
                        : '—'}
                      {r.error && (
                        <div>
                          <Tag color="orange">{zh ? '需更新' : 'Check data'}</Tag>
                        </div>
                      )}
                    </>
                  );
                },
              },
              { title: zh ? '操作' : 'Actions', actions: true, width: 198, render: (_, r) => r.actions },
            ]}
          />
        </Space>
      </ProCard>
    </Space>
  );
}
