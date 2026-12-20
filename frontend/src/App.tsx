import React, { Suspense, lazy, useCallback, useEffect, useMemo, useState } from 'react';
import {
  ApartmentOutlined,
  CloudServerOutlined,
  DesktopOutlined,
  DollarOutlined,
  GlobalOutlined,
  LockOutlined,
  LogoutOutlined,
  MoonOutlined,
  MoreOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SunOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { LoginForm, PageContainer, ProCard, ProFormText, ProLayout } from '@ant-design/pro-components';
import { Alert, App as AntdApp, Button, ConfigProvider, Divider, Grid, Input, Popover, Segmented, Select, Space, Spin, Tag, Tooltip, Typography, theme } from 'antd';
import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import { api, setUnauthorizedHandler } from './api';
import { RegionFavoritesProvider } from './regionFavorites';
import type { AccountSummary, CatalogResponse, ProxyConfig } from './types';

const AccountsPage = lazy(() =>
  import('./pages/AccountsPage').then((m) => ({ default: m.AccountsPage }))
);
const CloudFrontPage = lazy(() =>
  import('./pages/CloudFrontPage').then((m) => ({ default: m.CloudFrontPage }))
);
const CostExplorerPage = lazy(() =>
  import('./pages/CostExplorerPage').then((m) => ({ default: m.CostExplorerPage }))
);
const Ec2Page = lazy(() =>
  import('./pages/Ec2Page').then((m) => ({ default: m.Ec2Page }))
);
const LightsailPage = lazy(() =>
  import('./pages/LightsailPage').then((m) => ({ default: m.LightsailPage }))
);
const SettingsPage = lazy(() =>
  import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage }))
);
const VpcPage = lazy(() =>
  import('./pages/VpcPage').then((m) => ({ default: m.VpcPage }))
);

type ThemeMode = 'system' | 'light' | 'dark';

type ServiceKey =
  | '/accounts'
  | '/settings'
  | '/ec2'
  | '/lightsail'
  | '/cloudfront'
  | '/vpc'
  | '/costexplorer';

const VALID_ROUTES: ServiceKey[] = [
  '/accounts',
  '/settings',
  '/ec2',
  '/lightsail',
  '/cloudfront',
  '/vpc',
  '/costexplorer',
];

function getInitialRoute(): ServiceKey {
  const p = window.location.pathname as ServiceKey;
  if (VALID_ROUTES.includes(p)) return p;
  return '/ec2';
}

const DEFAULT_PROXY: ProxyConfig = {
  mode: 'direct',
  input_mode: 'link',
  link: '',
  proxy_type: 'http',
  host: '',
  port: '',
  username: '',
  password: '',
  remember: false,
};

const ThemeSegmented: React.FC<{
  lang: 'zh' | 'en';
  themeMode: ThemeMode;
  setThemeMode: (m: ThemeMode) => void;
}> = ({ lang, themeMode, setThemeMode }) => (
  <Segmented
    size="small"
    value={themeMode}
    onChange={(v) => setThemeMode(v as ThemeMode)}
    options={[
      {
        value: 'system',
        icon: (
          <Tooltip title={lang === 'zh' ? '跟随系统' : 'System'}>
            <DesktopOutlined />
          </Tooltip>
        ),
      },
      {
        value: 'light',
        icon: (
          <Tooltip title={lang === 'zh' ? '亮色模式' : 'Light'}>
            <SunOutlined />
          </Tooltip>
        ),
      },
      {
        value: 'dark',
        icon: (
          <Tooltip title={lang === 'zh' ? '暗色模式' : 'Dark'}>
            <MoonOutlined />
          </Tooltip>
        ),
      },
    ]}
  />
);

