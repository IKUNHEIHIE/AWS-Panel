import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiOutlined,
  AuditOutlined,
  CloudDownloadOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  EditOutlined,
  GlobalOutlined,
  LockOutlined,
  LogoutOutlined,
  PlusOutlined,
  QrcodeOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SafetyOutlined,
} from '@ant-design/icons';
import {
  ModalForm,
  ProCard,
  ProDescriptions,
  ProForm,
  ProFormDigit,
  ProFormSelect,
  ProFormSwitch,
  ProFormText,
  ProTable,
  StatisticCard,
} from '@ant-design/pro-components';
import type { ProColumns } from '@ant-design/pro-components';
import {
  Alert,
  App,
  Badge,
  Button,
  Col,
  Divider,
  Form,
  Grid,
  Input,
  Modal,
  Popconfirm,
  QRCode,
  Row,
  Select,
  Space,
  Switch,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import dayjs from 'dayjs';
import { api, formatDuration } from '../api';
import { readSession, writeSession } from '../storage';
import type { AuditLogEntry, CheckIpResult, SavedProxySummary } from '../types';

interface Props {
  lang: 'zh' | 'en';
  authEnabled?: boolean;
  proxies: SavedProxySummary[];
  onRefreshAll: () => Promise<void>;
}

type SettingsTabKey = 'network' | 'security' | 'audit' | 'system';

export const SettingsPage: React.FC<Props> = ({ lang, authEnabled, proxies, onRefreshAll }) => {
  const { message } = App.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;

  // Persisted active tab
  const [activeTab, setActiveTabState] = useState<SettingsTabKey>(
    () =>
      readSession<{ tab: SettingsTabKey }>('awspanel_settings_tab', { tab: 'network' }).tab ||
      'network'
  );
  const setActiveTab = (t: SettingsTabKey) => {
    setActiveTabState(t);
    writeSession('awspanel_settings_tab', { tab: t });
  };

  // Network & Multi-Proxy Pool state
  const [addProxyOpen, setAddProxyOpen] = useState(false);
  const [addInputMode, setAddInputMode] = useState<'manual' | 'link'>('manual');
  const [editingProxy, setEditingProxy] = useState<SavedProxySummary | null>(null);
  const [testingProxyId, setTestingProxyId] = useState<string | null>(null);
  const [proxyTestResults, setProxyTestResults] = useState<Record<string, CheckIpResult>>(
    () =>
      readSession<{ map: Record<string, CheckIpResult> }>('awspanel_proxy_test_results', {
        map: {},
      }).map
  );
  const [checkingDirectIp, setCheckingDirectIp] = useState(false);
  const [directIpInfo, setDirectIpInfo] = useState<CheckIpResult | null>(
    () => readSession<{ ipInfo: CheckIpResult | null }>('awspanel_settings_direct_ip', { ipInfo: null }).ipInfo
  );

  // Security state
  const [pwdForm] = ProForm.useForm();
  const [changingPwd, setChangingPwd] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);

  // 2FA (TOTP) state
  const [twoFaStatus, setTwoFaStatus] = useState<{
    enabled: boolean;
    enabled_at?: string | null;
    remaining_recovery_codes: number;
    env_bypass: boolean;
  } | null>(null);
  const [twoFaLoading, setTwoFaLoading] = useState(false);
  const [setup2faOpen, setSetup2faOpen] = useState(false);
  const [setup2faData, setSetup2faData] = useState<{
    secret: string;
    otpauth_uri: string;
    issuer: string;
    account: string;
  } | null>(null);
  const [setup2faBusy, setSetup2faBusy] = useState(false);
  const [disable2faOpen, setDisable2faOpen] = useState(false);
  const [regen2faOpen, setRegen2faOpen] = useState(false);
  const [recoveryCodesModal, setRecoveryCodesModal] = useState<string[] | null>(null);

  // Audit logs state
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [auditLoading, setAuditLoading] = useState(false);
  const [auditModule, setAuditModule] = useState<string>('all');
  const [auditKeyword, setAuditKeyword] = useState<string>('');
  const [auditFailedOnly, setAuditFailedOnly] = useState<boolean>(false);

  // System & Backup state
  const [sysInfo, setSysInfo] = useState<any>(null);
  const [sysLoading, setSysLoading] = useState(false);
  const [exporting, setExporting] = useState(false);

  const loadAuditLogs = useCallback(async () => {
    setAuditLoading(true);
    try {
      const logs = await api.listAuditLogs(200);
      setAuditLogs(logs);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setAuditLoading(false);
    }
  }, [message]);

  const loadSystemInfo = useCallback(async () => {
    setSysLoading(true);
    try {
      const info = await api.getSystemInfo();
      setSysInfo(info);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setSysLoading(false);
    }
  }, [message]);

  const load2faStatus = useCallback(async () => {
    setTwoFaLoading(true);
    try {
      const res = await api.get2faStatus();
      setTwoFaStatus({
        enabled: res.enabled,
        enabled_at: res.enabled_at,
        remaining_recovery_codes: res.remaining_recovery_codes,
        env_bypass: res.env_bypass,
      });
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setTwoFaLoading(false);
    }
  }, [message]);

  const handleOpen2faSetup = async () => {
    setSetup2faBusy(true);
    try {
      const res = await api.setup2fa();
      setSetup2faData(res);
      setSetup2faOpen(true);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setSetup2faBusy(false);
    }
  };

  const handleDownloadRecoveryCodes = (codes: string[]) => {
    const content = [
      'AWS Panel - 2FA One-Time Recovery Codes',
      `Generated: ${dayjs().format('YYYY-MM-DD HH:mm:ss')}`,
      'Each code can only be used once. Store them in a safe offline location.',
      '',
      ...codes,
      '',
    ].join('\n');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `awspanel-2fa-recovery-codes-${dayjs().format('YYYYMMDD')}.txt`;
    a.click();
    URL.revokeObjectURL(url);
  };

  useEffect(() => {
    if (activeTab === 'security') {
      if (authEnabled) load2faStatus();
    }
    if (activeTab === 'audit') loadAuditLogs();
    if (activeTab === 'system') loadSystemInfo();
  }, [activeTab, authEnabled, load2faStatus, loadAuditLogs, loadSystemInfo]);

  const handleCheckDirectIp = async () => {
    setCheckingDirectIp(true);
    try {
      const res = await api.checkIp();
      setDirectIpInfo(res);
      writeSession('awspanel_settings_direct_ip', { ipInfo: res });
      message.success(
        lang === 'zh'
          ? `本机直连出口 IP：${res.ip}${res.latency_ms != null ? `（AWS API ${res.latency_ms} ms）` : ''}`
          : `Direct Egress IP: ${res.ip}`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setCheckingDirectIp(false);
    }
  };

  const handleTestProxy = async (p: SavedProxySummary) => {
    setTestingProxyId(p.id);
    try {
      const res = await api.testProxy(p.id);
      setProxyTestResults((prev) => {
        const next = { ...prev, [p.id]: res };
        writeSession('awspanel_proxy_test_results', { map: next });
        return next;
      });
      message.success(
        lang === 'zh'
          ? `${p.name} 连通正常，出口 IP：${res.ip}${res.latency_ms != null ? `（AWS API ${res.latency_ms} ms）` : res.aws_reachable === false ? '（AWS API 不可达）' : ''}`
          : `${p.name} OK, Egress IP: ${res.ip}`
      );
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setTestingProxyId(null);
    }
  };

  const handleDeleteProxy = async (id: string) => {
    try {
      await api.deleteProxy(id);
      setProxyTestResults((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        delete next[id];
        writeSession('awspanel_proxy_test_results', { map: next });
        return next;
      });
      message.success(lang === 'zh' ? '代理节点已删除' : 'Proxy deleted');
      await onRefreshAll();
    } catch (e: any) {
      message.error(e.message);
    }
  };

  const proxyColumns: ProColumns<SavedProxySummary>[] = [
    {
      title: lang === 'zh' ? '代理名称' : 'Name',
      dataIndex: 'name',
      render: (_, r) => (
        <Space direction="vertical" size={2}>
          <Typography.Text strong>{r.name}</Typography.Text>
          {r.note && (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {r.note}
            </Typography.Text>
          )}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '协议与地址' : 'Endpoint',
      dataIndex: 'host',
      render: (_, r) => (
        <Space wrap size={6}>
          <Tag color={r.proxy_type === 'socks5' ? 'purple' : 'blue'} style={{ margin: 0 }}>
            {r.proxy_type.toUpperCase()}
          </Tag>
          <Typography.Text code copyable={{ text: `${r.host}:${r.port}` }}>
            {r.host}:{r.port}
          </Typography.Text>
          {r.has_auth && (
            <Tooltip title={`${lang === 'zh' ? '认证用户' : 'User'}: ${r.username}`}>
              <Tag color="gold" style={{ margin: 0 }}>
                {lang === 'zh' ? '认证' : 'Auth'}
              </Tag>
            </Tooltip>
          )}
        </Space>
      ),
    },
    {
      title: lang === 'zh' ? '已绑定账户' : 'Bound Accounts',
      dataIndex: 'bound_accounts',
      render: (_, r) =>
        r.bound_accounts.length > 0 ? (
          <Space wrap size={4}>
            {r.bound_accounts.map((name) => (
              <Tag key={name} color="geekblue" style={{ margin: 0 }}>
                {name}
              </Tag>
            ))}
          </Space>
        ) : (
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {lang === 'zh' ? '未分配' : 'Unassigned'}
          </Typography.Text>
        ),
    },
    {
      title: lang === 'zh' ? '出口检测' : 'Egress Check',
      key: 'test_result',
      render: (_, r) => {
        const res = proxyTestResults[r.id];
        if (!res) {
          return (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {lang === 'zh' ? '未测试' : 'Not tested'}
            </Typography.Text>
          );
        }
        const loc = [res.country, res.region, res.city].filter(Boolean).join(' · ');
        return (
          <Space direction="vertical" size={2}>
            <Space wrap size={6}>
              <Tag color="success" style={{ margin: 0 }}>
                {res.ip}
              </Tag>
              {res.latency_ms != null ? (
                <Tooltip title={`HTTPS RTT -> ${res.aws_endpoint || 'sts.amazonaws.com'}`}>
                  <Tag
                    color={res.latency_ms < 350 ? 'green' : res.latency_ms < 800 ? 'blue' : 'orange'}
                    style={{ margin: 0 }}
                  >
                    AWS API {res.latency_ms} ms
                  </Tag>
                </Tooltip>
              ) : res.aws_reachable === false ? (
                <Tag color="red" style={{ margin: 0 }}>
                  {lang === 'zh' ? 'AWS API 不可达' : 'AWS Unreachable'}
                </Tag>
              ) : null}
            </Space>
            {loc && (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {loc}
              </Typography.Text>
            )}
          </Space>
        );
      },
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      key: 'actions',
      width: 220,
      render: (_, r) => (
        <Space size={6} wrap={isMobile}>
          <Button
            size="small"
            icon={<RadarChartOutlined />}
            loading={testingProxyId === r.id}
            onClick={() => handleTestProxy(r)}
          >
            {lang === 'zh' ? '测试' : 'Test'}
          </Button>
          <Button
            size="small"
            icon={<EditOutlined />}
            onClick={() => setEditingProxy(r)}
          >
            {lang === 'zh' ? '编辑' : 'Edit'}
          </Button>
          <Tooltip
            title={
              r.bound_accounts.length > 0
                ? lang === 'zh'
                  ? `正被 ${r.bound_accounts.join('、')} 使用，请先在账户编辑中解绑`
                  : `Bound to ${r.bound_accounts.join(', ')}; unbind first`
                : undefined
            }
          >
            <span>
              <Popconfirm
                disabled={r.bound_accounts.length > 0}
                title={lang === 'zh' ? '确认删除该代理节点？' : 'Delete this proxy?'}
                onConfirm={() => handleDeleteProxy(r.id)}
              >
                <Button
                  size="small"
                  danger
                  icon={<DeleteOutlined />}
                  disabled={r.bound_accounts.length > 0}
                />
              </Popconfirm>
            </span>
          </Tooltip>
        </Space>
      ),
    },
  ];

  const handleExportBackup = async () => {
    setExporting(true);
    try {
      const res = await api.exportBackup();
      const blob = new Blob([JSON.stringify(res, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `awspanel-backup-${dayjs().format('YYYYMMDD-HHmmss')}.enc.json`;
      a.click();
      URL.revokeObjectURL(url);
      message.success(lang === 'zh' ? '加密配置备份已下载' : 'Encrypted backup downloaded');
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setExporting(false);
    }
  };

  const filteredAuditLogs = useMemo(() => {
    const kw = auditKeyword.trim().toLowerCase();
    return auditLogs.filter((entry) => {
      if (auditFailedOnly && entry.ok) return false;
      if (auditModule !== 'all') {
        if (auditModule === 'firewall') {
          if (!entry.action.includes('firewall') && !entry.action.includes('open_sg')) return false;
        } else if (auditModule === 'misc') {
          if (!entry.action.startsWith('accounts:') && !entry.action.startsWith('settings:')) return false;
        } else if (!entry.action.startsWith(`${auditModule}:`)) {
          return false;
        }
      }
      if (kw) {
        const hay = `${entry.action} ${entry.region} ${entry.target} ${entry.detail}`.toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
  }, [auditLogs, auditModule, auditKeyword, auditFailedOnly]);

  const auditColumns: ProColumns<AuditLogEntry>[] = [
    {
      title: lang === 'zh' ? '时间' : 'Time',
      dataIndex: 'timestamp',
      width: 170,
      render: (_, r) => dayjs(r.timestamp).format('YYYY-MM-DD HH:mm:ss'),
    },
    {
      title: lang === 'zh' ? '状态' : 'Result',
      dataIndex: 'ok',
      width: 80,
      render: (_, r) =>
        r.ok ? (
          <Badge status="success" text={lang === 'zh' ? '成功' : 'OK'} />
        ) : (
          <Badge status="error" text={lang === 'zh' ? '失败' : 'Fail'} />
        ),
    },
    {
      title: lang === 'zh' ? '操作类型' : 'Action',
      dataIndex: 'action',
      width: 170,
      render: (_, r) => <Tag color="blue">{r.action}</Tag>,
    },
    {
      title: lang === 'zh' ? '区域' : 'Region',
      dataIndex: 'region',
      width: 125,
      render: (_, r) => (r.region && r.region !== '-' ? <Tag>{r.region}</Tag> : '-'),
    },
    {
      title: lang === 'zh' ? '目标资源' : 'Target',
      dataIndex: 'target',
      render: (_, r) => <Typography.Text code>{r.target}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '详情' : 'Detail',
      dataIndex: 'detail',
      ellipsis: true,
    },
  ];

  return (
    <ProCard
      bordered
      tabs={{
        activeKey: activeTab,
        onChange: (k) => setActiveTab(k as SettingsTabKey),
        items: [
          {
            key: 'network',
            label: (
              <Space size={6}>
                <GlobalOutlined />
                <span>{lang === 'zh' ? '代理池与网络' : 'Proxy Pool & Network'}</span>
              </Space>
            ),
            children: (
              <Space direction="vertical" size={16} style={{ width: '100%' }}>
                <Alert
                  type="info"
                  showIcon
                  message={
                    lang === 'zh'
                      ? '按 AWS 账户独立隔离出口 IP（防多号关联）'
                      : 'Per-Account Proxy Isolation'
                  }
                  description={
                    lang === 'zh'
                      ? '您可以在下方代理池添加多个 SOCKS5 / HTTP 代理（均采用 AES-256-GCM 加密保存，SOCKS5 自动使用 socks5h 远程 DNS 解析防泄露），然后前往「账户管理 → 编辑」为不同 AWS 账户分配不同代理；未分配代理的账户默认使用本机直连出口。'
                      : 'Add multiple SOCKS5 / HTTP proxies below (encrypted with AES-256-GCM; SOCKS5 uses socks5h remote DNS). Assign a proxy per account in Accounts -> Edit; unassigned accounts use direct server egress.'
                  }
                />

                <ProCard
                  bordered
                  size="small"
                  title={
                    <Space size={8}>
                      <GlobalOutlined />
                      <span>{lang === 'zh' ? '本机直连出口（未绑定代理账户使用）' : 'Server Direct Egress'}</span>
                    </Space>
                  }
                  extra={
                    <Button
                      size="small"
                      icon={<RadarChartOutlined />}
                      loading={checkingDirectIp}
                      onClick={handleCheckDirectIp}
                    >
                      {lang === 'zh' ? '检查本机 IP' : 'Check Direct IP'}
                    </Button>
                  }
                >
                  {directIpInfo ? (
                    <Space wrap size={12}>
                      <Tag color="success" style={{ margin: 0 }}>
                        {directIpInfo.ip}
                      </Tag>
                      <Typography.Text type="secondary">
                        {[directIpInfo.country, directIpInfo.region, directIpInfo.city]
                          .filter(Boolean)
                          .join(' · ') || '-'}
                      </Typography.Text>
                      {directIpInfo.org && (
                        <Typography.Text type="secondary">{directIpInfo.org}</Typography.Text>
                      )}
                      {directIpInfo.latency_ms != null ? (
                        <Tooltip title={`HTTPS RTT -> ${directIpInfo.aws_endpoint || 'sts.amazonaws.com'}`}>
                          <Tag
                            color={
                              directIpInfo.latency_ms < 350
                                ? 'green'
                                : directIpInfo.latency_ms < 800
                                  ? 'blue'
                                  : 'orange'
                            }
                            style={{ margin: 0 }}
                          >
                            AWS API {directIpInfo.latency_ms} ms
                          </Tag>
                        </Tooltip>
                      ) : directIpInfo.aws_reachable === false ? (
                        <Tag color="red" style={{ margin: 0 }}>
                          {lang === 'zh' ? 'AWS API 不可达' : 'AWS Unreachable'}
                        </Tag>
                      ) : null}
                    </Space>
                  ) : (
                    <Typography.Text type="secondary">
                      {lang === 'zh'
                        ? '点击右侧「检查本机 IP」探测当前服务器直连出口 IP 与归属地。'
                        : 'Click "Check Direct IP" to inspect the server direct egress IP.'}
                    </Typography.Text>
                  )}
                </ProCard>

                <ProCard
                  bordered
                  headerBordered
                  title={
                    <Space size={8}>
                      <ApiOutlined />
                      <span>{lang === 'zh' ? 'SOCKS5 / HTTP 代理池' : 'Proxy Pool'}</span>
                      <Tag>{proxies.length}</Tag>
                    </Space>
                  }
                  extra={
                    <Space>
                      <Button size="small" icon={<ReloadOutlined />} onClick={() => onRefreshAll()}>
                        {lang === 'zh' ? '刷新' : 'Refresh'}
                      </Button>
                      <Button
                        type="primary"
                        size="small"
                        icon={<PlusOutlined />}
                        onClick={() => {
                          setAddInputMode('manual');
                          setAddProxyOpen(true);
                        }}
                      >
                        {lang === 'zh' ? '新增代理' : 'Add Proxy'}
                      </Button>
                    </Space>
                  }
                >
                  <ProTable<SavedProxySummary>
                    rowKey="id"
                    columns={proxyColumns}
                    dataSource={proxies}
                    scroll={isMobile ? { x: 700 } : undefined}
                    search={false}
                    options={false}
                    pagination={false}
                    locale={{
                      emptyText:
                        lang === 'zh'
                          ? '暂未添加代理节点，点击右上角「新增代理」添加 SOCKS5 / HTTP 代理'
                          : 'No proxies yet. Click "Add Proxy" to add a SOCKS5 / HTTP proxy.',
                    }}
                  />
                </ProCard>

                {/* Add Proxy Modal */}
                <ModalForm
                  open={addProxyOpen}
                  onOpenChange={setAddProxyOpen}
                  title={lang === 'zh' ? '新增代理节点' : 'Add Proxy'}
                  modalProps={{ destroyOnClose: true, width: 560 }}
                  initialValues={{ proxy_type: 'socks5' }}
                  onFinish={async (vals: any) => {
                    try {
                      if (addInputMode === 'link') {
                        await api.addProxy({
                          name: vals.name || '',
                          link: vals.link || '',
                          note: vals.note || '',
                        });
                      } else {
                        await api.addProxy({
                          name: vals.name || '',
                          proxy_type: vals.proxy_type || 'socks5',
                          host: vals.host || '',
                          port: Number(vals.port || 0),
                          username: vals.username || '',
                          password: vals.password || '',
                          note: vals.note || '',
                        });
                      }
                      message.success(lang === 'zh' ? '代理节点已加密保存' : 'Proxy saved');
                      setAddProxyOpen(false);
                      await onRefreshAll();
                      return true;
                    } catch (e: any) {
                      message.error(e.message);
                      return false;
                    }
                  }}
                >
                  <ProFormText
                    name="name"
                    label={lang === 'zh' ? '代理名称（可选，留空自动按地址命名）' : 'Proxy Label (Optional)'}
                    placeholder={lang === 'zh' ? '例如：日本住宅 S5 / 账号A专用出口' : 'e.g. Tokyo SOCKS5'}
                  />
                  <Tabs
                    activeKey={addInputMode}
                    onChange={(k) => setAddInputMode(k as 'manual' | 'link')}
                    items={[
                      {
                        key: 'manual',
                        label: lang === 'zh' ? '手动填写（推荐 SOCKS5）' : 'Manual',
                        children: (
                          <>
                            <ProForm.Group>
                              <ProFormSelect
                                name="proxy_type"
                                label={lang === 'zh' ? '协议类型' : 'Protocol'}
                                width="xs"
                                options={[
                                  { label: 'SOCKS5', value: 'socks5' },
                                  { label: 'HTTP', value: 'http' },
                                  { label: 'HTTPS', value: 'https' },
                                ]}
                              />
                              <ProFormText
                                name="host"
                                label={lang === 'zh' ? '主机 / IP' : 'Host / IP'}
                                width="md"
                                placeholder="39.102.127.231"
                                rules={addInputMode === 'manual' ? [{ required: true }] : undefined}
                              />
                              <ProFormDigit
                                name="port"
                                label={lang === 'zh' ? '端口' : 'Port'}
                                width="xs"
                                min={1}
                                max={65535}
                                fieldProps={{ precision: 0 }}
                                placeholder="59152"
                                rules={addInputMode === 'manual' ? [{ required: true }] : undefined}
                              />
                            </ProForm.Group>
                            <ProForm.Group>
                              <ProFormText
                                name="username"
                                label={lang === 'zh' ? '用户名（可选）' : 'Username (Optional)'}
                                width="sm"
                                fieldProps={{ autoComplete: 'off' }}
                              />
                              <ProFormText.Password
                                name="password"
                                label={lang === 'zh' ? '密码（可选）' : 'Password (Optional)'}
                                width="sm"
                                fieldProps={{ autoComplete: 'new-password' }}
                              />
                            </ProForm.Group>
                          </>
                        ),
                      },
                      {
                        key: 'link',
                        label: lang === 'zh' ? '粘贴代理链接' : 'Paste Link',
                        children: (
                          <ProFormText
                            name="link"
                            label={lang === 'zh' ? '代理链接' : 'Proxy URL'}
                            placeholder="socks5://user:pass@39.102.127.231:59152 或 39.102.127.231:59152:user:pass"
                            rules={addInputMode === 'link' ? [{ required: true }] : undefined}
                          />
                        ),
                      },
                    ]}
                  />
                  <ProFormText
                    name="note"
                    label={lang === 'zh' ? '备注（可选）' : 'Note (Optional)'}
                    placeholder={lang === 'zh' ? '例如：运营商/归属地/到期时间' : 'e.g. ISP / region / notes'}
                  />
                </ModalForm>

                {/* Edit Proxy Modal */}
                <ModalForm
                  key={editingProxy?.id || 'edit-proxy-empty'}
                  open={Boolean(editingProxy)}
                  onOpenChange={(open) => !open && setEditingProxy(null)}
                  title={
                    editingProxy
                      ? lang === 'zh'
                        ? `编辑代理：${editingProxy.name}`
                        : `Edit Proxy: ${editingProxy.name}`
                      : ''
                  }
                  modalProps={{ destroyOnClose: true, width: 540 }}
                  initialValues={
                    editingProxy
                      ? {
                          name: editingProxy.name,
                          proxy_type: editingProxy.proxy_type,
                          host: editingProxy.host,
                          port: editingProxy.port,
                          username: editingProxy.username,
                          note: editingProxy.note,
                          clear_auth: false,
                        }
                      : undefined
                  }
                  onFinish={async (vals: any) => {
                    if (!editingProxy) return false;
                    try {
                      await api.updateProxy(editingProxy.id, {
                        name: vals.name,
                        proxy_type: vals.proxy_type,
                        host: vals.host,
                        port: Number(vals.port),
                        username: vals.username,
                        password: vals.password || undefined,
                        clear_auth: Boolean(vals.clear_auth),
                        note: vals.note ?? '',
                      });
                      message.success(lang === 'zh' ? '代理节点已更新' : 'Proxy updated');
                      setEditingProxy(null);
                      await onRefreshAll();
                      return true;
                    } catch (e: any) {
                      message.error(e.message);
                      return false;
                    }
                  }}
                >
                  <ProFormText
                    name="name"
                    label={lang === 'zh' ? '代理名称' : 'Proxy Name'}
                    rules={[{ required: true }]}
                  />
                  <ProForm.Group>
                    <ProFormSelect
                      name="proxy_type"
                      label={lang === 'zh' ? '协议类型' : 'Protocol'}
                      width="xs"
                      options={[
                        { label: 'SOCKS5', value: 'socks5' },
                        { label: 'HTTP', value: 'http' },
                        { label: 'HTTPS', value: 'https' },
                      ]}
                    />
                    <ProFormText
                      name="host"
                      label={lang === 'zh' ? '主机 / IP' : 'Host / IP'}
                      width="md"
                      rules={[{ required: true }]}
                    />
                    <ProFormDigit
                      name="port"
                      label={lang === 'zh' ? '端口' : 'Port'}
                      width="xs"
                      min={1}
                      max={65535}
                      fieldProps={{ precision: 0 }}
                      rules={[{ required: true }]}
                    />
                  </ProForm.Group>
                  <ProForm.Group>
                    <ProFormText
                      name="username"
                      label={lang === 'zh' ? '用户名' : 'Username'}
                      width="sm"
                      fieldProps={{ autoComplete: 'off' }}
                    />
                    <ProFormText.Password
                      name="password"
                      label={lang === 'zh' ? '新密码（留空保持不变）' : 'New Password (Optional)'}
                      width="sm"
                      fieldProps={{ autoComplete: 'new-password' }}
                      placeholder={lang === 'zh' ? '留空不修改原密码' : 'Leave blank to keep'}
                    />
                  </ProForm.Group>
                  <ProFormSwitch
                    name="clear_auth"
                    label={lang === 'zh' ? '清除认证信息（无密码代理）' : 'Clear Authentication'}
                  />
                  <ProFormText name="note" label={lang === 'zh' ? '备注' : 'Note'} />
                </ModalForm>
              </Space>
            ),
          },
          {
            key: 'security',
            label: (
              <Space size={6}>
                <SafetyOutlined />
                <span>{lang === 'zh' ? '安全设置' : 'Security'}</span>
              </Space>
            ),
            children: (
              <Space direction="vertical" size={20} style={{ width: '100%' }}>
                {authEnabled && (
                  <>
                    {/* Two-Factor Authentication (TOTP) Card */}
                    <ProCard
                      title={
                        <Space>
                          <SafetyCertificateOutlined />
                          <span>{lang === 'zh' ? '两步验证 (2FA / TOTP)' : 'Two-Factor Authentication (2FA)'}</span>
                          {twoFaStatus?.enabled ? (
                            <Badge status="success" text={lang === 'zh' ? '已开启' : 'Enabled'} />
                          ) : (
                            <Badge status="warning" text={lang === 'zh' ? '未开启' : 'Not Enabled'} />
                          )}
                        </Space>
                      }
                      bordered
                      headerBordered
                      loading={twoFaLoading && !twoFaStatus}
                      extra={
                        twoFaStatus?.enabled ? (
                          <Space>
                            <Button
                              size="small"
                              icon={<ReloadOutlined />}
                              onClick={() => setRegen2faOpen(true)}
                            >
                              {lang === 'zh' ? '重新生成恢复码' : 'Regenerate Codes'}
                            </Button>
                            <Button
                              size="small"
                              danger
                              onClick={() => setDisable2faOpen(true)}
                            >
                              {lang === 'zh' ? '关闭 2FA' : 'Disable 2FA'}
                            </Button>
                          </Space>
                        ) : (
                          <Button
                            type="primary"
                            icon={<QrcodeOutlined />}
                            loading={setup2faBusy}
                            onClick={handleOpen2faSetup}
                          >
                            {lang === 'zh' ? '开启两步验证 (2FA)' : 'Enable 2FA'}
                          </Button>
                        )
                      }
                    >
                      <Space direction="vertical" size={12} style={{ width: '100%' }}>
                        {twoFaStatus?.env_bypass && (
                          <Alert
                            type="warning"
                            showIcon
                            message={
                              lang === 'zh'
                                ? '检测到服务端环境变量 DISABLE_2FA=true，当前登录已临时跳过两步验证！完成恢复后请务必移除该变量并重启服务。'
                                : 'DISABLE_2FA=true is active on the server. Remove it and restart after recovery.'
                            }
                          />
                        )}
                        {twoFaStatus?.enabled ? (
                          <Space wrap size={16}>
                            <Tag color="success">
                              {lang === 'zh' ? 'TOTP 动态口令保护中' : 'Protected by TOTP'}
                            </Tag>
                            {twoFaStatus.enabled_at && (
                              <Typography.Text type="secondary">
                                {lang === 'zh' ? '开启时间：' : 'Enabled at: '}
                                {dayjs(twoFaStatus.enabled_at).format('YYYY-MM-DD HH:mm:ss')}
                              </Typography.Text>
                            )}
                            <Tag color={twoFaStatus.remaining_recovery_codes <= 2 ? 'orange' : 'blue'}>
                              {lang === 'zh'
                                ? `剩余恢复码：${twoFaStatus.remaining_recovery_codes} / 8`
                                : `Recovery Codes Left: ${twoFaStatus.remaining_recovery_codes} / 8`}
                            </Tag>
                          </Space>
                        ) : (
                          <Alert
                            type="info"
                            showIcon
                            message={
                              lang === 'zh'
                                ? '强烈建议开启 2FA：兼容 Google Authenticator、1Password、Bitwarden、Authy 等标准验证器。开启后登录除密码外还需输入 6 位动态验证码，并自动生成 8 个一次性恢复码以防设备丢失。'
                                : 'Highly recommended: works with Google Authenticator, 1Password, Bitwarden, and Authy. Generates 8 one-time recovery codes upon activation.'
                            }
                          />
                        )}
                      </Space>
                    </ProCard>

                    {/* Modal: Enable 2FA */}
                    <ModalForm
                      open={setup2faOpen}
                      onOpenChange={(open) => {
                        setSetup2faOpen(open);
                        if (!open) setSetup2faData(null);
                      }}
                      title={lang === 'zh' ? '绑定两步验证器 (TOTP)' : 'Set Up Two-Factor Authentication'}
                      width={520}
                      modalProps={{ destroyOnClose: true }}
                      submitter={{
                        searchConfig: {
                          submitText: lang === 'zh' ? '验证并开启 2FA' : 'Verify & Enable 2FA',
                        },
                      }}
                      onFinish={async (vals: any) => {
                        try {
                          const res = await api.enable2fa(vals.current_password, vals.code);
                          message.success(
                            lang === 'zh'
                              ? '2FA 已开启，其他设备的旧会话已自动失效！'
                              : '2FA enabled and other sessions revoked'
                          );
                          setSetup2faOpen(false);
                          setSetup2faData(null);
                          setRecoveryCodesModal(res.recovery_codes || []);
                          await load2faStatus();
                          return true;
                        } catch (e: any) {
                          message.error(e.message);
                          return false;
                        }
                      }}
                    >
                      {setup2faData && (
                        <Space direction="vertical" size={14} style={{ width: '100%', marginBottom: 16 }}>
                          <Alert
                            type="info"
                            showIcon
                            message={
                              lang === 'zh'
                                ? '第 1 步：使用 Google Authenticator / 1Password / Bitwarden 扫描下方二维码，或手动录入 Base32 密钥。'
                                : 'Step 1: Scan the QR code with your authenticator app, or enter the secret key manually.'
                            }
                          />
                          <div style={{ display: 'flex', justifyContent: 'center', padding: '8px 0' }}>
                            <QRCode
                              value={setup2faData.otpauth_uri}
                              size={184}
                              bgColor="#ffffff"
                              color="#000000"
                            />
                          </div>
                          <ProDescriptions
                            column={1}
                            bordered
                            size="small"
                            dataSource={setup2faData}
                            columns={[
                              { title: lang === 'zh' ? '账户' : 'Account', dataIndex: 'account' },
                              {
                                title: lang === 'zh' ? '手动录入密钥 (Base32)' : 'Secret Key (Base32)',
                                dataIndex: 'secret',
                                render: (_, r) => (
                                  <Typography.Text code copyable>
                                    {r.secret}
                                  </Typography.Text>
                                ),
                              },
                            ]}
                          />
                          <Divider style={{ margin: '4px 0' }} />
                          <Typography.Text type="secondary">
                            {lang === 'zh'
                              ? '第 2 步：输入当前管理员密码及验证器中显示的 6 位动态验证码以完成绑定。'
                              : 'Step 2: Enter your current password and the 6-digit code from your authenticator app.'}
                          </Typography.Text>
                        </Space>
                      )}
                      <ProFormText.Password
                        name="current_password"
                        label={lang === 'zh' ? '当前管理员密码' : 'Current Admin Password'}
                        rules={[{ required: true }]}
                      />
                      <Form.Item
                        name="code"
                        label={lang === 'zh' ? '6 位动态验证码' : '6-Digit Verification Code'}
                        rules={[
                          { required: true, message: lang === 'zh' ? '请输入 6 位验证码' : 'Enter 6-digit code' },
                        ]}
                      >
                        <Input.OTP length={6} />
                      </Form.Item>
                    </ModalForm>

                    {/* Modal: Disable 2FA */}
                    <ModalForm
                      open={disable2faOpen}
                      onOpenChange={setDisable2faOpen}
                      title={lang === 'zh' ? '关闭两步验证 (2FA)' : 'Disable Two-Factor Authentication'}
                      width={440}
                      modalProps={{ destroyOnClose: true }}
                      submitter={{
                        searchConfig: { submitText: lang === 'zh' ? '确认关闭' : 'Confirm Disable' },
                        submitButtonProps: { danger: true },
                      }}
                      onFinish={async (vals: any) => {
                        try {
                          await api.disable2fa(vals.current_password, vals.code);
                          message.success(lang === 'zh' ? '两步验证已关闭' : '2FA disabled');
                          setDisable2faOpen(false);
                          await load2faStatus();
                          return true;
                        } catch (e: any) {
                          message.error(e.message);
                          return false;
                        }
                      }}
                    >
                      <Alert
                        type="warning"
                        showIcon
                        style={{ marginBottom: 16 }}
                        message={
                          lang === 'zh'
                            ? '关闭 2FA 后仅凭密码即可登录，安全性会降低。请验证当前密码与动态验证码（或恢复码）。'
                            : 'Disabling 2FA lowers account security. Confirm with your password and a valid code.'
                        }
                      />
                      <ProFormText.Password
                        name="current_password"
                        label={lang === 'zh' ? '当前管理员密码' : 'Current Admin Password'}
                        rules={[{ required: true }]}
                      />
                      <ProFormText
                        name="code"
                        label={lang === 'zh' ? '6 位动态验证码或恢复码' : '6-Digit Code or Recovery Code'}
                        placeholder="123456 / XXXX-XXXX"
                        rules={[{ required: true }]}
                      />
                    </ModalForm>

                    {/* Modal: Regenerate Recovery Codes */}
                    <ModalForm
                      open={regen2faOpen}
                      onOpenChange={setRegen2faOpen}
                      title={lang === 'zh' ? '重新生成 2FA 恢复码' : 'Regenerate Recovery Codes'}
                      width={440}
                      modalProps={{ destroyOnClose: true }}
                      submitter={{
                        searchConfig: { submitText: lang === 'zh' ? '确认重新生成' : 'Regenerate' },
                      }}
                      onFinish={async (vals: any) => {
                        try {
                          const res = await api.regenerate2faRecoveryCodes(
                            vals.current_password,
                            vals.code
                          );
                          message.success(
                            lang === 'zh' ? '已生成 8 个新恢复码，旧恢复码已失效' : 'New recovery codes generated'
                          );
                          setRegen2faOpen(false);
                          setRecoveryCodesModal(res.recovery_codes || []);
                          await load2faStatus();
                          return true;
                        } catch (e: any) {
                          message.error(e.message);
                          return false;
                        }
                      }}
                    >
                      <Alert
                        type="info"
                        showIcon
                        style={{ marginBottom: 16 }}
                        message={
                          lang === 'zh'
                            ? '重新生成后，此前所有未使用的旧恢复码将立即作废。'
                            : 'All previously unused recovery codes will be invalidated.'
                        }
                      />
                      <ProFormText.Password
                        name="current_password"
                        label={lang === 'zh' ? '当前管理员密码' : 'Current Admin Password'}
                        rules={[{ required: true }]}
                      />
                      <Form.Item
                        name="code"
                        label={lang === 'zh' ? '6 位动态验证码' : '6-Digit Verification Code'}
                        rules={[{ required: true }]}
                      >
                        <Input.OTP length={6} />
                      </Form.Item>
                    </ModalForm>

                    {/* Modal: Display Generated One-Time Recovery Codes */}
                    <Modal
                      open={Boolean(recoveryCodesModal)}
                      onCancel={() => setRecoveryCodesModal(null)}
                      title={lang === 'zh' ? '请立即妥善保存 2FA 恢复码' : 'Save Your 2FA Recovery Codes'}
                      footer={[
                        <Button
                          key="copy"
                          icon={<CopyOutlined />}
                          onClick={async () => {
                            if (!recoveryCodesModal) return;
                            await navigator.clipboard.writeText(recoveryCodesModal.join('\n'));
                            message.success(lang === 'zh' ? '已复制全部 8 个恢复码' : 'Copied all codes');
                          }}
                        >
                          {lang === 'zh' ? '复制全部' : 'Copy All'}
                        </Button>,
                        <Button
                          key="dl"
                          icon={<DownloadOutlined />}
                          onClick={() => recoveryCodesModal && handleDownloadRecoveryCodes(recoveryCodesModal)}
                        >
                          {lang === 'zh' ? '下载 .txt' : 'Download .txt'}
                        </Button>,
                        <Button key="ok" type="primary" onClick={() => setRecoveryCodesModal(null)}>
                          {lang === 'zh' ? '我已安全保存' : 'I Have Saved Them'}
                        </Button>,
                      ]}
                    >
                      <Space direction="vertical" size={14} style={{ width: '100%' }}>
                        <Alert
                          type="warning"
                          showIcon
                          message={
                            lang === 'zh'
                              ? '恢复码仅显示这一次！当手机丢失或无法获取动态验证码时，每个恢复码可一次性登录面板。'
                              : 'These codes are shown only once! Store them safely offline in case you lose your authenticator device.'
                          }
                        />
                        <Row gutter={[12, 12]}>
                          {(recoveryCodesModal || []).map((code) => (
                            <Col span={12} key={code}>
                              <ProCard bordered size="small" bodyStyle={{ textAlign: 'center', padding: '8px 12px' }}>
                                <Typography.Text code copyable style={{ fontSize: 15 }}>
                                  {code}
                                </Typography.Text>
                              </ProCard>
                            </Col>
                          ))}
                        </Row>
                      </Space>
                    </Modal>

                    <Row gutter={[20, 20]}>
                    <Col xs={24} lg={12}>
                      <ProCard
                        title={
                          <Space>
                            <LockOutlined />
                            <span>{lang === 'zh' ? '修改管理员密码' : 'Change Admin Password'}</span>
                          </Space>
                        }
                        bordered
                        headerBordered
                      >
                        <ProForm
                          form={pwdForm}
                          layout="vertical"
                          style={{ maxWidth: 420 }}
                          submitter={{
                            searchConfig: { submitText: lang === 'zh' ? '更新密码' : 'Update Password' },
                            resetButtonProps: { style: { display: 'none' } },
                            submitButtonProps: { loading: changingPwd, icon: <LockOutlined /> },
                          }}
                          onFinish={async (vals: any) => {
                            if (vals.new_password !== vals.confirm_password) {
                              message.error(
                                lang === 'zh' ? '两次输入的新密码不一致' : 'Passwords do not match'
                              );
                              return;
                            }
                            setChangingPwd(true);
                            try {
                              await api.changePassword(vals.current_password, vals.new_password);
                              message.success(
                                lang === 'zh'
                                  ? '管理员密码已更新，其他设备旧会话已自动失效'
                                  : 'Password updated and other sessions invalidated'
                              );
                              pwdForm.resetFields();
                            } catch (e: any) {
                              message.error(e.message);
                            } finally {
                              setChangingPwd(false);
                            }
                          }}
                        >
                          <ProFormText.Password
                            name="current_password"
                            label={lang === 'zh' ? '当前密码' : 'Current Password'}
                            rules={[{ required: true }]}
                          />
                          <ProFormText.Password
                            name="new_password"
                            label={lang === 'zh' ? '新密码（至少 8 位）' : 'New Password (min 8 chars)'}
                            rules={[{ required: true, min: 8 }]}
                          />
                          <ProFormText.Password
                            name="confirm_password"
                            label={lang === 'zh' ? '确认新密码' : 'Confirm New Password'}
                            rules={[{ required: true }]}
                          />
                        </ProForm>
                      </ProCard>
                    </Col>

                    <Col xs={24} lg={12}>
                      <ProCard
                        title={
                          <Space>
                            <LogoutOutlined />
                            <span>{lang === 'zh' ? '会话安全管理' : 'Session Security'}</span>
                          </Space>
                        }
                        bordered
                        headerBordered
                      >
                        <Space direction="vertical" size={14} style={{ width: '100%' }}>
                          <Alert
                            type="info"
                            showIcon
                            message={
                              lang === 'zh'
                                ? '修改密码或手动轮换会话版本后，其他浏览器/设备上已签发的 7 天会话 Cookie 将立即失效，当前浏览器会自动续签保持在线。'
                                : 'Rotating the session version immediately invalidates all cookies on other devices while keeping this browser signed in.'
                            }
                          />
                          <Popconfirm
                            title={
                              lang === 'zh'
                                ? '确认立即强制下线其他所有设备的登录会话？'
                                : 'Invalidate all sessions on other devices?'
                            }
                            onConfirm={async () => {
                              setRevokingSessions(true);
                              try {
                                const res = await api.revokeOtherSessions();
                                message.success(
                                  lang === 'zh'
                                    ? `已强制下线其他会话（当前会话版本 v${res.session_version}）`
                                    : `Other sessions revoked (session v${res.session_version})`
                                );
                              } catch (e: any) {
                                message.error(e.message);
                              } finally {
                                setRevokingSessions(false);
                              }
                            }}
                          >
                            <Button danger icon={<LogoutOutlined />} loading={revokingSessions}>
                              {lang === 'zh' ? '强制下线其他所有会话' : 'Revoke Other Sessions'}
                            </Button>
                          </Popconfirm>
                        </Space>
                      </ProCard>
                    </Col>
                  </Row>
                  </>
                )}
                {!authEnabled && (
                  <Alert
                    type="info"
                    showIcon
                    message={
                      lang === 'zh'
                        ? '当前未开启管理员密码认证（服务器配置 ADMIN_PASSWORD 后可在此管理密码、2FA 与登录会话）。'
                        : 'Admin authentication is not enabled. Set ADMIN_PASSWORD on the server to manage password, 2FA, and sessions here.'
                    }
                  />
                )}
              </Space>
            ),
          },
          {
            key: 'audit',
            label: (
              <Space size={6}>
                <AuditOutlined />
                <span>{lang === 'zh' ? '审计日志' : 'Audit Logs'}</span>
              </Space>
            ),
            children: (
              <Space direction="vertical" size={14} style={{ width: '100%' }}>
                <Space wrap style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Space wrap>
                    <Select
                      value={auditModule}
                      onChange={setAuditModule}
                      style={{ width: isMobile ? '100%' : 170, minWidth: isMobile ? 160 : 170 }}
                      options={[
                        { value: 'all', label: lang === 'zh' ? '全部模块' : 'All Modules' },
                        { value: 'auth', label: lang === 'zh' ? '登录与安全 (auth)' : 'Auth' },
                        { value: 'ec2', label: 'EC2' },
                        { value: 'firewall', label: lang === 'zh' ? '防火墙规则' : 'Firewall' },
                        { value: 'lightsail', label: 'Lightsail' },
                        { value: 'vpc', label: 'VPC' },
                        { value: 'cloudfront', label: 'CloudFront' },
                        { value: 'misc', label: lang === 'zh' ? '账户与设置' : 'Accounts / Settings' },
                      ]}
                    />
                    <Input.Search
                      allowClear
                      placeholder={lang === 'zh' ? '搜索资源 ID / 区域 / 详情' : 'Search target / detail'}
                      value={auditKeyword}
                      onChange={(e) => setAuditKeyword(e.target.value)}
                      style={{ width: isMobile ? '100%' : 240 }}
                    />
                    <Space size={6}>
                      <Switch checked={auditFailedOnly} onChange={setAuditFailedOnly} size="small" />
                      <Typography.Text type="secondary">
                        {lang === 'zh' ? '仅看失败' : 'Failed Only'}
                      </Typography.Text>
                    </Space>
                  </Space>

                  <Space>
                    <Button icon={<ReloadOutlined />} loading={auditLoading} onClick={loadAuditLogs}>
                      {lang === 'zh' ? '刷新' : 'Refresh'}
                    </Button>
                    <Popconfirm
                      title={lang === 'zh' ? '确认清空所有本地审计日志？' : 'Clear all audit logs?'}
                      onConfirm={async () => {
                        try {
                          await api.clearAuditLogs();
                          setAuditLogs([]);
                          message.success(lang === 'zh' ? '审计日志已清空' : 'Audit logs cleared');
                        } catch (e: any) {
                          message.error(e.message);
                        }
                      }}
                    >
                      <Button danger icon={<DeleteOutlined />}>
                        {lang === 'zh' ? '清空' : 'Clear'}
                      </Button>
                    </Popconfirm>
                  </Space>
                </Space>

                <ProTable<AuditLogEntry>
                  rowKey="id"
                  size="small"
                  columns={auditColumns}
                  dataSource={filteredAuditLogs}
                  loading={auditLoading}
                  scroll={{ x: 'max-content' }}
                  search={false}
                  options={false}
                  pagination={{ pageSize: 15, hideOnSinglePage: true }}
                  locale={{
                    emptyText: lang === 'zh' ? '暂无匹配的操作记录' : 'No matching audit logs',
                  }}
                />
              </Space>
            ),
          },
          {
            key: 'system',
            label: (
              <Space size={6}>
                <CloudServerOutlined />
                <span>{lang === 'zh' ? '系统与备份' : 'System & Backup'}</span>
              </Space>
            ),
            children: (
              <Space direction="vertical" size={16} style={{ width: '100%' }}>
                <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                  <Typography.Text type="secondary">
                    {lang === 'zh' ? 'Rust Axum 后端实时运行状态与加密存储统计' : 'Live backend status and encrypted storage counts'}
                  </Typography.Text>
                  <Button size="small" icon={<ReloadOutlined />} loading={sysLoading} onClick={loadSystemInfo}>
                    {lang === 'zh' ? '刷新状态' : 'Refresh'}
                  </Button>
                </Space>

                {sysInfo && (
                  <>
                    <StatisticCard.Group bordered wrap direction={isMobile ? 'column' : 'row'}>
                      <StatisticCard
                        colSpan={{ xs: 12, sm: 8, md: 4 }}
                        statistic={{
                          title: lang === 'zh' ? '运行时长' : 'Uptime',
                          value: formatDuration(sysInfo.uptime_seconds, lang),
                        }}
                      />
                      <StatisticCard
                        colSpan={{ xs: 12, sm: 8, md: 5 }}
                        statistic={{
                          title: lang === 'zh' ? '保存账户' : 'Saved Accounts',
                          value: sysInfo.counts?.saved_accounts ?? 0,
                          suffix: sysInfo.counts?.has_env_account ? '+ .env' : '',
                        }}
                      />
                      <StatisticCard
                        colSpan={{ xs: 12, sm: 8, md: 5 }}
                        statistic={{
                          title: lang === 'zh' ? '启动模板' : 'Templates',
                          value: sysInfo.counts?.templates ?? 0,
                        }}
                      />
                      <StatisticCard
                        colSpan={{ xs: 12, sm: 8, md: 5 }}
                        statistic={{
                          title: lang === 'zh' ? '托管私钥' : 'Managed Keys',
                          value: sysInfo.counts?.managed_keys ?? 0,
                        }}
                      />
                      <StatisticCard
                        colSpan={{ xs: 12, sm: 8, md: 5 }}
                        statistic={{
                          title: lang === 'zh' ? '审计日志' : 'Audit Logs',
                          value: sysInfo.counts?.audit_logs ?? 0,
                        }}
                      />
                    </StatisticCard.Group>

                    <ProDescriptions
                      bordered
                      size="small"
                      column={{ xs: 1, sm: 2 }}
                      dataSource={sysInfo}
                      columns={[
                        { title: lang === 'zh' ? '后端版本' : 'Backend Version', dataIndex: 'version' },
                        { title: lang === 'zh' ? '监听地址' : 'Bind Address', dataIndex: 'bind_addr', copyable: true },
                        {
                          title: lang === 'zh' ? '启动时间' : 'Started At',
                          dataIndex: 'started_at',
                          render: (_, r) => dayjs(r.started_at).format('YYYY-MM-DD HH:mm:ss'),
                        },
                        {
                          title: lang === 'zh' ? '管理员认证' : 'Admin Auth',
                          render: (_, r) => (
                            <Space wrap>
                              <Tag color={r.auth_enabled ? 'green' : 'orange'}>
                                {r.auth_enabled ? `${r.admin_username} (Enabled)` : 'Disabled'}
                              </Tag>
                              <Tag color={r.totp_enabled ? 'green' : 'default'}>
                                2FA: {r.totp_enabled ? (lang === 'zh' ? '已开启' : 'On') : (lang === 'zh' ? '未开启' : 'Off')}
                              </Tag>
                              <Tag>session v{r.session_version}</Tag>
                            </Space>
                          ),
                        },
                      ]}
                    />
                  </>
                )}

                <Divider style={{ margin: '4px 0' }} />

                <ProCard
                  bordered
                  title={lang === 'zh' ? '本地加密配置备份' : 'Encrypted Store Backup'}
                  extra={
                    <Button
                      type="primary"
                      icon={<CloudDownloadOutlined />}
                      loading={exporting}
                      onClick={handleExportBackup}
                    >
                      {lang === 'zh' ? '下载加密备份 (.enc.json)' : 'Download Encrypted Backup'}
                    </Button>
                  }
                >
                  <Alert
                    type="info"
                    showIcon
                    message={
                      lang === 'zh'
                        ? '备份包含已保存的多 AWS 账户、EC2 启动模板、托管私钥、代理配置与管理员密码哈希，全程保持 AES-256-GCM 密文状态（不含明文密钥）。迁移服务器时请同时备份服务端的 data/master.key。'
                        : 'Exports all saved AWS accounts, launch templates, managed keys, proxy config, and password hash in AES-256-GCM ciphertext. Keep server data/master.key to restore.'
                    }
                  />
                </ProCard>
              </Space>
            ),
          },
        ],
      }}
    />
  );
};
