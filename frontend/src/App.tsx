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
  SettingOutlined,
  SunOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { LoginForm, PageContainer, ProCard, ProFormText, ProLayout } from '@ant-design/pro-components';
import { App as AntdApp, Button, ConfigProvider, Segmented, Space, Spin, Tag, Tooltip, theme } from 'antd';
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
  const [pathname, setPathnameState] = useState<ServiceKey>(getInitialRoute);
  const [catalog, setCatalog] = useState<CatalogResponse | null>(null);
  const [accounts, setAccounts] = useState<AccountSummary[]>([]);
  const [proxyConfig, setProxyConfig] = useState<ProxyConfig>(DEFAULT_PROXY);
  const [bootLoading, setBootLoading] = useState(true);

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
      actionsRender={() => [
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
          <Tag
            color={activeAccount ? 'success' : 'error'}
            style={{ cursor: 'pointer', margin: 0 }}
            onClick={() => setPathname('/accounts')}
          >
            {activeAccount
              ? `${activeAccount.name} (${defaultRegion})`
              : lang === 'zh'
                ? '未配置账户'
                : 'No Account'}
          </Tag>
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
      ]}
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
          style={{ width: 420, maxWidth: '100%' }}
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
                setUsername(res.username);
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
