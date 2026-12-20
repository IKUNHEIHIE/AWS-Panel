import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApiOutlined,
  AuditOutlined,
  CloudDownloadOutlined,
  CloudServerOutlined,
  CopyOutlined,
  DeleteOutlined,
  DownloadOutlined,
  GlobalOutlined,
  KeyOutlined,
  LockOutlined,
  LogoutOutlined,
  QrcodeOutlined,
  RadarChartOutlined,
  ReloadOutlined,
  SafetyCertificateOutlined,
  SafetyOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import {
  CheckCard,
  ModalForm,
  ProCard,
  ProDescriptions,
  ProForm,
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
  Typography,
} from 'antd';
import dayjs from 'dayjs';
import { api, formatDuration } from '../api';
import { readSession, writeSession } from '../storage';
import type { AuditLogEntry, CheckIpResult, ManagedKeyPairSummary, ProxyConfig } from '../types';

interface Props {
  lang: 'zh' | 'en';
  authEnabled?: boolean;
  proxyConfig: ProxyConfig;
  onUpdated: (cfg: ProxyConfig) => void;
}

type SettingsTabKey = 'network' | 'security' | 'audit' | 'system';

export const SettingsPage: React.FC<Props> = ({ lang, authEnabled, proxyConfig, onUpdated }) => {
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

  // Network state
  const [form] = ProForm.useForm<ProxyConfig>();
  const [mode, setMode] = useState<'direct' | 'proxy'>(proxyConfig.mode);
  const [inputMode, setInputMode] = useState<'link' | 'manual'>(proxyConfig.input_mode || 'link');
  const [saving, setSaving] = useState(false);
  const [checkingIp, setCheckingIp] = useState(false);
  const [ipInfo, setIpInfo] = useState<CheckIpResult | null>(
    () => readSession<{ ipInfo: CheckIpResult | null }>('awspanel_settings_ip', { ipInfo: null }).ipInfo
  );

  // Security & Managed Keys state
  const [pwdForm] = ProForm.useForm();
  const [changingPwd, setChangingPwd] = useState(false);
  const [revokingSessions, setRevokingSessions] = useState(false);
  const [managedKeys, setManagedKeys] = useState<ManagedKeyPairSummary[]>([]);
  const [keysLoading, setKeysLoading] = useState(false);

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

  useEffect(() => {
    setMode(proxyConfig.mode);
    setInputMode(proxyConfig.input_mode || 'link');
    form.setFieldsValue(proxyConfig);
  }, [proxyConfig, form]);

  const loadManagedKeys = useCallback(async () => {
    setKeysLoading(true);
    try {
      const res = await api.listManagedKeys();
      setManagedKeys(res.managed_keys || []);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setKeysLoading(false);
    }
  }, [message]);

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
      loadManagedKeys();
      if (authEnabled) load2faStatus();
    }
    if (activeTab === 'audit') loadAuditLogs();
    if (activeTab === 'system') loadSystemInfo();
  }, [activeTab, authEnabled, loadManagedKeys, load2faStatus, loadAuditLogs, loadSystemInfo]);

  const buildCurrentConfig = (): ProxyConfig => {
    const vals = form.getFieldsValue();
    return {
      mode,
      input_mode: inputMode,
      link: vals.link || '',
      proxy_type: vals.proxy_type || 'http',
      host: vals.host || '',
      port: vals.port || '',
      username: vals.username || '',
      password: vals.password || '',
      remember: Boolean(vals.remember),
    };
  };

  const handleSave = async () => {
    setSaving(true);
    try {
      const cfg = buildCurrentConfig();
      const saved = await api.updateNetworkSettings(cfg);
      onUpdated(saved);
      message.success(lang === 'zh' ? '网络设置已保存' : 'Network settings saved');
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCheckIp = async () => {
    setCheckingIp(true);
    try {
      const cfg = buildCurrentConfig();
      const res = await api.checkIp(cfg);
      setIpInfo(res);
      writeSession('awspanel_settings_ip', { ipInfo: res });
      message.success(lang === 'zh' ? `出站 IP：${res.ip}` : `Egress IP: ${res.ip}`);
    } catch (e: any) {
      message.error(e.message);
    } finally {
      setCheckingIp(false);
    }
  };

  const handleDownloadKey = async (id: string) => {
    try {
      const res = await api.downloadManagedKey(id);
      const blob = new Blob([res.key_material], { type: 'application/x-pem-file' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${res.key_name}-${res.region}.pem`;
      a.click();
      URL.revokeObjectURL(url);
      message.success(lang === 'zh' ? `已下载私钥 ${res.key_name}.pem` : `Downloaded ${res.key_name}.pem`);
    } catch (e: any) {
      message.error(e.message);
    }
  };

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

  const keyColumns: ProColumns<ManagedKeyPairSummary>[] = [
    {
      title: lang === 'zh' ? '密钥名称' : 'Key Name',
      dataIndex: 'key_name',
      render: (_, r) => <Typography.Text strong>{r.key_name}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '区域' : 'Region',
      dataIndex: 'region',
      render: (_, r) => <Tag color="blue">{r.region}</Tag>,
    },
    {
      title: 'Key Pair ID',
      dataIndex: 'key_pair_id',
      render: (_, r) => <Typography.Text copyable code>{r.key_pair_id}</Typography.Text>,
    },
    {
      title: lang === 'zh' ? '托管时间' : 'Saved At',
      dataIndex: 'created_at',
      render: (_, r) => dayjs(r.created_at).format('YYYY-MM-DD HH:mm'),
    },
    {
      title: lang === 'zh' ? '操作' : 'Actions',
      valueType: 'option',
      width: 170,
      render: (_, r) => [
        <Button
          key="dl"
          size="small"
          icon={<DownloadOutlined />}
          onClick={() => handleDownloadKey(r.id)}
        >
          {lang === 'zh' ? '下载 .pem' : 'Download'}
        </Button>,
        <Popconfirm
          key="del"
          title={
            lang === 'zh'
              ? '仅从面板删除托管私钥（不会删除 AWS 上的密钥对），确认？'
              : 'Remove managed key from panel (AWS key pair stays intact)?'
          }
          onConfirm={async () => {
            try {
              await api.deleteManagedKey(r.id);
              message.success(lang === 'zh' ? '已删除托管私钥' : 'Managed key deleted');
              await loadManagedKeys();
            } catch (e: any) {
              message.error(e.message);
            }
          }}
        >
          <Button size="small" danger icon={<DeleteOutlined />} />
        </Popconfirm>,
      ],
    },
  ];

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
                <span>{lang === 'zh' ? '网络与代理' : 'Network & Proxy'}</span>
              </Space>
            ),
            children: (
              <Row gutter={[20, 20]}>
                {/* Left Column: Mode & Proxy Form */}
                <Col xs={24} xl={15}>
                  <ProCard
                    title={lang === 'zh' ? '出站连接模式' : 'Outbound Network Mode'}
                    tooltip={
                      lang === 'zh'
                        ? '控制 Rust 后端访问 AWS API 的出站网络连接方式'
                        : 'Configure how the Rust backend connects to AWS APIs'
                    }
                    bordered
                    headerBordered
                  >
                    <ProForm<ProxyConfig>
                      form={form}
                      layout="vertical"
                      submitter={false}
                      initialValues={proxyConfig}
                    >
                      <CheckCard.Group
                        value={mode}
                        onChange={(val) => {
                          if (val === 'direct' || val === 'proxy') setMode(val);
                        }}
                        style={{ width: '100%' }}
                      >
                        <Row gutter={[16, 16]}>
                          <Col xs={24} sm={12} style={{ display: 'flex' }}>
                            <CheckCard
                              value="direct"
                              avatar={<GlobalOutlined style={{ fontSize: 22, color: '#1677ff' }} />}
                              title={lang === 'zh' ? '直连 (Direct)' : 'Direct'}
                              description={
                                lang === 'zh'
                                  ? '通过本地 Rust 后端直接连接 AWS API'
                                  : 'Connect directly to AWS via backend'
                              }
                              style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                            />
                          </Col>
                          <Col xs={24} sm={12} style={{ display: 'flex' }}>
                            <CheckCard
                              value="proxy"
                              avatar={<ApiOutlined style={{ fontSize: 22, color: '#faad14' }} />}
                              title={lang === 'zh' ? '自定义代理 (Proxy)' : 'Custom Proxy'}
                              description={
                                lang === 'zh'
                                  ? '通过自定义 HTTP / HTTPS / SOCKS5 代理转发 AWS 请求'
                                  : 'Route AWS requests through HTTP / HTTPS / SOCKS5 proxy'
                              }
                              style={{ width: '100%', height: '100%', marginInlineEnd: 0, marginBlockEnd: 0 }}
                            />
                          </Col>
                        </Row>
                      </CheckCard.Group>

                      {mode === 'proxy' && (
                        <ProCard bordered style={{ marginTop: 16, marginBottom: 16 }}>
                          <Tabs
                            activeKey={inputMode}
                            onChange={(k) => setInputMode(k as 'link' | 'manual')}
                            items={[
                              {
                                key: 'link',
                                label: lang === 'zh' ? '链接' : 'Link',
                                children: (
                                  <ProFormText
                                    name="link"
                                    label={lang === 'zh' ? '代理链接' : 'Proxy URL'}
                                    placeholder="socks5://user:pass@127.0.0.1:10808 或 http://127.0.0.1:7890"
                                  />
                                ),
                              },
                              {
                                key: 'manual',
                                label: lang === 'zh' ? '手动' : 'Manual',
                                children: (
                                  <>
                                    <ProForm.Group>
                                      <ProFormSelect
                                        name="proxy_type"
                                        label={lang === 'zh' ? '代理类型' : 'Proxy Type'}
                                        width="sm"
                                        options={[
                                          { label: 'HTTP', value: 'http' },
                                          { label: 'HTTPS', value: 'https' },
                                          { label: 'SOCKS5', value: 'socks5' },
                                        ]}
                                      />
                                      <ProFormText
                                        name="host"
                                        label={lang === 'zh' ? '主机 (Host)' : 'Host'}
                                        width="md"
                                        placeholder="127.0.0.1"
                                      />
                                      <ProFormText
                                        name="port"
                                        label={lang === 'zh' ? '端口 (Port)' : 'Port'}
                                        width="xs"
                                        placeholder="7890"
                                      />
                                    </ProForm.Group>
                                    <ProForm.Group>
                                      <ProFormText
                                        name="username"
                                        label={lang === 'zh' ? '用户名 (可选)' : 'Username (Optional)'}
                                        width="md"
                                      />
                                      <ProFormText.Password
                                        name="password"
                                        label={lang === 'zh' ? '密码 (可选)' : 'Password (Optional)'}
                                        width="md"
                                      />
                                    </ProForm.Group>
                                  </>
                                ),
                              },
                            ]}
                          />
                          <ProFormSwitch
                            name="remember"
                            label={lang === 'zh' ? '记住代理（加密保存到本地）' : 'Remember Proxy (encrypted locally)'}
                          />
                        </ProCard>
                      )}

                      <div style={{ marginTop: 16 }}>
                        <Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={handleSave}>
                          {lang === 'zh' ? '保存网络设置' : 'Save Settings'}
                        </Button>
                      </div>
                    </ProForm>
                  </ProCard>
                </Col>

                {/* Right Column: Persistent Egress IP Status Card */}
                <Col xs={24} xl={9}>
                  <ProCard
                    title={lang === 'zh' ? '当前出站网络状态' : 'Egress Network Status'}
                    bordered
                    headerBordered
                    extra={
                      <Button
                        type="primary"
                        ghost
                        size="small"
                        icon={<RadarChartOutlined />}
                        loading={checkingIp}
                        onClick={handleCheckIp}
                      >
                        {lang === 'zh' ? '检查IP' : 'Check IP'}
                      </Button>
                    }
                  >
                    <Space direction="vertical" size={14} style={{ width: '100%' }}>
                      <Space>
                        <Typography.Text type="secondary">
                          {lang === 'zh' ? '当前配置模式：' : 'Configured Mode:'}
                        </Typography.Text>
                        <Tag color={mode === 'proxy' ? 'processing' : 'success'}>
                          {mode === 'proxy'
                            ? lang === 'zh'
                              ? '自定义代理'
                              : 'Custom Proxy'
                            : lang === 'zh'
                              ? '后端直连'
                              : 'Direct'}
                        </Tag>
                      </Space>

                      {ipInfo ? (
                        <ProDescriptions
                          column={1}
                          bordered
                          size="small"
                          dataSource={ipInfo}
                          columns={[
                            { title: lang === 'zh' ? '出口 IP' : 'Egress IP', dataIndex: 'ip', copyable: true },
                            {
                              title: lang === 'zh' ? '归属地' : 'Location',
                              render: (_, r) =>
                                [r.country, r.region, r.city].filter(Boolean).join(' · ') || '-',
                            },
                            { title: lang === 'zh' ? '运营商' : 'ISP / Org', dataIndex: 'org' },
                            {
                              title: lang === 'zh' ? '实测通道' : 'Route',
                              dataIndex: 'via_proxy',
                              render: (_, r) => (
                                <Tag color={r.via_proxy ? 'processing' : 'success'}>
                                  {r.via_proxy
                                    ? lang === 'zh'
                                      ? '代理出站'
                                      : 'Via Proxy'
                                    : lang === 'zh'
                                      ? '直连出站'
                                      : 'Direct'}
                                </Tag>
                              ),
                            },
                          ]}
                        />
                      ) : (
                        <Alert
                          type="info"
                          showIcon
                          message={
                            lang === 'zh'
                              ? '点击右上角「检查IP」实时探测当前后端出口 IP 与归属地。'
                              : 'Click "Check IP" to test the live outbound IP and route.'
                          }
                        />
                      )}
                    </Space>
                  </ProCard>
                </Col>
              </Row>
            ),
          },
          {
            key: 'security',
            label: (
              <Space size={6}>
                <SafetyOutlined />
                <span>{lang === 'zh' ? '安全与密钥' : 'Security & Keys'}</span>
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

                <ProCard
                  title={
                    <Space>
                      <KeyOutlined />
                      <span>{lang === 'zh' ? '面板加密托管私钥 (EC2 Key Pairs)' : 'Managed EC2 Key Pairs'}</span>
                    </Space>
                  }
                  tooltip={
                    lang === 'zh'
                      ? '在 EC2 页面新建密钥对时勾选托管的私钥会以 AES-256-GCM 加密保存在本地，可随时重新下载或用于 Windows 一键解密。'
                      : 'Private keys saved when creating EC2 key pairs are encrypted with AES-256-GCM locally.'
                  }
                  bordered
                  headerBordered
                  extra={
                    <Button icon={<ReloadOutlined />} loading={keysLoading} onClick={loadManagedKeys}>
                      {lang === 'zh' ? '刷新' : 'Refresh'}
                    </Button>
                  }
                >
                  <ProTable<ManagedKeyPairSummary>
                    rowKey="id"
                    size="small"
                    columns={keyColumns}
                    dataSource={managedKeys}
                    loading={keysLoading}
                    scroll={{ x: 'max-content' }}
                    search={false}
                    options={false}
                    pagination={{ pageSize: 10, hideOnSinglePage: true }}
                    locale={{
                      emptyText:
                        lang === 'zh'
                          ? '暂无托管私钥（在 EC2 启动抽屉新建密钥对并开启托管后将自动出现在此处）'
                          : 'No managed private keys yet',
                    }}
                  />
                </ProCard>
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
