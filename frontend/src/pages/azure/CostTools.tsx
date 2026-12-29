import { useEffect, useState, useSyncExternalStore } from 'react';
import { ProCard } from '@ant-design/pro-components';
import { ReloadOutlined, ScanOutlined } from '@ant-design/icons';
import { Alert, Button, Empty, Input, Modal, Space, Tag, Typography } from 'antd';
import { azure, inventory, quotaCache, type Scope } from '../../azure';
import { ReportTable } from '../ReportTable';
import { LastQuery, QueryError } from '../instances/useInventory';
import { billingMonths, money, type CostReport } from './costSummary';
import { diskMeter, diskPrice, hourlyPrice, ipPrice, money as retail, monthly } from './cost';
import { useSheet } from './Estimate';
import { candidates, spikes, type Candidate } from './optimization';
import { useJobs } from './useJobs';

type Props = { zh: boolean; scope: Scope };
const full = { width: '100%' };
export function GrowthAlerts({ zh, report }: { zh: boolean; report: CostReport }) {
  return (
    <>
      {spikes(report).map(({ date, currency, total, average, source, days }) => (
        <Alert
          key={currency}
          type="warning"
          showIcon
          message={
            <strong>
              {zh ? '日费用异常增长' : 'Daily cost spike'} · {date} UTC · {money(total, currency)}
            </strong>
          }
          description={
            <>
              <div>
                {zh
                  ? '此前 7 天中有记录的 ' + days + ' 天日均 '
                  : 'Prior 7 days, average over ' + days + ' reported days '}
                {money(average, currency)} · {zh ? '增长最多' : 'Largest increase'} {source.service}{' '}
                / {source.meter} (+{money(source.increase, currency)})
              </div>
              {zh
                ? '最近一个已结束且有账单的日期，费用至少翻倍，且增加 ≥ 0.10 ' + currency + '。'
                : 'Latest closed date with charges, at least double the average and up ≥ 0.10 ' +
                  currency +
                  '.'}
            </>
          }
        />
      ))}
    </>
  );
}

export function FreeMeters({ scope, zh }: Props) {
  const month = billingMonths()[0];
  const entry = quotaCache.forScope(scope).freeUsage(month);
  const { data, error, loading, updatedAt } = useSyncExternalStore(entry.subscribe, entry.get);
  useEffect(() => {
    void entry.load();
  }, [entry]);
  return (
    <ProCard bordered>
      <Space direction="vertical" size="middle" style={full}>
        <Space wrap>
          <Typography.Text strong>
            {zh ? '免费服务已用量' : 'Free service usage'} · {month} UTC
          </Typography.Text>
          <LastQuery zh={zh} time={updatedAt} />
          <Button icon={<ReloadOutlined />} loading={loading} onClick={entry.refresh}>
            {zh ? '刷新用量' : 'Refresh usage'}
          </Button>
        </Space>
        <Typography.Text type="secondary">
          {zh
            ? '仅汇总本月用量明细中明确标注 Free 的虚拟机和磁盘。磁盘按原始计量单位累计，1 盘月表示一块盘使用一个月。数据可能延迟，剩余额度请在 Azure 门户核对。'
            : 'Only VM and disk meters marked Free this month. A disk-month represents one disk for a month. Records may lag. Check remaining benefits in Azure.'}
        </Typography.Text>
        {error && <QueryError error={error} hasData={!!data} zh={zh} />}
        {data?.through && (
          <Typography.Text>
            {zh ? '明细记录范围' : 'Record dates'}　{data.from} – {data.through} UTC
          </Typography.Text>
        )}
        {!!data?.skipped && (
          <Alert
            type="warning"
            showIcon
            message={
              zh
                ? '有 ' + data.skipped + ' 条明细缺少日期、计费项或用量信息，统计可能不完整。'
                : data.skipped + ' incomplete records were excluded.'
            }
          />
        )}
        <ReportTable
          compactAt={545}
          size="small"
          loading={loading}
          pagination={false}
          rowKey={(r) => JSON.stringify([r.kind, r.meter, r.unit])}
          dataSource={data?.rows ?? []}
          locale={{
            emptyText:
              loading || (!data && !error)
                ? zh
                  ? '正在查询用量…'
                  : 'Loading usage…'
                : error || data?.skipped
                  ? '—'
                  : zh
                    ? '暂无可识别的免费用量记录'
                    : 'No identifiable free records',
          }}
          columns={[
            {
              title: zh ? '类型' : 'Type',
              render: (_, r) => (
                <Tag color={r.kind === 'disk' ? 'cyan' : 'blue'}>
                  {r.kind === 'disk' ? (zh ? '托管磁盘' : 'Disk') : zh ? '虚拟机' : 'VM'}
                </Tag>
              ),
            },
            { title: zh ? '计费项' : 'Meter', dataIndex: 'meter' },
            {
              title: zh ? '已使用' : 'Used',
              align: 'right',
              render: (_, r) => (
                <strong>{r.quantity.toLocaleString('en-US', { maximumFractionDigits: 8 })}</strong>
              ),
            },
            {
              title: zh ? '计量单位' : 'Billing unit',
              dataIndex: 'unit',
              render: (v) =>
                zh && /^(1 *)?hours?$/i.test(v)
                  ? '小时'
                  : zh && /^(1 *)?\/? *months?$/i.test(v)
                    ? '盘月 (' + v + ')'
                    : v,
            },
          ]}
        />
      </Space>
    </ProCard>
  );
}

