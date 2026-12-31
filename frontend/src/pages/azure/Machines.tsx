import {
  Addresses,
  InstanceStatus,
  InstanceToolbar,
  RowActions,
  sizes,
} from '../instances/InstanceUI';
import { regionName, sizeName } from './regions';
import { VMEstimate } from './Estimate';
import { useEffect, useMemo, useState } from 'react';
import { ProCard } from '@ant-design/pro-components';
import { InstanceList, TrafficCell } from '../instances/InstanceList';
import {
  Alert,
  Button,
  Descriptions,
  Drawer,
  Input,
  Popconfirm,
  Steps,
  Select,
  Space,
  Tag,
  Typography,
} from 'antd';
import {
  azure,
  inventory,
  quotaCache,
  type AzureAccount,
  type AzureVM,
  type Progress,
  type Scope,
  type ResourceCheck,
} from '../../azure';
import { readSession, writeSession } from '../../storage';
import { useInventory, LastQuery, QueryError } from '../instances/useInventory';
import { useJobs } from './useJobs';
import { useOperations } from './useOperations';
import Connection from './Connection';
import LaunchDrawer from './LaunchDrawer';
import PublicIps from './PublicIps';
import QuotaDrawer from './QuotaDrawer';
import ScopePage, { type ScopeProps } from './ScopePage';

type Job = Progress & { group: string; name: string; withIp?: boolean; passwordLogin?: boolean };
const terminals = ['Succeeded', 'Failed', 'Canceled', 'Cancelled'];

export default function Machines({ ips, ...props }: ScopeProps & { ips?: boolean }) {
  const zh = props.lang === 'zh';
  const [showQuota, setShowQuota] = useState(false);
  return (
    <ScopePage {...props} extra={
      <Button onClick={() => setShowQuota(true)}>
        {zh ? '订阅与配额' : 'Subscription & quotas'}
      </Button>
    }>
      {(account, sub) => (
        <ScopePages
          key={account.id + ':' + sub.id}
          ips={ips}
          zh={zh}
          account={account}
          subscription={sub.id}
          showQuota={showQuota}
          closeQuota={() => setShowQuota(false)}
          context={account.name + ' / ' + sub.name + ' · ' + sub.id.slice(-6)}
        />
      )}
    </ScopePage>
  );
}

type PageProps = { zh: boolean; account: AzureAccount; context: string };
function ScopePages({
  zh,
  account,
  subscription,
  context,
  ips,
  showQuota,
  closeQuota,
}: PageProps & {
  subscription: string;
  ips?: boolean;
  showQuota: boolean;
  closeQuota: () => void;
}) {
  const [scope] = useState<Scope>({ account_id: account.id, subscription });
  const [filters, setFilters] = useState<{ vm?: string; ip?: string }>({});
  const page = ips ? 'ip' : 'vm';
  const region = filters[page];
  function setRegion(next?: string) {
    setFilters((current) => ({ ...current, [page]: next }));
    inventory.forScope(scope).rememberRegion(next);
  }
  // Continue following accepted tasks across both Azure views, without mounting
  // a second list or refreshing it while it is hidden.
  const vmJobs = useJobs(zh, scope, 'vm');
  const ipJobs = useJobs(zh, scope, 'ip');
  const deployment = useDeployment(scope);
  const common = { zh, scope, account, region, setRegion };
  return (
    <>
      {ips ? (
        <PublicIps {...common} jobs={ipJobs} />
      ) : (
        <Inventory {...common} context={context} jobs={vmJobs} deployment={deployment} />
      )}
      {showQuota && (
        <QuotaDrawer
          zh={zh}
          scope={scope}
          filter={region}
          defaultRegion={account.default_region}
          onClose={closeQuota}
        />
      )}
    </>
  );
}

function useDeployment(scope: Scope) {
  const jobKey = 'azure_job_' + scope.account_id + '_' + scope.subscription;
  function finish(job: Job) {
    inventory.forScope(scope).invalidate(job.withIp === false ? 'vm' : 'both');
    quotaCache.forScope(scope).invalidateUsage();
  }
  const [job, setJob] = useState<Job | undefined>(() => readSession<{ job?: Job }>(jobKey, {}).job);
  const [retry, setRetry] = useState(0);
  const [pollError, setPollError] = useState('');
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
        if (terminals.includes(next.state)) finish(next);
      } catch (e: any) {
        if (!canceled) setPollError(e.message);
      }
    };
    timer = window.setTimeout(poll, 8000);
    return () => {
      canceled = true;
      window.clearTimeout(timer);
    };
  }, [scope, job, active, retry, jobKey]);

  return { job, jobKey, active, pollError, setPollError, setRetry, setJob, finish };
}

