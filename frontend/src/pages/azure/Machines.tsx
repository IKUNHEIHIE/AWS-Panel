import { useEffect, useState, useCallback, useRef } from 'react';
import { ProCard, ProTable } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Button,
  Descriptions,
  Drawer,
  Empty,
  Grid,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import { ReloadOutlined, RocketOutlined, UserOutlined } from '@ant-design/icons';
import { azure, type AzureAccount, type AzureVM, type Progress, type Scope } from '../../azure';
import { readSession, writeSession } from '../../storage';
import LaunchDrawer from './LaunchDrawer';

type Props = {
  lang: 'zh' | 'en';
  accounts: AzureAccount[];
  account?: AzureAccount;
  onSelect: (id: string) => void;
  onManage: () => void;
};
type Job = Progress & { group: string; name: string };
const terminals = ['Succeeded', 'Failed', 'Canceled'];

export default function Machines({ lang, accounts, account, onSelect, onManage }: Props) {
  const zh = lang === 'zh';
  const [selection, setSelection] = useState(() =>
    readSession<Record<string, string>>('azure_subscriptions', {})
  );
  if (!account)
    return (
      <ProCard bordered>
        <Empty description={zh ? '尚未配置 Azure 账户' : 'No Azure accounts configured'}>
          <Button type="primary" onClick={onManage}>
            {zh ? '添加 Azure 账户' : 'Add Azure account'}
          </Button>
        </Empty>
      </ProCard>
    );
  const sub =
    account.subscriptions.find((s) => s.id === selection[account.id]) ??
    account.subscriptions.find((s) => s.id === account.default_subscription) ??
    account.subscriptions[0];
  return (
    <Space direction="vertical" size="middle" style={{ width: '100%' }}>
      <ProCard bordered>
        <Space wrap size="middle">
          <Space>
            <UserOutlined style={{ color: '#0078d4' }} />
            <Typography.Text strong>{zh ? '当前账户' : 'Account'}</Typography.Text>
            <Select
              aria-label="Azure account"
              style={{ width: 180 }}
              value={account.id}
              onChange={onSelect}
              options={accounts.map((a) => ({ value: a.id, label: a.name }))}
            />
          </Space>
          <Space>
            {zh ? '订阅' : 'Subscription'}
            <Select
              aria-label="Subscription"
              style={{ width: 210 }}
              value={sub.id}
              options={account.subscriptions.map((s) => ({
                value: s.id,
                label: s.name + ' · ' + s.id.slice(-6),
              }))}
              onChange={(id) => {
                const next = { ...selection, [account.id]: id };
                setSelection(next);
                writeSession('azure_subscriptions', next);
              }}
            />
          </Space>
          <Button type="link" onClick={onManage}>
            {zh ? '管理账户' : 'Manage accounts'}
          </Button>
        </Space>
      </ProCard>
      <Inventory
        key={account.id + sub.id}
        zh={zh}
        account={account}
        subscription={sub.id}
        context={account.name + ' / ' + sub.name + ' · ' + sub.id.slice(-6)}
      />
    </Space>
  );
}