function Price({ scope, zh, row }: Props & { row: Candidate }) {
  const sheet = useSheet(scope, row.item.region, row.kind === 'vm' ? 'compute' : row.kind);
  if (!row.item.region) return <>—</>;
  if (row.kind === 'ip')
    return <>{retail(ipPrice(sheet, row.item.meter ? [row.item.meter] : null), zh)}</>;
  if (row.kind === 'vm')
    return (
      <>{retail(monthly(hourlyPrice(sheet, row.item.size, row.item.spot, row.item.os)), zh)}</>
    );
  const { sku, gb, tier } = row.item;
  const mismatch = tier && tier !== diskMeter(sku, gb)?.split(' ')[0];
  return <>{retail(mismatch ? null : diskPrice(sheet, sku, gb), zh)}</>;
}

export function IdleResources({ zh, scope }: Props) {
  const entry = inventory.forScope(scope).idle;
  const view = useSyncExternalStore(entry.subscribe, entry.get);
  const { data, loading, error, stale, updatedAt } = view;
  const jobs = useJobs(zh, scope, 'idle');
  const [selection, setSelection] = useState<{ row: Candidate; snapshot: typeof view }>();
  const [confirm, setConfirm] = useState('');
  const row = selection?.row;
  const blocked = jobs.active || stale || loading || !!error;
  const rows = data ? candidates(data) : [];
  const actions = zh
    ? { vm: '解除分配', ip: '释放地址', disk: '删除磁盘' }
    : { vm: 'Deallocate', ip: 'Release IP', disk: 'Delete disk' };
  const labels = zh
    ? { vm: '已关机，仍分配', ip: '未绑定 IPv4', disk: '未挂载磁盘' }
    : { vm: 'Stopped, allocated', ip: 'Unbound IPv4', disk: 'Unattached disk' };
  const warnings = zh
    ? {
        vm: '解除分配会释放计算资源。临时盘数据可能丢失，托管磁盘和公网 IP 仍可能收费。',
        ip: '释放后无法保证取回相同地址，请先检查 DNS 和白名单。',
        disk: '删除会永久丢失盘中数据。请先核实用途并自行备份。',
      }
    : {
        vm: 'Temporary storage may be lost. Disks and public IPs may still incur charges.',
        ip: 'The address may be lost permanently. Check DNS and allowlists first.',
        disk: 'Disk data will be permanently lost. Verify its purpose and back it up first.',
      };
  const issues = Object.entries(data?.errors ?? {}).map(
    ([k, v]) =>
      (({
        vm: zh ? '虚拟机' : 'VM',
        power: zh ? '电源状态' : 'Power',
        ip: 'IPv4',
        disk: zh ? '磁盘' : 'Disk',
        unknown: zh ? '状态未知的虚拟机数' : 'VMs with unknown state',
      })[k] ?? k) +
      ' · ' +
      v
  );
  const ready = !blocked && selection?.snapshot === view && !!row?.confirm &&
    (row.kind === 'ip' || row.confirm === confirm);
  function submit() {
    if (!ready || !row || entry.get() !== view) return;
    jobs.submit([
      {
        title: actions[row.kind] + ' · ' + row.item.name,
        impact: row.kind === 'disk' ? 'idle' : row.kind,
        run: (s) =>
          row.kind === 'ip'
            ? azure.releaseIp(s, row.item)
            : azure.cleanIdle(s, row.kind, row.item, confirm),
      },
    ]);
    entry.invalidate();
    setSelection(undefined);
  }
  return (
    <ProCard bordered>
      <Space direction="vertical" size="middle" style={full}>
        <Space wrap>
          <Typography.Text strong>{zh ? '闲置资源扫描' : 'Idle resources'}</Typography.Text>
          <LastQuery zh={zh} time={updatedAt} />
          <Button
            icon={<ScanOutlined />}
            type="primary"
            loading={loading}
            disabled={jobs.active}
            onClick={entry.refresh}
          >
            {data ? (zh ? '重新扫描' : 'Scan again') : zh ? '扫描当前订阅' : 'Scan subscription'}
          </Button>
        </Space>
        <Typography.Text type="secondary">
          {zh
            ? '只读扫描当前订阅的所有区域。关注关机后仍分配的虚拟机、未绑定的公网 IPv4 和未挂载的非共享托管磁盘。闲置资源可能仍有用途，请逐项核实。'
            : 'Read-only scan of this subscription across all regions. Check stopped allocated VMs, unbound public IPv4s and unattached non-shared disks. Review each resource before acting.'}
        </Typography.Text>
        {jobs.panel()}
        {error && <QueryError error={error} hasData={!!data} zh={zh} />}
        {data && stale && !loading && (
          <Alert
            showIcon
            type="warning"
            message={
              zh
                ? '资源状态可能已变更，请重新扫描后再操作。'
                : 'Resources may have changed. Scan again before taking action.'
            }
          />
        )}
        {!!issues.length && (
          <Alert
            showIcon
            type="warning"
            message={zh ? '扫描不完整，以下项目未能确认' : 'Incomplete scan. Unable to verify'}
            description={issues.join('　')}
          />
        )}
        {!data && !loading ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={
              error
                ? '—'
                : zh
                  ? '点击扫描查看可能持续计费的资源'
                  : 'Scan to review potentially billable resources'
            }
          />
        ) : (
          <>
            <Space wrap>
              {(['vm', 'ip', 'disk'] as const).map((k) => (
                <Tag key={k}>
                  {labels[k]} ·{' '}
                  {data &&
                  !stale &&
                  !error &&
                  !data.errors[k] &&
                  !(k === 'vm' && (data.errors.power || data.errors.unknown))
                    ? rows.filter((r) => r.kind === k).length
                    : '—'}
                </Tag>
              ))}
            </Space>
            <ReportTable<Candidate>
              compactAt={800}
              size="small"
              rowKey={(r) => r.item.id}
              dataSource={rows}
              loading={loading}
              pagination={rows.length > 10 ? { pageSize: 10 } : false}
              locale={{
                emptyText: loading
                  ? zh
                    ? '正在扫描当前订阅…'
                    : 'Scanning subscription…'
                  : issues.length || error || stale
                    ? '—'
                    : zh
                      ? '未发现符合条件的资源'
                      : 'No matching resources',
              }}
              columns={[
                {
                  title: zh ? '资源 / 资源组' : 'Resource / Group',
                  render: (_, r) => (
                    <>
                      <strong>{r.item.name}</strong>
                      <br />
                      <Typography.Text type="secondary">{r.item.group}</Typography.Text>
                    </>
                  ),
                },
                {
                  title: zh ? '状态' : 'State',
                  render: (_, r) => (
                    <>
                      <Tag color="orange">{labels[r.kind]}</Tag>
                      <br />
                      {r.kind === 'ip'
                        ? r.item.address
                        : r.kind === 'vm'
                          ? r.item.size
                          : r.item.sku + ' · ' + r.item.gb + ' GiB'}
                    </>
                  ),
                },
                { title: zh ? '区域' : 'Region', render: (_, r) => r.item.region },
                {
                  title: zh ? '参考月费' : 'Retail / mo',
                  render: (_, r) => <Price zh={zh} scope={scope} row={r} />,
                },
                {
                  title: zh ? '操作' : 'Action',
                  actions: true,
                  render: (_, r) => (
                    <Button
                      type="link"
                      danger={r.kind !== 'vm'}
                      disabled={blocked || !r.confirm}
                      onClick={() => {
                        setConfirm('');
                        setSelection({ row: r, snapshot: view });
                      }}
                    >
                      {actions[r.kind]}
                    </Button>
                  ),
                },
              ]}
            />
            <Typography.Text type="secondary">
              {zh
                ? '参考月费按区域公开零售价和每月 730 小时估算，虚拟机只计计算费用。未扣除免费用量、折扣和赠金，实际节省可能为零。'
                : 'Regional retail prices at 730 hours/month. VM prices cover compute only. Benefits and discounts may reduce savings to zero.'}
            </Typography.Text>
          </>
        )}
      </Space>
      <Modal
        open={!!row}
        title={row && (row.kind === 'ip' ? actions.ip + ' · ' + row.item.address : actions[row.kind])}
        okText={row && actions[row.kind]}
        okButtonProps={{ danger: true, disabled: !ready }}
        onOk={submit}
        onCancel={() => setSelection(undefined)}
      >
        {row && (
          <Space direction="vertical" className="management">
            <Alert type="warning" showIcon message={warnings[row.kind]} />
            <Typography.Text type="secondary">
              {zh ? '订阅' : 'Subscription'} · {scope.subscription}
            </Typography.Text>
            <Typography.Text>
              {row.item.region} / {row.item.group} / {row.item.name}
            </Typography.Text>
            {row.kind !== 'ip' && (
              <>
                <Typography.Text>
                  {zh ? '请输入以下内容确认' : 'Type to confirm'}{' '}
                  <Typography.Text code>{row.confirm}</Typography.Text>
                </Typography.Text>
                <Input
                  autoComplete="off"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                />
              </>
            )}
          </Space>
        )}
      </Modal>
    </ProCard>
  );
}
