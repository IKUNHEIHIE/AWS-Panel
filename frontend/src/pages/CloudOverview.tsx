import { useMemo, useRef, useState } from 'react';
import { ProCard } from '@ant-design/pro-components';
import {
  Button, Empty, Input, Select, Space, Statistic, Tag, Tooltip, Typography, theme,
} from 'antd';
import {
  ClockCircleOutlined, CloudOutlined, PauseCircleOutlined, RightOutlined,
  RiseOutlined, SearchOutlined,
} from '@ant-design/icons';
import { ReportTable } from './ReportTable';
import type { AzureAccount } from '../azure';
import type { AccountSummary, OverviewSummaryResponse, RegionInfo } from '../types';
import { useAzureSources } from './azure/useAzureSources';
import { formatAmounts } from './azure/overview';
import { shortRegionName } from './azure/regions';
import { typeExpired } from './azure/quotaCache';
import {
  awsItems, azureItems, cloudNotices, filterAccounts, providerTotals,
  type CloudItem, type Notice, type Provider,
} from './cloudOverviewData';
import './cloudOverview.css';

export type CloudProps = {
  azureAccounts: AzureAccount[];
  onAzure: (id: string, subscription: string, tab: 'vm' | 'ip' | 'cost' | 'idle') => void;
};
type Props = CloudProps & {
  staleAws: Set<string>;
  zh: boolean;
  regions: RegionInfo[];
  accounts: AccountSummary[];
  data: OverviewSummaryResponse | null;
  onAws: (target: 'ec2' | 'lightsail' | 'costexplorer', id: string) => void;
  showOverview: (tab: 'aws' | 'azure') => void;
  onManage: (tab?: 'aws' | 'azure') => void;
};

function ProviderCard({ cloud, rows, zh, regions, active, onDetails }: {
  cloud: Provider;
  rows: CloudItem[];
  zh: boolean;
  regions: RegionInfo[];
  active: boolean;
  onDetails: () => void;
}) {
  const { token } = theme.useToken();
  const aws = cloud === 'AWS';
  const color = aws ? token.orange : token.blue;
  const sum = useMemo(() => providerTotals(rows), [rows]);
  const scope = zh ? (aws ? '个账户' : '个订阅')
    : (aws ? 'account' : 'subscription') + (sum.total === 1 ? '' : 's');
  const metrics = [
    { title: zh ? '运行中' : 'Running', ...sum.running },
    { title: zh ? '闲置资源' : 'Idle resources', ...sum.idle },
    { title: zh ? '本月已查费用' : 'MTD costs', value: formatAmounts(sum.costs), count: sum.billed, billing: true },
  ];
  const regionLabel = (code: string) => {
    if (!aws) return shortRegionName(code, zh);
    const info = regions.find(r => r.code === code);
    return (zh ? info?.name_zh : info?.name_en) || code;
  };
  const location = ([code, n]: [string, number]) => (
    <span key={code} title={code}>{regionLabel(code)} <strong>{n}{zh && ' 台'}</strong></span>
  );
  return (
    <ProCard bordered size="small" bodyStyle={{ padding: 0 }}>
      <div className="cloud-heading" style={{
        background: 'linear-gradient(100deg, ' + (aws ? token.orange1 : token.blue1) + ', transparent)',
      }}>
        <Space wrap size={8}>
          <CloudOutlined style={{ fontSize: 22, color }} />
          <Typography.Text strong style={{ fontSize: 17 }}>{cloud}</Typography.Text>
          <Typography.Text type="secondary">{sum.total} {scope}</Typography.Text>
        </Space>
        <Button type="link" size="small" aria-pressed={active}
          aria-label={cloud + (zh ? ' 查看明细' : ' View details')} onClick={onDetails}>
          {active ? (zh ? '显示全部' : 'Show all') : (zh ? '查看明细' : 'View details')}
          <RightOutlined />
        </Button>
      </div>
      <div className="cloud-metrics">
        {metrics.map(({ title, count, value, billing }) => (
          <div key={title}>
            <Statistic title={title} value={value ?? '—'} />
            {sum.total > 0 && (count < sum.total || billing) && (
              <Typography.Text type="secondary">
                {zh ? '已查 ' : 'Coverage '}{count} / {sum.total}
              </Typography.Text>
            )}
          </div>
        ))}
      </div>
      <div className="cloud-regions" style={{ borderColor: token.colorSplit, color: token.colorTextSecondary }}>
        {sum.regions.length ? <>
          {sum.regions.slice(0, 3).map(location)}
          {sum.regions.length > 3 && (
            <Tooltip title={<Space direction="vertical" size={0}>{sum.regions.slice(3).map(location)}</Space>}>
              <Button type="link" size="small">+{sum.regions.length - 3} {zh ? '个区域' : 'regions'}</Button>
            </Tooltip>
          )}
        </> : !sum.total
          ? (aws ? (zh ? '尚未添加 AWS 账户' : 'No AWS accounts') : (zh ? '尚无 Azure 订阅' : 'No Azure subscriptions'))
          : sum.running.count < sum.total
            ? (zh ? '实例数据不全，请在对应总览刷新' : 'Incomplete inventory. Refresh in the provider overview.')
            : (zh ? '暂无运行中实例' : 'No running instances')}
      </div>
    </ProCard>
  );
}