const MainShell: React.FC<{
  lang: 'zh' | 'en';
  setLang: (l: 'zh' | 'en') => void;
  themeMode: ThemeMode;
  setThemeMode: (m: ThemeMode) => void;
  isDark: boolean;
  authEnabled: boolean;
  username: string | null;
  onLogout: () => Promise<void>;
}> = ({ lang, setLang, themeMode, setThemeMode, isDark, authEnabled, username, onLogout }) => {
  const { message } = AntdApp.useApp();
  const screens = Grid.useBreakpoint();
  const isMobile = screens.md === false;
  const [pathname, setPathnameState] = useState<ServiceKey>(getInitialRoute);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [proxyConfig, setProxyConfig] = useState<ProxyConfig>(DEFAULT_PROXY);
  const [bootLoading, setBootLoading] = useState(true);
  const [switchingAccount, setSwitchingAccount] = useState(false);

  const setPathname = useCallback((next: ServiceKey) => {
    setPathnameState(next);
    if (window.location.pathname !== next) {
      window.history.pushState(null, '', next);
    }
  }, []);

  useEffect(() => {
    if (!VALID_ROUTES.includes(window.location.pathname as ServiceKey)) {
      window.history.replaceState(null, '', pathname);
    }
    const onPopState = () => {
      setPathnameState(getInitialRoute());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, [pathname]);

  const loadAll = useCallback(async () => {
    try {
      const [cat, accs, net] = await Promise.all([
        api.getCatalog(),
        api.listAccounts(),
        api.getNetworkSettings(),
      ]);
      setCatalog(cat);
      setAccounts(accs);
      setProxyConfig(net);
    } catch (e: any) {
      message.error(e.message || 'Failed to connect backend API');
    } finally {
      setBootLoading(false);
    }
  }, [message]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const activeAccount = useMemo(() => accounts.find((a) => a.active) || null, [accounts]);
  const defaultRegion = activeAccount?.default_region || catalog?.default_region || 'ap-southeast-1';

  const handleSwitchAccount = useCallback(
    async (id: string): Promise<AccountSummary | null> => {
      if (!id || id === activeAccount?.id) return activeAccount;
      setSwitchingAccount(true);
      try {
        await api.activateAccount(id);
        const nextAccounts = await api.listAccounts();
        setAccounts(nextAccounts);
        const nextActive = nextAccounts.find((a) => a.id === id) || nextAccounts.find((a) => a.active) || null;
        if (nextActive) {
          message.success(
            lang === 'zh'
              ? `已切换账户：${nextActive.name}`
              : `Switched account: ${nextActive.name}`
          );
        }
        return nextActive;
      } catch (e: any) {
        message.error(e.message || 'Failed to switch account');
        return null;
      } finally {
        setSwitchingAccount(false);
      }
    },
    [activeAccount, lang, message]
  );

  const accountSelectOptions = useMemo(
    () =>
      accounts.map((a) => ({
        value: a.id,
        label: a.name,
        searchText: `${a.name} ${a.note || ''} ${a.access_key_preview} ${a.account_id || ''} ${a.default_region}`.toLowerCase(),
        account: a,
      })),
    [accounts]
  );

  const routeConfig = useMemo(
    () => ({
      path: '/',
      routes: [
        {
          path: '/manage',
          name: lang === 'zh' ? '管理' : 'Manage',
          routes: [
            {
              path: '/accounts',
              name: lang === 'zh' ? '账户' : 'Accounts',
              icon: <UserOutlined />,
            },
            {
              path: '/settings',
              name: lang === 'zh' ? '设置' : 'Settings',
              icon: <SettingOutlined />,
            },
          ],
        },
        {
          path: '/services',
          name: lang === 'zh' ? '服务' : 'Services',
          routes: [
            {
              path: '/ec2',
              name: 'EC2',
              icon: <CloudServerOutlined style={{ color: '#fa8c16' }} />,
            },
            {
              path: '/lightsail',
              name: 'Lightsail',
              icon: <ThunderboltOutlined style={{ color: '#faad14' }} />,
            },
            {
              path: '/cloudfront',
              name: 'CloudFront',
              icon: <GlobalOutlined style={{ color: '#9254de' }} />,
            },
            {
              path: '/vpc',
              name: 'VPC',
              icon: <ApartmentOutlined style={{ color: '#722ed1' }} />,
            },
            {
              path: '/costexplorer',
              name: 'Cost Explorer',
              icon: <DollarOutlined style={{ color: '#52c41a' }} />,
            },
          ],
        },
      ],
    }),
    [lang]
  );

  const pageTitles: Record<ServiceKey, string> = {
    '/accounts': lang === 'zh' ? '账户管理' : 'Accounts',
    '/settings': lang === 'zh' ? '网络设置' : 'Settings',
    '/ec2': 'Amazon EC2',
    '/lightsail': 'Amazon Lightsail',
    '/cloudfront': 'Amazon CloudFront',
    '/vpc': 'Amazon VPC',
    '/costexplorer': 'AWS Cost Explorer',
  };

  return (
    <ProLayout
      title="AWS Panel"
      logo={<img src="/logo.svg" alt="AWS Panel" style={{ width: 28, height: 28, borderRadius: 7 }} />}
      layout="mix"
      navTheme={isDark ? 'realDark' : 'light'}
      siderMenuType="group"
      fixedHeader
      fixSiderbar
      location={{ pathname }}
      route={routeConfig}
      menuItemRender={(item, dom) => (
        <a
          onClick={(e) => {
            e.preventDefault();
            if (item.path) setPathname(item.path as ServiceKey);
          }}
        >
          {dom}
        </a>
      )}
      actionsRender={() => {
        const accountControl =
          accounts.length > 0 ? (
            <Select
              size="small"
              showSearch
              loading={switchingAccount}
              value={activeAccount?.id}
              onChange={(val) => handleSwitchAccount(val)}
              placeholder={lang === 'zh' ? '选择 AWS 账户' : 'Select AWS Account'}
              style={{ width: isMobile ? 148 : 220 }}
              popupMatchSelectWidth={false}
              dropdownStyle={{ minWidth: isMobile ? 270 : 320, maxWidth: '92vw' }}
              options={accountSelectOptions}
              filterOption={(input, option: any) =>
                String(option?.searchText || '').includes(input.trim().toLowerCase())
              }
              labelRender={(item) => {
                const acc = accounts.find((a) => a.id === item.value);
                if (!acc) return item.label;
                return (
                  <Space size={4} style={{ maxWidth: isMobile ? 118 : 190, overflow: 'hidden' }}>
                    <UserOutlined style={{ color: '#52c41a' }} />
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                      {acc.name}
                    </span>
                  </Space>
                );
              }}
              optionRender={(option: any) => {
                const acc: AccountSummary | undefined = option.data?.account;
                if (!acc) return option.label;
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '2px 0' }}>
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                      <Typography.Text strong ellipsis style={{ maxWidth: 180 }}>
                        {acc.name}
                      </Typography.Text>
                      <Space size={4}>
                        <Tag style={{ margin: 0 }}>{acc.default_region}</Tag>
                        {acc.source === 'env' && <Tag color="blue" style={{ margin: 0 }}>.env</Tag>}
                        {acc.source === 'temp' && <Tag color="orange" style={{ margin: 0 }}>{lang === 'zh' ? '临时' : 'Temp'}</Tag>}
                      </Space>
                    </div>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis>
                      {acc.account_id ? `[${acc.account_id}] ` : `${acc.access_key_preview} `}
                      {acc.note ? `· ${acc.note}` : ''}
                    </Typography.Text>
                  </div>
                );
              }}
              dropdownRender={(menu) => (
                <>
                  {menu}
                  <Divider style={{ margin: '6px 0' }} />
                  <div style={{ padding: '0 4px 4px' }}>
                    <Button
                      type="link"
                      size="small"
                      block
                      onClick={() => setPathname('/accounts')}
                    >
                      {lang === 'zh' ? '管理 / 新增 / 编辑账户…' : 'Manage / Add / Edit Accounts…'}
                    </Button>
                  </div>
                </>
              )}
            />
          ) : (
            <Tag
              color="error"
              style={{ cursor: 'pointer', margin: 0 }}
              onClick={() => setPathname('/accounts')}
            >
              {lang === 'zh' ? '未配置账户' : 'No Account'}
            </Tag>
          );

        if (isMobile) {
          return [
            <Space key="mobile-actions" size={6}>
              {accountControl}
              <Popover
                trigger="click"
                placement="bottomRight"
                content={
                  <Space direction="vertical" size={12} style={{ minWidth: 200 }}>
                    <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                      <Typography.Text type="secondary">
                        {lang === 'zh' ? '网络模式' : 'Network'}
                      </Typography.Text>
                      <Tag
                        color={proxyConfig.mode === 'proxy' ? 'processing' : 'blue'}
                        style={{ cursor: 'pointer', margin: 0 }}
                        onClick={() => setPathname('/settings')}
                      >
                        {proxyConfig.mode === 'proxy'
                          ? lang === 'zh'
                            ? '代理模式'
                            : 'Proxy'
                          : lang === 'zh'
                            ? '后端直连'
                            : 'Direct'}
                      </Tag>
                    </Space>
                    <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                      <Typography.Text type="secondary">
                        {lang === 'zh' ? '主题' : 'Theme'}
                      </Typography.Text>
                      <ThemeSegmented lang={lang} themeMode={themeMode} setThemeMode={setThemeMode} />
                    </Space>
                    <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                      <Typography.Text type="secondary">
                        {lang === 'zh' ? '语言' : 'Language'}
                      </Typography.Text>
                      <Segmented
                        size="small"
                        value={lang}
                        onChange={(v) => setLang(v as 'zh' | 'en')}
                        options={[
                          { label: '中文', value: 'zh' },
                          { label: 'EN', value: 'en' },
                        ]}
                      />
                    </Space>
                    {authEnabled && (
                      <>
                        <Divider style={{ margin: '2px 0' }} />
                        <Button
                          size="small"
                          danger
                          block
                          icon={<LogoutOutlined />}
                          onClick={onLogout}
                        >
                          {lang === 'zh' ? `退出登录 (${username || 'admin'})` : 'Logout'}
                        </Button>
                      </>
                    )}
                  </Space>
                }
              >
                <Button size="small" icon={<MoreOutlined />} />
              </Popover>
            </Space>,
          ];
        }

        return [
          <Space key="status" size={8}>
            <Tag
              color={proxyConfig.mode === 'proxy' ? 'processing' : 'blue'}
              style={{ cursor: 'pointer', margin: 0 }}
              onClick={() => setPathname('/settings')}
            >
              {proxyConfig.mode === 'proxy'
                ? lang === 'zh'
                  ? '代理模式'
                  : 'Proxy'
                : lang === 'zh'
                  ? '后端直连'
                  : 'Direct'}
            </Tag>
            {accountControl}
            <ThemeSegmented lang={lang} themeMode={themeMode} setThemeMode={setThemeMode} />
            <Segmented
              size="small"
              value={lang}
              onChange={(v) => setLang(v as 'zh' | 'en')}
              options={[
                { label: '中文', value: 'zh' },
                { label: 'EN', value: 'en' },
              ]}
            />
            {authEnabled && (
              <Button
                size="small"
                icon={<LogoutOutlined />}
                onClick={onLogout}
                title={username || 'Logout'}
              >
                {lang === 'zh' ? '退出' : 'Logout'}
              </Button>
            )}
          </Space>,
        ];
      }}
    >
      <PageContainer header={{ title: pageTitles[pathname], breadcrumb: {} }}>
        {bootLoading || !catalog ? (
          <div style={{ textAlign: 'center', padding: 80 }}>
            <Spin size="large" />
          </div>
        ) : (
          <Suspense
            fallback={
              <div style={{ textAlign: 'center', padding: 80 }}>
                <Spin size="large" />
              </div>
            }
          >
            {pathname === '/accounts' && (
              <AccountsPage
                lang={lang}
                accounts={accounts}
                regions={catalog.regions}
                defaultRegion={defaultRegion}
                onRefresh={loadAll}
              />
            )}
            {pathname === '/settings' && (
              <SettingsPage
                lang={lang}
                authEnabled={authEnabled}
                proxyConfig={proxyConfig}
                onUpdated={setProxyConfig}
              />
            )}
            {pathname === '/ec2' && (
              <Ec2Page
                lang={lang}
                accountKey={activeAccount?.id || 'default'}
                accounts={accounts}
                activeAccount={activeAccount}
                switchingAccount={switchingAccount}
                onSwitchAccount={handleSwitchAccount}
                regions={catalog.regions}
                osList={catalog.os_list}
                defaultInstanceTypes={catalog.instance_types}
                defaultRegion={defaultRegion}
              />
            )}
            {pathname === '/lightsail' && (
              <LightsailPage
                lang={lang}
                accountKey={activeAccount?.id || 'default'}
                accounts={accounts}
                activeAccount={activeAccount}
                switchingAccount={switchingAccount}
                onSwitchAccount={handleSwitchAccount}
                regions={catalog.regions}
                defaultRegion={defaultRegion}
              />
            )}
            {pathname === '/cloudfront' && (
              <CloudFrontPage lang={lang} accountKey={activeAccount?.id || 'default'} />
            )}
            {pathname === '/vpc' && (
              <VpcPage
                lang={lang}
                accountKey={activeAccount?.id || 'default'}
                regions={catalog.regions}
                defaultRegion={defaultRegion}
              />
            )}
            {pathname === '/costexplorer' && (
              <CostExplorerPage lang={lang} accountKey={activeAccount?.id || 'default'} />
            )}
          </Suspense>
        )}
      </PageContainer>
    </ProLayout>
  );
};

