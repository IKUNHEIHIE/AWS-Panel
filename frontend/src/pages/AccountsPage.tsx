import React, { useMemo, useRef, useState } from 'react';
import {
  ApiOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  EditOutlined,
  EyeOutlined,
  KeyOutlined,
  PlusOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProForm,
  ProFormSelect,
  ProFormSwitch,
  ProFormText,
  ProFormTextArea,
} from '@ant-design/pro-components';
import { ReportTable, type ReportColumn } from './ReportTable';
import { AccountToolbar, RemoveAccount } from './AccountToolbar';
import {
  Alert,
  App,
  Button,
  Descriptions,
  Divider,
  Drawer,
  Grid,
  Popconfirm,
  Space,
  Switch,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { api, clearAwsInventory } from '../api';
import { useRegionSelectProps } from '../regionFavorites';
import { readSession, writeSession } from '../storage';
import type {
  AccountActiveServices,
  AccountSummary,
  CheckIpResult,
  RegionInfo,
  SavedProxySummary,
} from '../types';

const ACTIVE_SERVICES_SESSION_KEY = 'awspanel_accounts_active_services_v1';

interface Props {
  lang: 'zh' | 'en';
  accounts: AccountSummary[];
  proxies: SavedProxySummary[];
  regions: RegionInfo[];
  defaultRegion: string;
  onNavigateService?: (service: 'ec2' | 'lightsail' | 'cloudfront', accountId: string) => void;
  onManageProxies: () => void;
  onRefresh: () => Promise<void>;
}

export const AccountsPage: React.FC<Props> = ({
  lang,
  accounts,
  proxies,
  regions,
  defaultRegion,
  onNavigateService,
  onManageProxies,
  onRefresh,
}) => {
  const { message } = App.useApp();
  const zh = lang === 'zh';
  const [query, setQuery] = useState('');
  const term = query.trim().toLowerCase();
  const visible = useMemo(() => !term ? accounts : accounts.filter((a) =>
    [a.name, a.account_id, a.note, a.default_region, a.proxy_name]
      .some((v) => v?.toLowerCase().includes(term))
  ), [accounts, term]);
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  const [probingId, setProbingId] = useState<string | null>(null);
  const [tempLoading, setTempLoading] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountSummary | null>(null);
  const [detailAccountId, setDetailAccountId] = useState<string | null>(null);
  const [rotateCreds, setRotateCreds] = useState(false);
  const [addUseStsToken, setAddUseStsToken] = useState(false);
  const [checkingAccountIp, setCheckingAccountIp] = useState(false);
  const [checkingAllServices, setCheckingAllServices] = useState(false);
  const [checkingServiceIds, setCheckingServiceIds] = useState<Record<string, boolean>>({});
  const serviceRevisions = useRef(new Map<string, number>());
  const [activeServicesMap, setActiveServicesMap] = useState<Record<string, AccountActiveServices>>(
    () =>
      readSession<{ map: Record<string, AccountActiveServices> }>(ACTIVE_SERVICES_SESSION_KEY, {
        map: {},
      }).map
  );
  const [accountIpResult, setAccountIpResult] = useState<Record<string, CheckIpResult>>(
    () =>
      readSession<{ map: Record<string, CheckIpResult> }>('awspanel_account_ip_results', {
        map: {},
      }).map
  );

  const proxyOptions = useMemo(
    () =>
      proxies.map((p) => ({
        label: `${p.name} (${p.proxy_type.toUpperCase()} · ${p.host}:${p.port})`,
        value: p.id,
      })),
    [proxies]
  );

  const handleCheckAccountIp = async (acc: AccountSummary) => {
    const cacheKey = `${acc.id}:${acc.proxy_id || 'direct'}`;
    setCheckingAccountIp(true);
    try {
      const res = await api.checkAccountIp(acc.id);
      setAccountIpResult((prev) => {
        const next = { ...prev, [cacheKey]: res };
        writeSession('awspanel_account_ip_results', { map: next });
        return next;
      });
      message.success(
        lang === 'zh'
          ? `出口 IP：${res.ip}${res.via_proxy ? '（独立代理）' : '（本机直连）'}${res.latency_ms != null ? ` · AWS API ${res.latency_ms} ms` : ''}`
          : `Egress IP: ${res.ip}`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setCheckingAccountIp(false);
    }
  };

  const detailAccount = useMemo(
    () => (detailAccountId ? accounts.find((a) => a.id === detailAccountId) || null : null),
    [accounts, detailAccountId]
  );

  const regionSelectProps = useRegionSelectProps(regions, lang);

  const formatProbeSummary = (acc: AccountSummary, autoFixed?: string | null) => {
    const p = acc.profile;
    if (!p) return lang === 'zh' ? '账户已保存' : 'Account saved';
    if (p.account_type === 'free_plan') {
      const regText = p.allowed_ec2_regions.length ? p.allowed_ec2_regions.join(', ') : acc.default_region;
      const typesCount = p.allowed_ec2_instance_types.length;
      const fixHint = autoFixed
        ? lang === 'zh'
          ? `，默认区域已自动修正为 ${autoFixed}`
          : `, default region auto-set to ${autoFixed}`
        : '';
      return lang === 'zh'
        ? `识别为 AWS Free Plan：EC2 可用地区 ${regText}，可启动 ${typesCount} 款 Free Tier 机型，不支持 Spot${fixHint}`
        : `Detected AWS Free Plan: EC2 region(s) ${regText}, ${typesCount} Free Tier instance types, Spot disabled${fixHint}`;
    }
    if (p.account_type === 'scp_restricted') {
      return lang === 'zh'
        ? `识别为 SCP 受限账户：EC2 可用地区 ${p.allowed_ec2_regions.join(', ') || '-'}`
        : `Detected SCP-restricted account: EC2 region(s) ${p.allowed_ec2_regions.join(', ') || '-'}`;
    }
    return lang === 'zh'
      ? `识别为标准/付费账户（无 Free Plan 区域与机型限制）`
      : `Detected Standard / Paid account (no Free Plan restrictions)`;
  };

  const handleCheckActiveServices = async (accountIds?: string[], silent = false) => {
    const isAll = !accountIds || accountIds.length === 0;
    const revisions = new Map<string, number>();
    for (const id of isAll ? accounts.map((account) => account.id) : accountIds) {
      const revision = (serviceRevisions.current.get(id) || 0) + 1;
      serviceRevisions.current.set(id, revision);
      revisions.set(id, revision);
    }
    if (isAll) {
      setCheckingAllServices(true);
    } else {
      setCheckingServiceIds((prev) => {
        const next = { ...prev };
        for (const id of accountIds) next[id] = true;
        return next;
      });
    }
    try {
      const res = await api.checkAccountActiveServices(accountIds);
      const current = Object.fromEntries(
        Object.entries(res.accounts || {}).filter(([id]) =>
          revisions.has(id) && serviceRevisions.current.get(id) === revisions.get(id)
        )
      );
      setActiveServicesMap((prev) => {
        const next = { ...prev, ...current };
        writeSession(ACTIVE_SERVICES_SESSION_KEY, { map: next });
        return next;
      });
      if (!silent) {
        const count = Object.keys(current).length;
        message.success(
          lang === 'zh'
            ? `已刷新 ${count} 个账户的云上运行服务状态`
            : `Updated cloud service status for ${count} account(s)`
        );
      }
    } catch (e: any) {
      if (!silent) {
        message.error(e.message);
      }
    } finally {
      if (isAll) {
        setCheckingAllServices(false);
      } else {
        setCheckingServiceIds((prev) => {
          const next = { ...prev };
          for (const id of accountIds) delete next[id];
          return next;
        });
      }
    }
  };

  const handleProbe = async (id: string, fullRegionScan = false) => {
    setProbingId(id);
    try {
      const res = await api.probeAccountCapabilities(id, fullRegionScan);
      await handleCheckActiveServices([id], true);
      message.success(formatProbeSummary(res.account, res.auto_fixed_region), 5);
      await onRefresh();
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setProbingId(null);
    }
  };

  const clearServiceStatus = (id: string) => {
    serviceRevisions.current.set(id, (serviceRevisions.current.get(id) || 0) + 1);
    setActiveServicesMap((prev) => {
      const next = { ...prev };
      delete next[id];
      writeSession(ACTIVE_SERVICES_SESSION_KEY, { map: next });
      return next;
    });
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteAccount(id);
      clearAwsInventory(id);
      clearServiceStatus(id);
      if (detailAccountId === id) {
        setDetailAccountId(null);
      }
      message.success(lang === 'zh' ? '账户已删除' : 'Account deleted');
      await onRefresh();
    } catch (e: any) {
      message.error(e.message);
    }
  };

  const renderSourceTag = (source: AccountSummary['source']) => {
    if (source === 'env') return <Tag color="blue" style={{ margin: 0 }}>.env</Tag>;
    if (source === 'temp') {
      return (
        <Tag color="orange" style={{ margin: 0 }}>
          {lang === 'zh' ? '临时' : 'Temp'}
        </Tag>
      );
    }
    return (
      <Tag color="green" style={{ margin: 0 }}>
        {lang === 'zh' ? '本地加密' : 'Encrypted'}
      </Tag>
    );
  };

  const renderPlanTag = (row: AccountSummary) => {
    const p = row.profile;
    if (!p) return null;
    if (p.account_type === 'free_plan') {
      return (
        <Tooltip
          title={
            lang === 'zh'
              ? `AWS NEW 免费版${p.plan_remaining_credits != null ? ` · 剩余赠金 $${p.plan_remaining_credits}` : ''}${p.plan_expiration ? ` · 到期 ${p.plan_expiration}` : ''} · 禁止 Spot`
              : `AWS Free Plan${p.plan_remaining_credits != null ? ` · $${p.plan_remaining_credits} left` : ''}${p.plan_expiration ? ` · expires ${p.plan_expiration}` : ''}`
          }
        >
          <Tag color="purple" style={{ margin: 0 }}>
            AWS Free Plan
          </Tag>
        </Tooltip>
      );
    }
    if (p.account_type === 'scp_restricted') {
      return (
        <Tag color="orange" style={{ margin: 0 }}>
          {lang === 'zh' ? 'SCP 受限' : 'SCP Restricted'}
        </Tag>
      );
    }
    if (p.account_type === 'paid_plan' || p.account_type === 'standard') {
      return (
        <Tag color="cyan" style={{ margin: 0 }}>
          {lang === 'zh' ? '标准/付费版' : 'Standard'}
        </Tag>
      );
    }
    return null;
  };

  const renderActiveServicesCell = (row: AccountSummary, inDrawer = false) => {
    const isChecking = checkingAllServices || Boolean(checkingServiceIds[row.id]);
    const info = activeServicesMap[row.id];

    if (isChecking) {
      return (
        <Tag color="processing" style={{ margin: 0, fontSize: inDrawer ? 12 : 11 }}>
          {lang === 'zh' ? '检测中...' : 'Checking...'}
        </Tag>
      );
    }

    if (!info || (info.region && info.region !== row.default_region)) {
      return (
        <Button
          type="link"
          size="small"
          icon={<ReloadOutlined />}
          style={{ padding: 0, height: 'auto', fontSize: 12 }}
          onClick={() => handleCheckActiveServices([row.id])}
        >
          {info ? (zh ? '区域已变更，重新检测' : 'Region changed · Recheck') : (zh ? '点击检测' : 'Check')}
        </Button>
      );
    }

    if (info.error) {
      return (
        <Tooltip title={info.error}>
          <Tag
            color="error"
            style={{ margin: 0, fontSize: inDrawer ? 12 : 11, cursor: 'pointer' }}
            onClick={() => handleCheckActiveServices([row.id])}
          >
            {lang === 'zh' ? '检测失败' : 'Failed'}
          </Tag>
        </Tooltip>
      );
    }

    const tags: Array<{
      key: string;
      color: string;
      label: string;
      service: 'ec2' | 'lightsail' | 'cloudfront';
    }> = [];
    if (info.ec2_running > 0) {
      tags.push({ key: 'ec2', color: 'orange', label: `EC2 · ${info.ec2_running}`, service: 'ec2' });
    }
    if (info.lightsail_running > 0) {
      tags.push({
        key: 'lightsail',
        color: 'gold',
        label: `Lightsail · ${info.lightsail_running}`,
        service: 'lightsail',
      });
    }
    if (info.lightsail_buckets > 0) {
      tags.push({
        key: 's3',
        color: 'blue',
        label: `S3 · ${info.lightsail_buckets}`,
        service: 'lightsail',
      });
    }
    if (info.cloudfront_enabled > 0) {
      tags.push({
        key: 'cloudfront',
        color: 'cyan',
        label: `CloudFront · ${info.cloudfront_enabled}`,
        service: 'cloudfront',
      });
    }

    const detailParts: string[] = [];
    detailParts.push(
      lang === 'zh'
        ? `EC2(${info.region}): 运行 ${info.ec2_running}${info.ec2_stopped > 0 ? ` / 停止 ${info.ec2_stopped}` : ''}`
        : `EC2(${info.region}): ${info.ec2_running} running${info.ec2_stopped > 0 ? `, ${info.ec2_stopped} stopped` : ''}`
    );
    detailParts.push(
      lang === 'zh'
        ? `Lightsail: 运行 ${info.lightsail_running}${info.lightsail_stopped > 0 ? ` / 停止 ${info.lightsail_stopped}` : ''}${info.lightsail_buckets > 0 ? ` · S3 ${info.lightsail_buckets}` : ''}`
        : `Lightsail: ${info.lightsail_running} running${info.lightsail_stopped > 0 ? `, ${info.lightsail_stopped} stopped` : ''}${info.lightsail_buckets > 0 ? `, ${info.lightsail_buckets} S3` : ''}`
    );
    detailParts.push(
      lang === 'zh'
        ? `CloudFront(全局): 启用 ${info.cloudfront_enabled}${info.cloudfront_total > info.cloudfront_enabled ? ` / 共 ${info.cloudfront_total}` : ''}`
        : `CloudFront(Global): ${info.cloudfront_enabled} enabled${info.cloudfront_total > info.cloudfront_enabled ? ` / ${info.cloudfront_total} total` : ''}`
    );
    const tooltipText = detailParts.join(' · ');

    if (tags.length === 0) {
      return (
        <Tooltip title={tooltipText}>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {lang === 'zh' ? '无运行中资源' : 'No active resources'}
          </Typography.Text>
        </Tooltip>
      );
    }

    return (
      <Tooltip title={tooltipText}>
        <Space wrap size={4}>
          {tags.map((t) => (
            <Tag
              key={t.key}
              color={t.color}
              style={{
                margin: 0,
                fontSize: inDrawer ? 12 : 11,
                cursor: onNavigateService ? 'pointer' : 'default',
              }}
              onClick={
                onNavigateService ? () => onNavigateService(t.service, row.id) : undefined
              }
            >
              {t.label}
            </Tag>
          ))}
        </Space>
      </Tooltip>
    );
  };

  const columns: ReportColumn<AccountSummary>[] = [
    {
      title: lang === 'zh' ? '账户名称' : 'Account Name',
      dataIndex: 'name',
      render: (_, row) => {
        const p = row.profile;
        return (
          <Space direction="vertical" size={3} style={{ maxWidth: '100%' }}>
            <Space wrap size={6}>
              <Typography.Link strong onClick={() => setDetailAccountId(row.id)}>
                {row.name}
              </Typography.Link>
              {renderSourceTag(row.source)}
              {renderPlanTag(row)}
              {row.proxy_name && (
                <Tag color="purple" icon={<ApiOutlined />} style={{ margin: 0 }}>
                  {row.proxy_name}
                </Tag>
              )}
            </Space>
            {row.account_id && <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              ID {row.account_id}
            </Typography.Text>}
            {row.note ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {row.note}
              </Typography.Text>
            ) : p?.account_type === 'free_plan' ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {lang === 'zh'
                  ? `EC2: ${p.allowed_ec2_regions.join(', ') || row.default_region} · ${p.allowed_ec2_instance_types.length} 款机型 · 禁 Spot`
                  : `EC2: ${p.allowed_ec2_regions.join(', ') || row.default_region} · ${p.allowed_ec2_instance_types.length} types · No Spot`}
              </Typography.Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: lang === 'zh' ? '默认区域' : 'Default Region',
      dataIndex: 'default_region',
      width: 130,
      render: (_, row) => <Tag style={{ margin: 0 }}>{row.default_region}</Tag>,
    },
    {
      title: lang === 'zh' ? '云上服务' : 'Cloud Services',
      dataIndex: 'id',
      width: 190,
      render: (_, row) => renderActiveServicesCell(row, false),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      key: 'actions',
      actions: true,
      width: zh ? 280 : 320,
      render: (_, row) => (
        <Space size={6} wrap>
          <Button
            size="small"
            icon={<EyeOutlined />}
            onClick={() => setDetailAccountId(row.id)}
          >
            {lang === 'zh' ? '详情' : 'Details'}
          </Button>
          <Button
            size="small"
            icon={<EditOutlined />}
            onClick={() => setEditingAccount(row)}
          >
            {lang === 'zh' ? '编辑' : 'Edit'}
          </Button>
          <Tooltip
            title={
              lang === 'zh'
                ? '快速检测账号类型与可用限制（普通号仅 2 次请求，Free 号约 4–5 次请求）'
                : 'Quickly detect account plan type and restrictions'
            }
          >
            <Button
              size="small"
              icon={<SafetyCertificateOutlined />}
              disabled={!!probingId && probingId !== row.id}
              loading={probingId === row.id}
              onClick={() => handleProbe(row.id, false)}
            >
              {lang === 'zh' ? '检测' : 'Detect'}
            </Button>
          </Tooltip>
          {row.source !== 'env' && (
            <RemoveAccount zh={zh} name={row.name} identity={'AWS · ' + (row.account_id || row.access_key_preview)}
              onConfirm={() => handleDelete(row.id)}>
              <Button size="small" danger icon={<DeleteOutlined />} aria-label={zh ? '移除账户' : 'Remove account'} />
            </RemoveAccount>
          )}
        </Space>
      ),
    },
  ];

  return (
    <Space className="management" direction="vertical" size={16}>
      <ProCard bordered>
        <AccountToolbar zh={zh} provider="AWS" count={visible.length} total={accounts.length}
          query={query} setQuery={setQuery} onRefresh={onRefresh}>
            <Tooltip
              key="check-services"
              title={
                lang === 'zh'
                  ? '查询每个 AWS 账户默认区域的 EC2 / Lightsail / S3 及全局 CloudFront 运行中资源（通过各账户独立代理隔离请求）'
                  : 'Check running EC2 / Lightsail / S3 (in default region) and global CloudFront distributions per account'
              }
            >
              <Button
                icon={<ReloadOutlined />}
                disabled={!visible.length || !!probingId || Object.keys(checkingServiceIds).length > 0}
                loading={checkingAllServices}
                onClick={() => handleCheckActiveServices(term ? visible.map((a) => a.id) : undefined)}
              >
                {term ? (zh ? '检测筛选结果' : 'Check matches') : (zh ? '检测云上服务' : 'Check services')}
              </Button>
            </Tooltip>
            <ModalForm
              key="add"
              title={lang === 'zh' ? '添加 AWS 账户' : 'Add AWS Account'}
              trigger={
                <Button type="primary" icon={<PlusOutlined />}>
                  {zh ? '添加账户' : 'Add account'}
                </Button>
              }
              modalProps={{ destroyOnClose: true }}
              onOpenChange={(open) => {
                if (!open) setAddUseStsToken(false);
              }}
              initialValues={{ default_region: defaultRegion || 'ap-southeast-1' }}
              onFinish={async (values) => {
                const hide = message.loading(
                  lang === 'zh'
                    ? '正在加密保存并检测账号类型与可用限制...'
                    : 'Saving account & detecting capabilities...',
                  0
                );
                try {
                  const saved = await api.addAccount(values as any);
                  hide();
                  const autoFixed =
                    values.default_region && saved.default_region !== values.default_region
                      ? saved.default_region
                      : null;
                  message.success(formatProbeSummary(saved, autoFixed), 5);
                  await onRefresh();
                  return true;
                } catch (e: any) {
                  hide();
                  message.error(e.message);
                  return false;
                }
              }}
            >
              <ProFormText
                name="name"
                label={lang === 'zh' ? '账户备注名' : 'Account Label'}
                placeholder="e.g. Singapore Prod"
                rules={[{ required: true }]}
              />
              <ProFormText
                name="access_key_id"
                label="Access Key ID"
                placeholder="AKIA..."
                fieldProps={{ autoComplete: 'off' }}
                rules={[{ required: true }]}
              />
              <ProFormText.Password
                name="secret_access_key"
                label="Secret Access Key"
                fieldProps={{ autoComplete: 'new-password' }}
                rules={[{ required: true }]}
              />
              <Space style={{ marginBottom: 12 }}>
                <Switch checked={addUseStsToken} onChange={setAddUseStsToken} size="small" />
                <Typography.Text type="secondary" style={{ fontSize: 13 }}>
                  {lang === 'zh'
                    ? '填写 STS 临时凭证 Session Token（仅 ASIA 开头临时密钥需要）'
                    : 'Provide STS Session Token (only for ASIA... temporary keys)'}
                </Typography.Text>
              </Space>
              {addUseStsToken && (
                <ProFormText.Password
                  name="session_token"
                  label={lang === 'zh' ? 'Session Token (STS 临时凭证)' : 'Session Token (STS)'}
                  fieldProps={{ autoComplete: 'new-password' }}
                />
              )}
              <ProFormSelect
                name="default_region"
                label={lang === 'zh' ? '默认区域' : 'Default Region'}
                options={regionSelectProps.options as any}
                showSearch
                fieldProps={{
                  filterOption: regionSelectProps.filterOption,
                  optionRender: regionSelectProps.optionRender,
                }}
              />
              <ProFormSelect
                name="proxy_id"
                label={lang === 'zh' ? '出口代理（可选，账号隔离）' : 'Egress Proxy (Optional)'}
                placeholder={lang === 'zh' ? '留空则使用本机直连出口' : 'Leave blank for direct server egress'}
                allowClear
                showSearch
                options={proxyOptions}
                extra={
                  <Button type="link" size="small" style={{ padding: 0 }} onClick={onManageProxies}>
                    {lang === 'zh' ? '去设置 → 代理池添加 SOCKS5 代理 →' : 'Manage Proxy Pool in Settings →'}
                  </Button>
                }
              />
              <ProFormTextArea
                name="note"
                label={lang === 'zh' ? '备注（可选）' : 'Note (Optional)'}
                placeholder={
                  lang === 'zh'
                    ? '例如：新加坡新号、免费赠金到期时间、用途说明等'
                    : 'e.g. Free tier credits expiration, purpose, card info'
                }
                fieldProps={{ rows: 2, maxLength: 300, showCount: true }}
              />
            </ModalForm>
        </AccountToolbar>
        <ReportTable<AccountSummary>
          rowKey="id"
          columns={columns}
          compactAt={zh ? 870 : 950}
          dataSource={visible}
          pagination={false}
          locale={{ emptyText: term ? (zh ? '没有匹配的账户' : 'No matching accounts')
            : (zh ? '尚未添加 AWS 账户' : 'No AWS accounts yet') }}
        />

        {/* Account Detail Drawer */}
        <Drawer
          rootClassName="account-detail"
          open={Boolean(detailAccount)}
          onClose={() => setDetailAccountId(null)}
          width={isMobile ? '100%' : 560}
          title={
            detailAccount ? (
              <Space wrap size={8}>
                <span>{detailAccount.name}</span>
                {renderSourceTag(detailAccount.source)}
                {renderPlanTag(detailAccount)}
              </Space>
            ) : null
          }
        >
          {detailAccount && (
            <Space direction="vertical" size={16} style={{ width: '100%' }}>
              <Space wrap size={8}>
                <Button
                  size="small"
                  icon={<EditOutlined />}
                  onClick={() => setEditingAccount(detailAccount)}
                >
                  {lang === 'zh' ? '编辑账户' : 'Edit'}
                </Button>
                <Button
                  size="small"
                  icon={<SafetyCertificateOutlined />}
                  loading={probingId === detailAccount.id}
                  onClick={() => handleProbe(detailAccount.id, false)}
                >
                  {lang === 'zh' ? '检测能力' : 'Detect'}
                </Button>
                {(detailAccount.profile?.account_type === 'free_plan' ||
                  detailAccount.profile?.account_type === 'scp_restricted') && (
                  <Popconfirm
                    title={
                      lang === 'zh'
                        ? '低频扫描全部 17 个默认商业地区，确认该账号是否还有其他可用地区？'
                        : 'Gently scan all 17 commercial regions to find additional allowed regions?'
                    }
                    onConfirm={() => handleProbe(detailAccount.id, true)}
                  >
                    <Button
                      size="small"
                      icon={<RadarChartOutlined />}
                      loading={probingId === detailAccount.id}
                    >
                      {lang === 'zh' ? '完整扫区' : 'Scan All Regions'}
                    </Button>
                  </Popconfirm>
                )}
                {detailAccount.source !== 'env' && (
                  <RemoveAccount zh={zh} name={detailAccount.name}
                    identity={'AWS · ' + (detailAccount.account_id || detailAccount.access_key_preview)}
                    onConfirm={() => handleDelete(detailAccount.id)}
                  >
                    <Button size="small" danger icon={<DeleteOutlined />}>
                      {zh ? '移除' : 'Remove'}
                    </Button>
                  </RemoveAccount>
                )}
              </Space>

              <Descriptions
                bordered
                size="small"
                column={1}
                title={lang === 'zh' ? '身份与凭据信息' : 'Identity & Credentials'}
              >
                <Descriptions.Item label={lang === 'zh' ? '云上运行服务' : 'Active Cloud Services'}>
                  <Space direction="vertical" size={6}>
                    <Space wrap size={8}>
                      {renderActiveServicesCell(detailAccount, true)}
                      <Button
                        size="small"
                        icon={<ReloadOutlined />}
                        loading={
                          checkingAllServices || Boolean(checkingServiceIds[detailAccount.id])
                        }
                        onClick={() => handleCheckActiveServices([detailAccount.id])}
                      >
                        {lang === 'zh' ? '刷新' : 'Refresh'}
                      </Button>
                    </Space>
                    {activeServicesMap[detailAccount.id]?.checked_at && (
                      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                        {lang === 'zh' ? '检测区域：' : 'Region: '}
                        {activeServicesMap[detailAccount.id].region} ·{' '}
                        {activeServicesMap[detailAccount.id].checked_at
                          .replace('T', ' ')
                          .slice(0, 19)}
                      </Typography.Text>
                    )}
                  </Space>
                </Descriptions.Item>
                <Descriptions.Item label="Access Key">
                  <Typography.Text code copyable>
                    {detailAccount.access_key_preview}
                  </Typography.Text>
                </Descriptions.Item>
                <Descriptions.Item label={lang === 'zh' ? 'AWS 账号 ID' : 'AWS Account ID'}>
                  {detailAccount.account_id ? (
                    <Typography.Text code copyable>
                      {detailAccount.account_id}
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary">-</Typography.Text>
                  )}
                </Descriptions.Item>
                <Descriptions.Item label={lang === 'zh' ? 'AWS 身份 (STS ARN)' : 'AWS Identity (STS ARN)'}>
                  {detailAccount.arn ? (
                    <Typography.Text code copyable style={{ wordBreak: 'break-all' }}>
                      {detailAccount.arn}
                    </Typography.Text>
                  ) : (
                    <Typography.Text type="secondary">
                      {lang === 'zh' ? '未检测（点击上方「检测能力」获取）' : 'Not verified yet'}
                    </Typography.Text>
                  )}
                </Descriptions.Item>
                <Descriptions.Item label={lang === 'zh' ? '出口代理（账号隔离）' : 'Egress Proxy'}>
                  <Space direction="vertical" size={6}>
                    <Space wrap size={8}>
                      {detailAccount.proxy_name ? (
                        <Tag color="purple" icon={<ApiOutlined />} style={{ margin: 0 }}>
                          {detailAccount.proxy_name}
                        </Tag>
                      ) : (
                        <Tag color="success" style={{ margin: 0 }}>
                          {lang === 'zh' ? '本机直连出口' : 'Direct Server Egress'}
                        </Tag>
                      )}
                      <Button
                        size="small"
                        icon={<RadarChartOutlined />}
                        loading={checkingAccountIp}
                        onClick={() => handleCheckAccountIp(detailAccount)}
                      >
                        {lang === 'zh' ? '实测出口 IP' : 'Test Egress IP'}
                      </Button>
                    </Space>
                    {(() => {
                      const ipRes = accountIpResult[`${detailAccount.id}:${detailAccount.proxy_id || 'direct'}`];
                      if (!ipRes) return null;
                      const loc = [ipRes.country, ipRes.region, ipRes.city].filter(Boolean).join(' · ');
                      return (
                        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                          {ipRes.ip}
                          {loc ? ` · ${loc}` : ''}
                          {ipRes.latency_ms != null
                            ? ` · AWS API ${ipRes.latency_ms} ms`
                            : ipRes.aws_reachable === false
                              ? ` · ${lang === 'zh' ? 'AWS API 不可达' : 'AWS Unreachable'}`
                              : ''}
                        </Typography.Text>
                      );
                    })()}
                  </Space>
                </Descriptions.Item>
                <Descriptions.Item label={lang === 'zh' ? '默认区域' : 'Default Region'}>
                  <Tag>{detailAccount.default_region}</Tag>
                </Descriptions.Item>
                <Descriptions.Item label={lang === 'zh' ? '添加时间' : 'Created At'}>
                  {detailAccount.created_at ? detailAccount.created_at.replace('T', ' ').slice(0, 19) : '-'}
                </Descriptions.Item>
                <Descriptions.Item label={lang === 'zh' ? '备注' : 'Note'}>
                  {detailAccount.note ? (
                    <Typography.Text style={{ whiteSpace: 'pre-wrap' }}>{detailAccount.note}</Typography.Text>
                  ) : (
                    <Typography.Text type="secondary">-</Typography.Text>
                  )}
                </Descriptions.Item>
              </Descriptions>

              {detailAccount.profile ? (
                <Descriptions
                  bordered
                  size="small"
                  column={1}
                  title={lang === 'zh' ? '账号能力画像' : 'Account Capabilities'}
                >
                  <Descriptions.Item label={lang === 'zh' ? '套餐类型' : 'Plan Type'}>
                    {renderPlanTag(detailAccount) || detailAccount.profile.account_type}
                  </Descriptions.Item>
                  {detailAccount.profile.plan_remaining_credits != null && (
                    <Descriptions.Item label={lang === 'zh' ? '剩余赠金' : 'Remaining Credits'}>
                      <Typography.Text strong>
                        ${detailAccount.profile.plan_remaining_credits.toFixed(2)}
                      </Typography.Text>
                      {detailAccount.profile.plan_expiration && (
                        <Typography.Text type="secondary" style={{ marginLeft: 8 }}>
                          ({lang === 'zh' ? '到期' : 'Expires'} {detailAccount.profile.plan_expiration})
                        </Typography.Text>
                      )}
                    </Descriptions.Item>
                  )}
                  <Descriptions.Item label={lang === 'zh' ? 'Spot 竞价实例' : 'Spot Instances'}>
                    {detailAccount.profile.spot_allowed ? (
                      <Tag color="green">{lang === 'zh' ? '支持' : 'Allowed'}</Tag>
                    ) : (
                      <Tag color="red">{lang === 'zh' ? '不支持' : 'Restricted'}</Tag>
                    )}
                  </Descriptions.Item>
                  {detailAccount.profile.allowed_ec2_regions.length > 0 && (
                    <Descriptions.Item label={lang === 'zh' ? 'EC2 可用区域' : 'Allowed EC2 Regions'}>
                      <Space wrap size={4}>
                        {detailAccount.profile.allowed_ec2_regions.map((reg) => (
                          <Tag key={reg} style={{ margin: 0 }}>
                            {reg}
                          </Tag>
                        ))}
                      </Space>
                    </Descriptions.Item>
                  )}
                  {detailAccount.profile.restricted_to_free_tier &&
                    detailAccount.profile.allowed_ec2_instance_types.length > 0 && (
                      <Descriptions.Item
                        label={
                          lang === 'zh'
                            ? `可用机型 (${detailAccount.profile.allowed_ec2_instance_types.length} 款)`
                            : `Allowed Types (${detailAccount.profile.allowed_ec2_instance_types.length})`
                        }
                      >
                        <Space wrap size={4}>
                          {detailAccount.profile.allowed_ec2_instance_types.slice(0, 12).map((t) => (
                            <Tag key={t.instance_type} style={{ margin: 0 }}>
                              {t.instance_type}
                            </Tag>
                          ))}
                          {detailAccount.profile.allowed_ec2_instance_types.length > 12 && (
                            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                              +{detailAccount.profile.allowed_ec2_instance_types.length - 12}
                            </Typography.Text>
                          )}
                        </Space>
                      </Descriptions.Item>
                    )}
                  <Descriptions.Item label={lang === 'zh' ? '上次检测' : 'Last Probed'}>
                    {detailAccount.profile.probed_at
                      ? detailAccount.profile.probed_at.replace('T', ' ').slice(0, 19)
                      : '-'}
                  </Descriptions.Item>
                </Descriptions>
              ) : (
                <Alert
                  type="info"
                  showIcon
                  message={
                    lang === 'zh'
                      ? '尚未检测账号能力画像'
                      : 'Account capabilities not probed yet'
                  }
                  description={
                    lang === 'zh'
                      ? '点击上方「检测能力」可识别账号类型（Free Plan / 标准版）、AWS 身份 ARN、赠金余额与可用限制。'
                      : 'Click Detect above to inspect account plan type, STS ARN, credits, and restrictions.'
                  }
                />
              )}
            </Space>
          )}
        </Drawer>

        {/* Edit Account Modal */}
        <ModalForm
          key={editingAccount?.id || 'edit-empty'}
          open={Boolean(editingAccount)}
          onOpenChange={(open) => {
            if (!open) {
              setEditingAccount(null);
              setRotateCreds(false);
            }
          }}
          title={
            lang === 'zh'
              ? `编辑账户${editingAccount ? `：${editingAccount.name}` : ''}`
              : `Edit Account${editingAccount ? `: ${editingAccount.name}` : ''}`
          }
          modalProps={{ destroyOnClose: true }}
          initialValues={
            editingAccount
              ? {
                  name: editingAccount.name,
                  default_region: editingAccount.default_region,
                  proxy_id: editingAccount.proxy_id || undefined,
                  note: editingAccount.note || '',
                  clear_session_token: false,
                }
              : undefined
          }
          onFinish={async (values: any) => {
            if (!editingAccount) return false;
            try {
              await api.updateAccount(editingAccount.id, {
                name: values.name,
                default_region: values.default_region,
                note: values.note ?? '',
                proxy_id: values.proxy_id || '',
                access_key_id: rotateCreds && values.access_key_id ? values.access_key_id : undefined,
                secret_access_key:
                  rotateCreds && values.secret_access_key ? values.secret_access_key : undefined,
                session_token:
                  rotateCreds && values.session_token ? values.session_token : undefined,
                clear_session_token: rotateCreds && Boolean(values.clear_session_token),
              });
              if (rotateCreds) clearAwsInventory(editingAccount.id);
              if (rotateCreds || editingAccount.default_region !== values.default_region)
                clearServiceStatus(editingAccount.id);
              message.success(lang === 'zh' ? '账户信息已更新' : 'Account updated');
              setEditingAccount(null);
              setRotateCreds(false);
              await onRefresh();
              return true;
            } catch (e: any) {
              message.error(e.message);
              return false;
            }
          }}
        >
          <ProFormText
            name="name"
            label={lang === 'zh' ? '账户名称' : 'Account Name'}
            rules={[{ required: true }]}
          />
          <ProFormSelect
            name="default_region"
            label={lang === 'zh' ? '默认区域' : 'Default Region'}
            options={regionSelectProps.options as any}
            showSearch
            rules={[{ required: true }]}
            fieldProps={{
              filterOption: regionSelectProps.filterOption,
              optionRender: regionSelectProps.optionRender,
            }}
          />
          <ProFormSelect
            name="proxy_id"
            label={lang === 'zh' ? '出口代理（账号隔离）' : 'Egress Proxy (Isolation)'}
            placeholder={lang === 'zh' ? '不选择则使用本机直连出口' : 'Direct server egress if empty'}
            allowClear
            showSearch
            options={proxyOptions}
            extra={
              <Space size={8}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  {lang === 'zh'
                    ? '不同账户可分配不同 SOCKS5 代理，清空即恢复本机出口。'
                    : 'Assign a dedicated proxy per account; clear for direct egress.'}
                </Typography.Text>
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0, height: 'auto' }}
                  onClick={() => {
                    setEditingAccount(null);
                    onManageProxies();
                  }}
                >
                  {lang === 'zh' ? '管理代理池 →' : 'Manage Proxies →'}
                </Button>
              </Space>
            }
          />
          <ProFormTextArea
            name="note"
            label={lang === 'zh' ? '备注' : 'Note'}
            placeholder={
              lang === 'zh'
                ? '例如：新加坡新号、赠金余量与到期时间、用途说明等（将在顶栏切号器与开机弹窗中展示）'
                : 'Notes shown in the header account switcher and launch dialogs'
            }
            fieldProps={{ rows: 3, maxLength: 300, showCount: true }}
          />
          {editingAccount?.source === 'env' ? (
            <Alert
              type="info"
              showIcon
              message={
                lang === 'zh'
                  ? '该账户的 Access Key / Secret Key 由服务器 .env 文件提供；此处修改的名称、默认区域与备注会自动保存在本地加密存储中。'
                  : 'Credentials for the .env account come from server .env. Name, region, and note changes are saved locally.'
              }
            />
          ) : (
            <>
              <Divider style={{ margin: '12px 0' }} />
              <Space style={{ marginBottom: 12 }}>
                <Switch checked={rotateCreds} onChange={setRotateCreds} size="small" />
                <Typography.Text>
                  {lang === 'zh'
                    ? '修改 / 轮换 Access Key 密钥（默认关闭，防止浏览器自动填充误改）'
                    : 'Rotate Access Key credentials (off by default to prevent browser autofill)'}
                </Typography.Text>
              </Space>
              {rotateCreds && (
                <>
                  <ProFormText
                    name="access_key_id"
                    label="Access Key ID"
                    fieldProps={{ autoComplete: 'off' }}
                    rules={[
                      {
                        pattern: /^[A-Za-z0-9]{16,128}$/,
                        message:
                          lang === 'zh'
                            ? '请输入有效的 AWS Access Key ID（至少 16 位字母数字，如 AKIA...）'
                            : 'Enter a valid AWS Access Key ID (16+ alphanumeric chars)',
                      },
                    ]}
                    placeholder={
                      editingAccount
                        ? `${lang === 'zh' ? '当前' : 'Current'}: ${editingAccount.access_key_preview}（${lang === 'zh' ? '留空不修改' : 'leave blank to keep'}）`
                        : 'AKIA...'
                    }
                  />
                  <ProFormText.Password
                    name="secret_access_key"
                    label="Secret Access Key"
                    fieldProps={{ autoComplete: 'new-password' }}
                    placeholder={lang === 'zh' ? '留空则保持原 Secret Key 不变' : 'Leave blank to keep existing'}
                  />
                  <ProFormText.Password
                    name="session_token"
                    label={lang === 'zh' ? 'Session Token (可选)' : 'Session Token (Optional)'}
                    fieldProps={{ autoComplete: 'new-password' }}
                    placeholder={lang === 'zh' ? '留空不修改' : 'Leave blank to keep'}
                  />
                  <ProFormSwitch
                    name="clear_session_token"
                    label={lang === 'zh' ? '清除已保存的 Session Token' : 'Clear existing Session Token'}
                  />
                </>
              )}
            </>
          )}
        </ModalForm>
      </ProCard>

      <ProCard
        title={lang === 'zh' ? '临时账户' : 'Temporary Account'}
        bordered
        headerBordered
      >
        <Typography.Paragraph type="secondary">
          {zh ? '临时账户仅保存在进程内存中，服务重启后失效。' : 'Temporary accounts are kept in memory until the service restarts.'}
        </Typography.Paragraph>
        <ProForm
          autoFocusFirstInput={false}
          layout="vertical"
          submitter={{
            searchConfig: {
              submitText: lang === 'zh' ? '使用此账户' : 'Use This Account',
            },
            resetButtonProps: { style: { display: 'none' } },
            submitButtonProps: {
              icon: <CheckCircleOutlined />,
              loading: tempLoading,
            },
          }}
          initialValues={{ default_region: defaultRegion || 'ap-southeast-1' }}
          onFinish={async (values) => {
            setTempLoading(true);
            try {
              const saved = await api.setTempAccount(values as any);
              clearAwsInventory(saved.id);
              clearServiceStatus(saved.id);
              const autoFixed =
                values.default_region && saved.default_region !== values.default_region
                  ? saved.default_region
                  : null;
              message.success(formatProbeSummary(saved, autoFixed), 5);
              await onRefresh();
            } catch (e: any) {
              message.error(e.message);
            } finally {
              setTempLoading(false);
            }
          }}
        >
          <ProForm.Group>
            <ProFormText
              name="access_key_id"
              label="Access Key ID"
              width="md"
              placeholder="AKIA..."
              fieldProps={{ prefix: <KeyOutlined />, autoComplete: 'off' }}
              rules={[{ required: true }]}
            />
            <ProFormText.Password
              name="secret_access_key"
              label="Secret Access Key"
              width="md"
              fieldProps={{ autoComplete: 'new-password' }}
              rules={[{ required: true }]}
            />
            <ProFormSelect
              name="default_region"
              label={lang === 'zh' ? '默认区域' : 'Default Region'}
              width="md"
              options={regionSelectProps.options as any}
              showSearch
              fieldProps={{
                filterOption: regionSelectProps.filterOption,
                optionRender: regionSelectProps.optionRender,
              }}
            />
            <ProFormSelect
              name="proxy_id"
              label={lang === 'zh' ? '出口代理（可选）' : 'Egress Proxy (Optional)'}
              width="md"
              allowClear
              showSearch
              options={proxyOptions}
              placeholder={lang === 'zh' ? '留空使用本机直连' : 'Direct if empty'}
            />
            <ProFormText
              name="note"
              label={lang === 'zh' ? '备注（可选）' : 'Note (Optional)'}
              width="md"
              placeholder={lang === 'zh' ? '临时用途备注' : 'Temporary session note'}
            />
          </ProForm.Group>
        </ProForm>
      </ProCard>
    </Space>
  );
};