function NoticeBar({ notices, zh, active, onSelect }: {
  notices: ReturnType<typeof cloudNotices>;
  zh: boolean;
  active?: Notice;
  onSelect: (key: Notice) => void;
}) {
  const { token } = theme.useToken();
  const { spike, expiry, idle } = notices;
  const idleCount = idle.reduce((n, r) => n + r.idle!, 0);
  const first = (items: CloudItem[]) => items.length === 1
    ? items[0].cloud + ' · ' + items[0].name
    : items.length + (zh ? ' 个账户或订阅' : ' accounts or subscriptions');
  const balance = expiry.length === 1 && expiry[0].credits
    ? ' · ' + (expiry[0].cloud === 'Azure' ? (zh ? '预估 ' : 'Est. ') : '') + expiry[0].credits
    : '';
  const days = expiry[0]?.expiresIn;
  const noticesUI = [
    { key: 'spike', icon: <RiseOutlined />, color: token.colorError,
      title: zh ? '费用异常增长' : 'Cost spike', detail: first(spike) },
    { key: 'expiry', icon: <ClockCircleOutlined />, color: token.colorWarning,
      title: (expiry.length > 1 ? (zh ? '最早' : 'Earliest ') : '') +
        (zh ? '赠金 ' + days + ' 天后到期' : 'Credits expire in ' + days + 'd'),
      detail: first(expiry) + balance },
    { key: 'idle', icon: <PauseCircleOutlined />, color: token.colorTextSecondary,
      title: zh ? idleCount + ' 项闲置资源' : idleCount + (idleCount === 1 ? ' idle resource' : ' idle resources'),
      detail: first(idle) },
  ] as const;
  return (
    <ProCard bordered size="small">
      <div className="cloud-notices">
        <Typography.Text strong>{zh ? '需要关注' : 'Needs attention'}</Typography.Text>
        {noticesUI.filter(n => notices[n.key].length).map(n => (
          <Button key={n.key} type={active === n.key ? 'primary' : 'text'} ghost={active === n.key}
            aria-pressed={active === n.key} onClick={() => onSelect(n.key)}>
            <span className="cloud-symbol" style={{ color: n.color }}>{n.icon}</span>
            <span className="cloud-message">
              <strong>{n.title}</strong>
              <Typography.Text type="secondary" ellipsis={{ tooltip: n.detail }}>{n.detail}</Typography.Text>
            </span>
            <RightOutlined style={{ color: token.colorTextTertiary }} />
          </Button>
        ))}
        {!spike.length && !expiry.length && !idle.length && (
          <Typography.Text type="secondary">{zh ? '当前缓存中暂无提醒' : 'No alerts in cached data'}</Typography.Text>
        )}
      </div>
    </ProCard>
  );
}