const AuthGate: React.FC<{
  lang: 'zh' | 'en';
  setLang: (l: 'zh' | 'en') => void;
  themeMode: ThemeMode;
  setThemeMode: (m: ThemeMode) => void;
  isDark: boolean;
}> = ({ lang, setLang, themeMode, setThemeMode, isDark }) => {
  const { message } = AntdApp.useApp();
  const [checking, setChecking] = useState(true);
  const [authEnabled, setAuthEnabled] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [username, setUsername] = useState<string | null>(null);
  const [pending2fa, setPending2fa] = useState<{ username: string; password: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [useRecoveryMode, setUseRecoveryMode] = useState(false);
  const [verifying2fa, setVerifying2fa] = useState(false);

  const checkAuth = useCallback(async () => {
    try {
      const res = await api.authStatus();
      setAuthEnabled(res.auth_enabled);
      setAuthenticated(res.authenticated);
      setUsername(res.username || null);
    } catch (e: any) {
      message.error(e.message || 'Backend unavailable');
    } finally {
      setChecking(false);
    }
  }, [message]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      setAuthenticated(false);
    });
    checkAuth();
  }, [checkAuth]);

  const handleLogout = async () => {
    try {
      await api.logout();
      sessionStorage.clear();
      setAuthenticated(false);
      message.success(lang === 'zh' ? '已退出登录' : 'Logged out');
    } catch (e: any) {
      message.error(e.message);
    }
  };

  if (checking) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: isDark ? '#0a0a0a' : '#f5f5f5',
        }}
      >
        <Spin size="large" />
      </div>
    );
  }

  const handleSubmit2fa = async (codeOverride?: string) => {
    if (!pending2fa) return;
    const code = (codeOverride ?? totpCode).trim();
    if (!code) {
      message.warning(
        lang === 'zh' ? '请输入动态验证码或恢复码' : 'Please enter your verification or recovery code'
      );
      return;
    }
    setVerifying2fa(true);
    try {
      const res = await api.login(pending2fa.username, pending2fa.password, code);
      if (res.ok) {
        setUsername(res.username || pending2fa.username);
        setAuthenticated(true);
        setPending2fa(null);
        setTotpCode('');
        setUseRecoveryMode(false);
        if (res.used_recovery_code) {
          message.warning(
            lang === 'zh'
              ? `已使用恢复码登录，剩余 ${res.remaining_recovery_codes ?? 0} 个恢复码，建议及时在设置页重新生成`
              : `Signed in with recovery code (${res.remaining_recovery_codes ?? 0} left)`
          );
        } else {
          message.success(lang === 'zh' ? '两步验证通过，登录成功' : '2FA verified, signed in');
        }
      }
    } catch (e: any) {
      message.error(e.message);
      setTotpCode('');
    } finally {
      setVerifying2fa(false);
    }
  };

  if (authEnabled && !authenticated) {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: isDark ? '#0a0a0a' : '#f5f5f5',
          padding: 24,
        }}
      >
        <ProCard
          bordered
          style={{ width: 430, maxWidth: '100%' }}
          extra={
            <Space size={8}>
              <ThemeSegmented lang={lang} themeMode={themeMode} setThemeMode={setThemeMode} />
              <Segmented
                size="small"
                value={lang}
                onChange={(v) => setLang(v as 'zh' | 'en')}
                options={[
                  { label: '中文', value: 'zh' },
                  { label: 'EN', value: 'en' },
                ]}
              />
            </Space>
          }
        >
          {pending2fa ? (
            <Space direction="vertical" size={18} style={{ width: '100%', padding: '12px 4px' }}>
              <Space direction="vertical" size={4} style={{ width: '100%', textAlign: 'center' }}>
                <SafetyCertificateOutlined style={{ fontSize: 36, color: '#006FEE' }} />
                <Typography.Title level={4} style={{ margin: '4px 0 0' }}>
                  {lang === 'zh' ? '两步验证 (2FA)' : 'Two-Factor Authentication'}
                </Typography.Title>
                <Typography.Text type="secondary">
                  {useRecoveryMode
                    ? lang === 'zh'
                      ? '请输入任意一个尚未使用的 8 位一次性恢复码（如 ABCD-EFGH）'
                      : 'Enter one of your unused 8-character recovery codes'
                    : lang === 'zh'
                      ? '请打开验证器 App，输入 AWS Panel 的 6 位动态验证码'
                      : 'Open your authenticator app and enter the 6-digit code'}
                </Typography.Text>
              </Space>

              <Alert
                type="info"
                showIcon
                message={
                  lang === 'zh'
                    ? `正在验证管理员账号：${pending2fa.username}`
                    : `Verifying admin account: ${pending2fa.username}`
                }
              />

              {useRecoveryMode ? (
                <Input
                  size="large"
                  autoFocus
                  value={totpCode}
                  onChange={(e) => setTotpCode(e.target.value)}
                  onPressEnter={() => handleSubmit2fa()}
                  placeholder="XXXX-XXXX"
                  style={{ textAlign: 'center', letterSpacing: 2, fontFamily: 'monospace' }}
                />
              ) : (
                <div style={{ display: 'flex', justifyContent: 'center' }}>
                  <Input.OTP
                    length={6}
                    size="large"
                    autoFocus
                    value={totpCode}
                    onChange={(val) => {
                      setTotpCode(val);
                      if (val.length === 6) {
                        handleSubmit2fa(val);
                      }
                    }}
                  />
                </div>
              )}

              <Button
                type="primary"
                size="large"
                block
                loading={verifying2fa}
                onClick={() => handleSubmit2fa()}
              >
                {lang === 'zh' ? '验证并登录' : 'Verify & Sign In'}
              </Button>

              <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0 }}
                  onClick={() => {
                    setUseRecoveryMode((v) => !v);
                    setTotpCode('');
                  }}
                >
                  {useRecoveryMode
                    ? lang === 'zh'
                      ? '改用 6 位动态验证码'
                      : 'Use 6-digit authenticator code'
                    : lang === 'zh'
                      ? '手机不在身边？使用恢复码'
                      : 'Use a recovery code'}
                </Button>
                <Button
                  type="link"
                  size="small"
                  style={{ padding: 0 }}
                  onClick={() => {
                    setPending2fa(null);
                    setTotpCode('');
                    setUseRecoveryMode(false);
                  }}
                >
                  {lang === 'zh' ? '返回登录' : 'Back'}
                </Button>
              </Space>
            </Space>
          ) : (
            <LoginForm
              logo={<img src="/logo.svg" alt="AWS Panel" style={{ width: 44, height: 44, borderRadius: 11 }} />}
              title="AWS Panel"
              subTitle={
                lang === 'zh'
                  ? '个人自托管 AWS 管理面板 · 管理员登录'
                  : 'Self-Hosted AWS Panel · Admin Sign In'
              }
              submitter={{
                searchConfig: {
                  submitText: lang === 'zh' ? '登录' : 'Sign In',
                },
              }}
              onFinish={async (vals: any) => {
                try {
                  const res = await api.login(vals.username, vals.password);
                  if (res.requires_2fa) {
                    setPending2fa({ username: vals.username, password: vals.password });
                    setTotpCode('');
                    setUseRecoveryMode(false);
                    return true;
                  }
                  setUsername(res.username || vals.username);
                  setAuthenticated(true);
                  message.success(lang === 'zh' ? '登录成功' : 'Signed in');
                  return true;
                } catch (e: any) {
                  message.error(e.message);
                  return false;
                }
              }}
            >
              <ProFormText
                name="username"
                fieldProps={{
                  size: 'large',
                  prefix: <UserOutlined />,
                }}
                placeholder={lang === 'zh' ? '管理员账号' : 'Admin Username'}
                rules={[{ required: true }]}
              />
              <ProFormText.Password
                name="password"
                fieldProps={{
                  size: 'large',
                  prefix: <LockOutlined />,
                }}
                placeholder={lang === 'zh' ? '管理员密码' : 'Admin Password'}
                rules={[{ required: true }]}
              />
            </LoginForm>
          )}
        </ProCard>
      </div>
    );
  }

  return (
    <RegionFavoritesProvider>
      <MainShell
        lang={lang}
        setLang={setLang}
        themeMode={themeMode}
        setThemeMode={setThemeMode}
        isDark={isDark}
        authEnabled={authEnabled}
        username={username}
        onLogout={handleLogout}
      />
    </RegionFavoritesProvider>
  );
};