function Inventory({
  zh,
  account,
  context,
  scope,
  region,
  setRegion,
  jobs,
  deployment,
}: PageProps & {
  scope: Scope;
  region?: string;
  setRegion: (next?: string) => void;
  jobs: ReturnType<typeof useJobs>;
  deployment: ReturnType<typeof useDeployment>;
}) {
  const lists = inventory.forScope(scope);
  const { data, updatedAt, busy, error } = useInventory(lists.vm);
  const rows = data?.vms ?? [];
  const partial = data?.partial;
  const end = data?.free_tier_end;
  const subError = data?.subscription_unavailable;
  const { job, jobKey, active, pollError, setPollError, setRetry, setJob, finish } = deployment;
  const [connection, setConnection] = useState<string>();
  const connected = connection && rows.find(vm => vm.vm_id === connection);
  const [choice, setSelected] = useState<AzureVM>();
  const selected = choice && rows.find((v) => v.id === choice.id && v.vm_id === choice.vm_id);
  const [login, setLogin] = useState<{ username: string; password: string }>();
  useEffect(() => {
    if (job?.login_saved || (job && !active && job.state !== 'Succeeded')) setLogin(undefined);
  }, [job, active]);
  const [creating, setCreating] = useState(false);
  const [keys, setKeys] = useState<React.Key[]>([]);
  const [inspection, setInspection] = useState<ResourceCheck>();
  const [inspecting, setInspecting] = useState(false);
  const [inspectError, setInspectError] = useState('');
  const ops = useOperations(zh, scope, context, jobs, busy || error ? undefined : rows);
  const visible = useMemo(() => region ? rows.filter(r => r.region === region) : rows, [rows, region]);
  const selection = useMemo(() => {
    if (!keys.length) return [];
    const ids = new Set(keys);
    return visible.filter(v => ids.has(v.vm_id || v.id));
  }, [visible, keys]);
  async function inspect() {
    if (!job) return;
    setInspecting(true);
    setInspectError('');
    setInspection(undefined);
    try {
      setInspection(await azure.resources(scope, job.group, job.deployment));
    } catch (e) {
      setInspectError((e as Error).message);
    } finally {
      setInspecting(false);
    }
  }
  function dismissJob() {
    setLogin(undefined);
    setJob(undefined);
    setPollError('');
    writeSession(jobKey, { job: null });
  }
  const expired = end && Date.parse(end) <= Date.now();
  const status = (vm: AzureVM) => <InstanceStatus state={vm.state} zh={zh} azure />;
  const address = (ips: string[]) => <Addresses ips={ips} />;
  const regions = useMemo(() => Array.from(new Set(rows.map(r => r.region))).sort(), [rows]);
  return (
    <>
      {ops.panel}
      {connected && (
        <Connection
          key={connected.vm_id}
          scope={scope}
          vm={connected}
          zh={zh}
          onClose={() => setConnection(undefined)}
        />
      )}
      {job && (
        <Alert
          style={{ marginBottom: 12 }}
          showIcon
          type={pollError ? 'warning' : active ? 'info' : job.state === 'Succeeded' ? 'success' : 'warning'}
          message={job.name + ' · ' + (pollError ? (zh ? '查询已暂停' : 'Checks paused')
            : active ? (zh ? '部署中' : 'Deploying')
            : job.state === 'Succeeded' ? (zh ? '部署完成' : 'Deployed')
            : job.state === 'Failed' ? (zh ? '部署失败' : 'Deployment failed')
            : (zh ? '已取消' : 'Canceled')) + (job.error ? ' · ' + job.error : '')}
          description={
            <>
              <Steps
                size="small"
                style={{ marginBlock: 12 }}
                current={active ? 1 : 2}
                status={pollError ? 'wait' : active ? 'process' : job.state === 'Succeeded' ? 'finish' : 'error'}
                items={[
                  { title: zh ? '已提交' : 'Submitted' },
                  { title: zh ? '部署中' : 'Deploying' },
                  { title: zh ? '部署结果' : 'Result' },
                ]}
              />
              <div>
                {job.group} / {job.name} ·{' '}
                <Typography.Text copyable>{job.deployment}</Typography.Text>
              </div>
              {job.login_saved && (
                <Typography.Text type="success">
                  {zh
                    ? '密码已加密保存，可在实例行点击「连接」查看和复制。'
                    : 'Password saved encrypted. Open Connect on the instance row to view or copy it.'}
                </Typography.Text>
              )}
              {job.state === 'Succeeded' && job.passwordLogin && !job.login_saved && (
                <Alert
                  type="warning"
                  showIcon
                  message={
                    login
                      ? zh
                        ? '虚拟机已创建，尚未确认密码保存成功。请先复制密码，再到「连接」核对或手动保存。'
                        : 'VM created. Password storage is unconfirmed. Copy it now and check or save it in Connect.'
                      : zh
                        ? '虚拟机已创建，尚未确认密码保存成功。请到「连接」重新核对。如无备份，可在「更多」中重置密码。'
                        : 'VM created. Check Connect to confirm password storage. If needed, reset the password under More.'
                  }
                />
              )}
              {login && !job.login_saved && (
                <Space wrap style={{ marginTop: 8 }}>
                  <Typography.Text copyable>{login.username}</Typography.Text>
                  <Input.Password
                    readOnly
                    value={login.password}
                    autoComplete="off"
                    style={{ width: 230 }}
                  />
                  <Typography.Text copyable={{ text: login.password }}>
                    {zh ? '复制密码' : 'Copy password'}
                  </Typography.Text>
                  <Typography.Text type="secondary">
                    {zh
                      ? '可先复制备份，创建成功后在「连接」中查看。'
                      : 'Copy a backup now. After creation, check Connect.'}
                  </Typography.Text>
                </Space>
              )}
              {job.state === 'Unknown' && (
                <div>
                  {zh
                    ? '提交结果暂未确认，正在跟踪原部署。请先核对 Azure 部署记录，避免重复创建。'
                    : 'Submission unconfirmed. Check the original deployment before creating another VM.'}
                </div>
              )}
              {((!active && job.state !== 'Succeeded') ||
                !!pollError ||
                job.state === 'Unknown') && (
                <div>
                  {zh
                    ? '请检查 Azure 部署日志及可能残留的计费资源。'
                    : 'Check Azure deployment logs and any remaining billable resources.'}
                  <Button type="link" loading={inspecting} onClick={inspect}>
                    {zh ? '检查残留资源' : 'Check resources'}
                  </Button>
                  {inspectError && <Alert type="warning" message={inspectError} />}
                  {inspection && (
                    <>
                      {inspection.resources.map((r) => (
                        <div key={r.id} style={{ overflowWrap: 'anywhere' }}>
                          {zh
                            ? { Present: '仍存在', Absent: '不存在', Unknown: '无法确认' }[r.state]
                            : r.state}{' '}
                          · {r.id.split('/').slice(-2).join('/')}
                        </div>
                      ))}
                      <Typography.Text type="secondary">
                        {zh
                          ? '仅检查部署记录中的关联资源，不自动删除。'
                          : 'Only linked deployment resources checked. Nothing is deleted.'}
                      </Typography.Text>
                      {(inspection.partial || !inspection.resources.length) && (
                        <Alert
                          type="warning"
                          message={
                            zh
                              ? '记录不完整，请在 Azure 资源组核实。'
                              : 'Incomplete records. Verify the resource group in Azure.'
                          }
                        />
                      )}
                    </>
                  )}
                </div>
              )}
              {pollError && (
                <div>
                  {pollError}
                  <div>{zh ? '重试只查询原部署，不会再次创建。' : 'Retry checks this deployment without creating another.'}</div>
                  <Button
                    type="link"
                    onClick={() => {
                      setPollError('');
                      setRetry((v) => v + 1);
                    }}
                  >
                    {zh ? '重试查询' : 'Retry check'}
                  </Button>
                  <Popconfirm
                    title={zh ? '已在 Azure 核实部署结果？' : 'Verified the deployment in Azure?'}
                    description={zh ? '移除后面板停止跟踪，不会取消云端部署。' : 'This stops tracking without canceling the deployment.'}
                    okText={zh ? '已核对' : 'Verified'}
                    cancelText={zh ? '取消' : 'Cancel'}
                    onConfirm={dismissJob}
                  >
                    <Button type="link">{zh ? '核对后移除记录' : 'Dismiss after verification'}</Button>
                  </Popconfirm>
                </div>
              )}
            </>
          }
          closable={!active && !inspecting}
          onClose={dismissJob}
        />
      )}
      {error && <QueryError error={error} hasData={!!updatedAt} zh={zh} />}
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
        <InstanceToolbar
          zh={zh}
          count={error ? undefined : visible.length}
          info={
            <>
              {' '}
              {end && (
                <Tag color={expired ? 'default' : 'blue'} title={new Date(end).toLocaleString()}>
                  {zh
                    ? expired
                      ? '免费服务已到期 '
                      : '免费服务到期 '
                    : expired
                      ? 'Free services expired '
                      : 'Free services expire '}
                  {new Date(end).toLocaleDateString(zh ? 'zh-CN' : 'en-US')}
                </Tag>
              )}
              <LastQuery time={updatedAt} zh={zh} />
              {subError && <Tag>{zh ? '免费期查询失败' : 'Free period unavailable'}</Tag>}
            </>
          }
          batch={ops.batch(selection, () => setKeys([]), !!error || busy)}
          region={
            <Select
              key="region"
              aria-label={zh ? '实例区域' : 'Instance region'}
              popupMatchSelectWidth={false}
              dropdownStyle={{ minWidth: 'min(300px, 92vw)', maxWidth: '92vw' }}
              style={{ width: zh ? 245 : 210 }}
              showSearch
              optionFilterProp="label"
              allowClear
              placeholder={zh ? '全部区域' : 'All regions'}
              value={region}
              onChange={(next) => {
                setRegion(next);
                setKeys([]);
              }}
              options={regions.map((value) => ({ value, label: regionName(value, zh) }))}
            />
          }
          refresh={() => {
            setKeys([]);
            lists.vm.refresh();
          }}
          loading={busy}
          disabled={active || inspecting}
          launch={() => setCreating(true)}
        />
        <InstanceList
          zh={zh}
          rowKey={(vm) => vm.vm_id || vm.id}
          name={(vm) => vm.name}
          rows={visible}
          selectedKeys={selection.map((vm) => vm.vm_id || vm.id)}
          onSelect={setKeys}
          disabled={(vm) => !vm.vm_id || !!error || busy}
          loading={busy}
          error={error}
          empty={region
            ? (zh ? '此区域暂无实例' : 'No instances in this region')
            : (zh ? '此订阅暂无实例' : 'No instances in this subscription')}
          identityTitle={zh ? '名称 / 资源组' : 'Name / Group'}
          identity={(vm) => (
            <div className="instance-identity">
              <Typography.Link onClick={() => setSelected(vm)}>{vm.name}</Typography.Link>
              <Typography.Text type="secondary">{vm.group}</Typography.Text>
            </div>
          )}
          status={status}
          region={(vm) => regionName(vm.region, zh)}
          spec={(vm) => (
            <div className="instance-spec">
              <span>{sizeName(vm.size, zh)}</span>
              <Typography.Text type="secondary">{vm.os}{vm.spot && ' · Spot'}</Typography.Text>
            </div>
          )}
          addresses={(vm) => address(vm.public_ips)}
          traffic={(vm) => <TrafficCell vm={vm} zh={zh} azure />}
          actions={(vm) => (
            <RowActions zh={zh} details={() => setSelected(vm)}>
              <Button type="link" size="small" disabled={!vm.vm_id} onClick={() => setConnection(vm.vm_id)}>
                {zh ? '连接' : 'Connect'}
              </Button>
              {ops.buttons(vm, !!error || busy)}
            </RowActions>
          )}
        />
      </ProCard>
      <Drawer
        rootClassName="instance-drawer"
        title={(zh ? '实例详情 · ' : 'Instance details · ') + (selected?.name || '')}
        open={!!selected}
        onClose={() => setSelected(undefined)}
        width={sizes.detail}
      >
        {selected && (
          <Descriptions
            column={1}
            bordered
            size="small"
            items={[
              { label: zh ? '账户 / 订阅' : 'Account / subscription', children: context },
              { label: zh ? '资源组' : 'Group', children: selected.group },
              { label: zh ? '区域' : 'Region', children: regionName(selected.region, zh) },
              { label: zh ? '状态' : 'State', children: status(selected) },
              { label: zh ? '部署状态' : 'Provisioning', children: selected.provisioning },
              {
                label: zh ? '规格' : 'Size',
                children: sizeName(selected.size, zh) + (selected.spot ? ' · Spot' : ''),
              },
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
        {selected && <VMEstimate vm={selected} scope={scope} zh={zh} />}
      </Drawer>
      {creating && (
        <LaunchDrawer
          zh={zh}
          scope={scope}
          freeTierEnd={end}
          jobKey={jobKey}
          context={context}
          filter={region}
          defaultRegion={account.default_region}
          onClose={() => setCreating(false)}
          onCreated={(next, credentials) => {
            setLogin(credentials);
            setInspection(undefined);
            setInspectError('');
            setCreating(false);
            setRegion(undefined);
            setJob(next);
            setPollError('');
            writeSession(jobKey, { job: next });
            if (terminals.includes(next.state)) finish(next);
          }}
        />
      )}
    </>
  );
}