export function CloudOverview({
  accounts, staleAws, azureAccounts, data, zh, regions, onAzure, onAws, showOverview, onManage,
}: Props) {
  const [platform, setPlatform] = useState<Provider | 'all'>('all');
  const [search, setSearch] = useState('');
  const [notice, setNotice] = useState<Notice>();
  const details = useRef<HTMLDivElement>(null);
  const today = new Date().toISOString().slice(0, 10);
  const month = today.slice(0, 7);
  const { sources, snapshots } = useAzureSources(azureAccounts, month);
  const aws = useMemo(() => awsItems(accounts, data, staleAws, month), [accounts, data, staleAws, today]);
  const azure = useMemo(() => azureItems(sources), [sources, snapshots, today]);
  const notices = cloudNotices([...aws, ...azure.counted]);
  const q = search.trim().toLowerCase();
  const rows = filterAccounts(notice ? notices[notice] : [...aws, ...azure.items], platform, q);
  const filtered = !!(q || notice || platform !== 'all');
  const clear = () => { setSearch(''); setPlatform('all'); setNotice(undefined); };
  const reveal = () => {
    const bar = details.current;
    if (bar && bar.getBoundingClientRect().bottom > window.innerHeight - 160) {
      bar.scrollIntoView({ block: 'start' });
    }
  };
  const labels = zh ? ['实例', '闲置', '费用'] : ['Instances', 'Idle', 'Costs'];
  const date = (t: number) => new Date(t).toLocaleString(zh ? 'zh-CN' : 'en-US');
  const noticeNames = zh
    ? { spike: '费用异常增长', expiry: '赠金即将到期', idle: '闲置资源' }
    : { spike: 'Cost spike', expiry: 'Expiring credits', idle: 'Idle resources' };
  return (
    <Space direction="vertical" size="middle" className="cloud-overview">
      <div className="cloud-pair">
        {(['AWS', 'Azure'] as const).map(cloud => (
          <ProviderCard key={cloud} cloud={cloud} rows={cloud === 'AWS' ? aws : azure.counted}
            zh={zh} regions={regions} active={platform === cloud}
            onDetails={() => {
              clear();
              if (platform !== cloud) setPlatform(cloud);
              reveal();
            }} />
        ))}
      </div>
      <NoticeBar notices={notices} zh={zh} active={notice} onSelect={key => {
        clear();
        if (notice !== key) setNotice(key);
        reveal();
      }} />
      <ProCard bordered>
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <div className="manage-controls" style={{ marginBottom: 0, scrollMarginTop: 80 }} ref={details}>
            <div className="manage-bar">
              <Space wrap>
                <Typography.Text strong aria-live="polite">
                  {zh ? '账户明细' : 'Account details'} ({rows.length})
                </Typography.Text>
                {notice && <Tag color="blue" closable onClose={() => setNotice(undefined)}>{noticeNames[notice]}</Tag>}
              </Space>
              <Select
                aria-label={zh ? '云平台' : 'Provider'}
                style={{ width: 135 }}
                value={platform}
                onChange={(value) => { setPlatform(value); setNotice(undefined); }}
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
                {platform !== 'Azure' && <Button onClick={() => showOverview('aws')}>{zh ? 'AWS 总览' : 'AWS overview'}</Button>}
                {platform !== 'AWS' && <Button onClick={() => showOverview('azure')}>{zh ? 'Azure 总览' : 'Azure overview'}</Button>}
                <Button type="link" onClick={() => onManage(platform === 'Azure' ? 'azure' : 'aws')}>
                  {zh ? '管理账户' : 'Manage accounts'}
                </Button>
              </div>
            </div>
          </div>
          <Typography.Text type="secondary">
            {zh
              ? '仅读取缓存。AWS 统计默认区域，Azure 统计全部区域。可在各平台总览手动刷新并选查账单。未查项显示 —。'
              : 'Cached data · AWS default regions and all Azure regions. Refresh in each overview with optional billing. Missing values show —.'}
          </Typography.Text>
          <ReportTable<CloudItem>
            compactAt={1000}
            locale={{
              emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={filtered
                ? (zh ? '没有匹配的账户或资源' : 'No matching accounts or resources')
                : (zh ? '尚未添加云账户' : 'No cloud accounts yet')}>
                {filtered ? (
                  <Button onClick={clear}>{zh ? '清除筛选' : 'Clear filters'}</Button>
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
                  const hit = q && r.resources.find(value => value.toLowerCase().includes(q));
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
                    {formatAmounts(r.costs)}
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
                  return <>
                    {r.credits ? (r.cloud === 'Azure' ? (zh ? '预估 ' : 'Est. ') : '') + r.credits : '—'}
                    {r.expiresIn != null && <div><Tag color="orange">
                      {zh ? r.expiresIn + ' 天后到期' : 'Expires in ' + r.expiresIn + 'd'}
                    </Tag></div>}
                  </>;
                },
              },
              {
                title: zh ? '缓存时间' : 'Cached',
                width: 213,
                render: (_, r) => {
                  const times = new Map<number, string[]>();
                  r.dates.forEach((t, i) => {
                    if (!t) return;
                    const second = Math.floor(t / 1000) * 1000;
                    times.set(second, [...(times.get(second) ?? []), labels[i]]);
                  });
                  return (
                    <>
                      {times.size
                        ? [...times].map(([t, fields]) => (
                            <div key={t} style={{ fontSize: 12 }}>
                              <Typography.Text type={typeExpired(t) ? 'warning' : 'secondary'}>
                                {fields.length < labels.length && fields.join(' / ') + ' · '}{date(t)}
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
              {
                title: zh ? '操作' : 'Actions', actions: true, width: 198,
                render: (_, r) => (
                  <Space size={0} wrap>
                    {r.cloud === 'AWS'
                      ? (['ec2', 'lightsail', 'costexplorer'] as const).map((key, i) => (
                        <Button key={key} size="small" type="link" onClick={() => onAws(key, r.account)}>
                          {['EC2', 'Lightsail', zh ? '费用' : 'Costs'][i]}
                        </Button>
                      ))
                      : (['vm', 'cost', 'idle'] as const).map((key, i) => (
                        <Button key={key} size="small" type="link" onClick={() => onAzure(r.account, r.subscription!, key)}>
                          {(zh ? ['实例', '费用', '优化'] : ['VMs', 'Costs', 'Optimize'])[i]}
                        </Button>
                      ))}
                  </Space>
                ),
              },
            ]}
          />
        </Space>
      </ProCard>
    </Space>
  );
}