export default function App() {
  const [lang, setLangState] = useState<'zh' | 'en'>(() => {
    const saved = localStorage.getItem('awspanel_lang');
    return saved === 'en' ? 'en' : 'zh';
  });
  const setLang = useCallback((next: 'zh' | 'en') => {
    setLangState(next);
    localStorage.setItem('awspanel_lang', next);
  }, []);

  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => {
    const saved = localStorage.getItem('awspanel_theme');
    return saved === 'light' || saved === 'dark' ? saved : 'system';
  });
  const [systemDark, setSystemDark] = useState<boolean>(() =>
    typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true
  );

  useEffect(() => {
    if (!window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    setSystemDark(mq.matches);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);

  const setThemeMode = useCallback((next: ThemeMode) => {
    setThemeModeState(next);
    localStorage.setItem('awspanel_theme', next);
  }, []);

  const isDark = themeMode === 'system' ? systemDark : themeMode === 'dark';

  useEffect(() => {
    document.body.style.background = isDark ? '#0a0a0a' : '#f5f5f5';
    document.documentElement.style.colorScheme = isDark ? 'dark' : 'light';
  }, [isDark]);

  return (
    <ConfigProvider
      locale={lang === 'zh' ? zhCN : enUS}
      theme={{
        algorithm: isDark ? theme.darkAlgorithm : theme.defaultAlgorithm,
        token: isDark
          ? {
              colorPrimary: '#006FEE',
              borderRadius: 8,
              colorBgBase: '#0a0a0a',
              colorBgContainer: '#141414',
            }
          : {
              colorPrimary: '#006FEE',
              borderRadius: 8,
            },
      }}
    >
      <AntdApp>
        <AuthGate
          lang={lang}
          setLang={setLang}
          themeMode={themeMode}
          setThemeMode={setThemeMode}
          isDark={isDark}
        />
      </AntdApp>
    </ConfigProvider>
  );
}