function Inventory({
  zh,
  account,
  subscription,
  context,
}: {
  zh: boolean;
  account: AzureAccount;
  subscription: string;
  context: string;
}) {
  const { message, modal } = App.useApp();
  const mobile = Grid.useBreakpoint().md === false;
  const [scope] = useState<Scope>({ account_id: account.id, subscription });
  const [rows, setRows] = useState<AzureVM[]>([]);
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [starting, setStarting] = useState('');
  const [region, setRegion] = useState<string>();
  const [selected, setSelected] = useState<AzureVM>();
  const [creating, setCreating] = useState(false);
  const jobKey = 'azure_job_' + account.id + '_' + subscription;
  const [job, setJob] = useState<Job | undefined>(() => readSession<{ job?: Job }>(jobKey, {}).job);
  const [retry, setRetry] = useState(0);
  const [pollError, setPollError] = useState('');
  const requestId = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++requestId.current;
    setBusy(true);
    try {
      const data = await azure.list(scope);
      if (requestId.current !== id) return;
      setRows(data.vms);
      setPartial(data.partial);
      setError('');
    } catch (e: any) {
      if (requestId.current === id) setError(e.message);
    } finally {
      if (requestId.current === id) setBusy(false);
    }
  }, [scope]);
  useEffect(() => {
    refresh();
    return () => {
      requestId.current++;
    };
  }, [refresh]);
  const active = !!job && !terminals.includes(job.state);
  useEffect(() => {
    if (!job || !active) return;
    let canceled = false;
    let timer: number;
    const poll = async () => {
      try {
        const status = await azure.status(scope, job.group, job.deployment);
        if (canceled) return;
        const next = { ...job, ...status };
        setJob(next);
        writeSession(jobKey, { job: next });
        if (terminals.includes(next.state)) refresh();
      } catch (e: any) {
        if (!canceled) setPollError(e.message);
      }
    };
    timer = window.setTimeout(poll, 8000);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [scope, job, active, retry, refresh, jobKey]);
  function start(vm: AzureVM) {
    modal.confirm({
      title: zh ? '确认启动虚拟机？' : 'Start virtual machine?',
      content: (
        <Space direction="vertical">
          {context}
          <strong>
            {vm.group} / {vm.name} · {vm.region}
          </strong>
          {zh ? '启动后可能产生费用。' : 'Compute charges may apply.'}
        </Space>
      ),
      okText: zh ? '确认启动' : 'Start',
      cancelText: zh ? '取消' : 'Cancel',
      onOk: async () => {
        setStarting(vm.id);
        try {
          await azure.start(scope, vm);
          message.success(
            zh ? '启动请求已提交，请稍后刷新查看状态' : 'Start submitted. Refresh to check status.'
          );
          setRows((prev) => prev.map((v) => (v.id === vm.id ? { ...v, state: 'starting' } : v)));
        } catch (e: any) {
          message.error(e.message);
        } finally {
          setStarting('');
        }
      },
    });
  }
  const labels: Record<string, string> = {
    running: '运行中',
    deallocated: '已解除分配',
    stopped: '已停止',
    starting: '启动中',
    stopping: '停止中',
    deallocating: '解除分配中',
    unknown: '未知',
  };
  function status(vm: AzureVM) {
    return (
      <Tag
        color={vm.state === 'running' ? 'success' : vm.state.endsWith('ing') ? 'processing' : 'default'}
      >
        {zh ? (labels[vm.state] ?? vm.state) : vm.state}
      </Tag>
    );
  }
  const address = (ips: string[]) =>
    ips.length
      ? ips.map((ip) => (
          <Typography.Text copyable key={ip}>
            {ip}
          </Typography.Text>
        ))
      : '—';
  const regions = Array.from(new Set(rows.map((r) => r.region))).sort();
  return (
    <>
      {job && (
        <Alert
          style={{ marginBottom: 12 }}
          showIcon
          type={active ? 'info' : job.state === 'Succeeded' ? 'success' : 'warning'}
          message={job.name + ' · ' + job.state + (job.error ? ' · ' + job.error : '')}
          description={
            <>
              <Typography.Text copyable>{job.deployment}</Typography.Text>
              {!active && job.state !== 'Succeeded' && (
                <div>
                  {zh
                    ? '请检查 Azure 部署日志及可能残留的计费资源。'
                    : 'Check Azure deployment logs and any remaining billable resources.'}
                </div>
              )}
              {pollError && (
                <div>
                  {pollError}
                  <Button
                    type="link"
                    onClick={() => {
                      setPollError('');
                      setRetry((v) => v + 1);
                    }}
                  >
                    {zh ? '重试查询' : 'Retry'}
                  </Button>
                </div>
              )}
            </>
          }
          closable={!active || !!pollError}
          onClose={() => {
            setJob(undefined);
            setPollError('');
            writeSession(jobKey, { job: null });
          }}
        />
      )}
      {error && <Alert type="error" showIcon message={error} />}
      {partial && (
        <Alert
          type="warning"
          showIcon
          message={
            zh
              ? '部分状态或 IP 未能读取，请检查订阅权限。'
              : 'Some status or IP queries failed. Check permissions.'
          }
        />
      )}
      <ProCard bordered>
        <ProTable<AzureVM>
          rowKey="id"
          loading={busy}
          search={false}
          options={false}
          scroll={mobile ? undefined : { x: 880 }}
          pagination={{ pageSize: 15, hideOnSinglePage: true }}
          dataSource={rows.filter((r) => !region || r.region === region)}
          headerTitle={zh ? '虚拟机列表' : 'Virtual machines'}
          toolBarRender={() => [
            <Select
              key="region"
              style={{ width: mobile ? 108 : 140 }}
              allowClear
              placeholder={zh ? '全部区域' : 'All regions'}
              value={region}
              onChange={setRegion}
              options={regions.map((value) => ({ value, label: value }))}
            />,
            <Button
              key="refresh"
              icon={<ReloadOutlined />}
              loading={busy}
              aria-label={zh ? '刷新' : 'Refresh'}
              onClick={refresh}
            />,
            <Button
              key="launch"
              type="primary"
              disabled={active}
              icon={<RocketOutlined />}
              onClick={() => setCreating(true)}
            >
              {zh ? '创建虚拟机' : 'Create VM'}
            </Button>,
          ]}
          columns={[
            {
              title: zh ? '名称 / 资源组' : 'Name / Group',
              render: (_, vm) => (
                <Space direction="vertical" size={0}>
                  <Typography.Link onClick={() => setSelected(vm)}>{vm.name}</Typography.Link>
                  <Typography.Text type="secondary">{vm.group}</Typography.Text>
                  {mobile && (
                    <>
                      {status(vm)}
                      <Typography.Text type="secondary">{vm.region}</Typography.Text>
                    </>
                  )}
                </Space>
              ),
            },
            { title: zh ? '状态' : 'State', hideInTable: mobile, render: (_, vm) => status(vm) },
            { title: zh ? '区域' : 'Region', hideInTable: mobile, dataIndex: 'region' },
            {
              title: zh ? '规格 / 系统' : 'Size / OS',
              hideInTable: mobile,
              render: (_, vm) => (
                <>
                  {vm.size}
                  <br />
                  {vm.os}
                </>
              ),
            },
            {
              title: zh ? '公网 IP' : 'Public IP',
              hideInTable: mobile,
              render: (_, vm) => <Space direction="vertical">{address(vm.public_ips)}</Space>,
            },
            {
              title: zh ? '操作' : 'Actions',
              width: mobile ? 112 : undefined,
              valueType: 'option',
              fixed: mobile ? undefined : 'right',
              render: (_, vm) => (
                <Space wrap>
                  <Button type="link" size="small" onClick={() => setSelected(vm)}>
                    {zh ? '详情' : 'Details'}
                  </Button>
                  {['stopped', 'deallocated'].includes(vm.state) && (
                    <Button
                      size="small"
                      loading={starting === vm.id}
                      disabled={!!starting || !!error || busy}
                      onClick={() => start(vm)}
                    >
                      {zh ? '启动' : 'Start'}
                    </Button>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </ProCard>
      <Drawer
        title={selected?.name}
        open={!!selected}
        onClose={() => setSelected(undefined)}
        width={480}
      >
        {selected && (
          <Descriptions
            column={1}
            bordered
            size="small"
            items={[
              { label: zh ? '账户 / 订阅' : 'Account / subscription', children: context },
              { label: zh ? '资源组' : 'Group', children: selected.group },
              { label: zh ? '区域' : 'Region', children: selected.region },
              { label: zh ? '状态' : 'State', children: status(selected) },
              { label: zh ? '部署状态' : 'Provisioning', children: selected.provisioning },
              { label: zh ? '规格' : 'Size', children: selected.size },
              { label: zh ? '系统' : 'OS', children: selected.os },
              { label: zh ? '公网 IP' : 'Public IP', children: address(selected.public_ips) },
              { label: zh ? '内网 IP' : 'Private IP', children: address(selected.private_ips) },
              {
                label: 'ID',
                children: (
                  <Typography.Text copyable style={{ wordBreak: 'break-all' }}>
                    {selected.id}
                  </Typography.Text>
                ),
              },
            ]}
          />
        )}
      </Drawer>
      {creating && (
        <LaunchDrawer
          zh={zh}
          scope={scope}
          context={context}
          defaultRegion={region || account.default_region}
          onClose={() => setCreating(false)}
          onCreated={(next) => {
            setCreating(false);
            setRegion(undefined);
            setJob(next);
            setPollError('');
            writeSession(jobKey, { job: next });
            refresh();
          }}
        />
      )}
    </>
  );
}
