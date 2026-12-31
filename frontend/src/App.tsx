import React, { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ApartmentOutlined,
  CloudServerOutlined,
  DashboardOutlined,
  DesktopOutlined,
  DollarOutlined,
  GlobalOutlined,
  LogoutOutlined,
  MoonOutlined,
  MoreOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  SunOutlined,
  ThunderboltOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { ProCard } from '@ant-design/pro-components';
import { Alert, App as AntdApp, Button, ConfigProvider, Divider, Grid, Input, Popover, Segmented, Space, Spin, Tag, Tooltip, Typography, theme } from 'antd';
import enUS from 'antd/locale/en_US';
import zhCN from 'antd/locale/zh_CN';
import { api, clearAwsInventory, setUnauthorizedHandler } from './api';
import { AwsScope } from './AwsScope';
import { azure, inventory, type AzureAccount } from './azure';
import { beginPanelSession, endPanelSession, preference, readSession, savePreference, sessionGeneration, writeSession } from './storage';
import { clearLaunchRefs } from './pages/ec2/launchReview';
import { Tabs } from 'antd';
import { RegionFavoritesProvider } from './regionFavorites';
import type { AccountSummary, CatalogResponse, SavedProxySummary } from './types';

export type ServiceAccountScope = 'ec2' | 'lightsail' | 'cloudfront' | 'vpc' | 'costexplorer';
const SERVICE_ACCOUNTS_STORAGE_KEY = 'awspanel_service_accounts_v1';

function readServiceAccounts(): Partial<Record<ServiceAccountScope, string>> {
  try {
    const saved = JSON.parse(preference(SERVICE_ACCOUNTS_STORAGE_KEY) || '{}');
    return saved && typeof saved === 'object' ? saved : {};
  } catch {
    return {};
  }
}

const PasswordLogin = lazy(() => import('./PasswordLogin'));
const PanelLayout = lazy(() => import('./PanelLayout'));
const loadAzureMachines = () => import('./pages/azure/Machines');
const routes = {
  '/azure/vms': loadAzureMachines,
  '/azure/ips': loadAzureMachines,
  '/azure/billing': () => import('./pages/azure/Billing'),
  '/overview': () => import('./pages/OverviewPage').then(m => ({ default: m.OverviewPage })),
  '/accounts': () => import('./pages/AccountsPage').then(m => ({ default: m.AccountsPage })),
  '/settings': () => import('./pages/SettingsPage').then(m => ({ default: m.SettingsPage })),
  '/ec2': () => import('./pages/Ec2Page').then(m => ({ default: m.Ec2Page })),
  '/lightsail': () => import('./pages/LightsailPage').then(m => ({ default: m.LightsailPage })),
  '/cloudfront': () => import('./pages/CloudFrontPage').then(m => ({ default: m.CloudFrontPage })),
  '/vpc': () => import('./pages/VpcPage').then(m => ({ default: m.VpcPage })),
  '/costexplorer': () => import('./pages/CostExplorerPage').then(m => ({ default: m.CostExplorerPage })),
};
type ServiceKey = keyof typeof routes;
const VALID_ROUTES = Object.keys(routes);
const AccountsPage = lazy(routes['/accounts']);
const AzureAccounts = lazy(() => import('./pages/azure/Accounts'));
const AzureVMs = lazy(loadAzureMachines);
const AzureBilling = lazy(routes['/azure/billing']);
const CloudFrontPage = lazy(routes['/cloudfront']);
const CostExplorerPage = lazy(routes['/costexplorer']);
const Ec2Page = lazy(routes['/ec2']);
const LightsailPage = lazy(routes['/lightsail']);
const OverviewPage = lazy(routes['/overview']);
const SettingsPage = lazy(routes['/settings']);
const VpcPage = lazy(routes['/vpc']);

type ThemeMode = 'system' | 'light' | 'dark';

function StartupError({ lang, retry }: { lang: 'zh' | 'en'; retry?: () => void }) {
  const zh = lang === 'zh';
  return (
    <Alert
      style={{ maxWidth: 520, margin: '24px auto' }}
      showIcon
      type="error"
      message={zh ? '面板加载失败，请检查连接后重试。' : 'Panel failed to load. Check your connection and retry.'}
      action={
        <Button size="small" onClick={retry ?? (() => window.location.reload())}>
          {retry ? (zh ? '重试' : 'Retry') : (zh ? '重新加载页面' : 'Reload page')}
        </Button>
      }
    />
  );
}

// A failed lazy import may be cached by the browser after an upgrade.
// Leave a full reload to the user so we never replay an operation automatically.
type BoundaryProps = React.PropsWithChildren<{ lang: 'zh' | 'en'; route?: ServiceKey }>;
class PanelBoundary extends React.Component<BoundaryProps> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  componentDidUpdate(previous: BoundaryProps) {
    if (this.state.failed && this.props.route !== previous.route) this.setState({ failed: false });
  }
  render() {
    const { lang, route, children } = this.props;
    if (this.state.failed) return <StartupError lang={lang} />;
    const spinner = route
      ? <div style={{ textAlign: 'center', padding: 80 }}><Spin size="large" /></div>
      : <Spin size="large" fullscreen />;
    return <Suspense fallback={spinner}>{children}</Suspense>;
  }
}

function getInitialRoute(): ServiceKey {
  const p = window.location.pathname as ServiceKey;
  if (VALID_ROUTES.includes(p)) return p;
  return '/overview';
}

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
  const [azureAccounts, setAzureAccounts] = useState<AzureAccount[]>([]);
  const [accountTab, setAccountTab] = useState('aws');
  const manageAccounts = (tab: 'aws' | 'azure' = 'aws') => {
    setAccountTab(tab);
    setPathname('/accounts');
  };
  const [azureId, setAzureId] = useState(() => readSession('azure_account', { id: '' }).id);
  const activeAzure = azureAccounts.find(a => a.id === azureId) ?? azureAccounts[0];
  const selectAzure = (id: string) => {
    setAzureId(id);
    writeSession('azure_account', { id });
  };
  const [proxies, setProxies] = useState<SavedProxySummary[]>([]);
  const [proxyError, setProxyError] = useState<string>();
  const [bootLoading, setBootLoading] = useState(true);
  const [serviceAccountIds, setServiceAccountIds] = useState<
    Partial<Record<ServiceAccountScope, string>>
  >(() => readServiceAccounts());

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

  const bootRevision = useRef(0);
  const loadAll = useCallback(async () => {
    const revision = ++bootRevision.current;
    try {
      const [cat, accs, px, az] = await Promise.all([
        api.getCatalog(),
        api.listAccounts(),
        api.listProxies().catch((e: Error) => ({ error: e.message })),
        azure.accounts().catch((e: Error) => ({ error: e.message })),
      ]);
      if (revision !== bootRevision.current) return;
      if (!Array.isArray(cat?.regions) || !Array.isArray(cat.os_list) ||
          !Array.isArray(cat.instance_types) || !Array.isArray(accs)) {
        throw new Error('Invalid panel data');
      }
      setCatalog(cat);
      setAccounts(accs);
      if (Array.isArray(az)) setAzureAccounts(az);
      else message.error(az?.error || 'Invalid Azure account list');
      if (!px || 'error' in px) setProxyError(px?.error || 'Invalid proxy list');
      else if (!Array.isArray(px.proxies)) setProxyError('Invalid proxy list');
      else {
        setProxyError(undefined);
        setProxies(px.proxies);
      }
    } catch (e: any) {
      if (revision === bootRevision.current) message.error(e.message || 'Failed to connect backend API');
    } finally {
      if (revision === bootRevision.current) setBootLoading(false);
    }
  }, [message]);

  useEffect(() => {
    // Load only the requested route while the layout and bootstrap data
    // are in flight. React.lazy reuses the browser's module cache.
    void routes[getInitialRoute()]().catch(() => {});
    loadAll();
    return () => { ++bootRevision.current; };
  }, [loadAll]);

  const defaultAccount = useMemo(
    () => accounts.find((a) => a.active) || accounts[0] || null,
    [accounts]
  );
  const globalDefaultRegion =
    defaultAccount?.default_region || catalog?.default_region || 'ap-southeast-1';

  const resolveServiceAccount = useCallback(
    (scope: ServiceAccountScope): AccountSummary | null => {
      const savedId = serviceAccountIds[scope];
      if (savedId) {
        const matched = accounts.find((a) => a.id === savedId);
        if (matched) return matched;
      }
      return defaultAccount;
    },
    [serviceAccountIds, accounts, defaultAccount]
  );

  const handleSelectServiceAccount = useCallback(
    (scope: ServiceAccountScope, accountId: string): AccountSummary | null => {
      const acc = accounts.find((a) => a.id === accountId) || null;
      setServiceAccountIds((prev) => {
        const next = { ...prev, [scope]: accountId };
        savePreference(SERVICE_ACCOUNTS_STORAGE_KEY, JSON.stringify(next));
        return next;
      });
      if (acc) {
        const scopeNames: Record<ServiceAccountScope, string> = {
          ec2: 'EC2',
          lightsail: 'Lightsail',
          cloudfront: 'CloudFront',
          vpc: 'VPC',
          costexplorer: 'Cost Explorer',
        };
        message.success(
          lang === 'zh'
            ? `${scopeNames[scope]} 已切换账户：${acc.name}`
            : `${scopeNames[scope]} switched to: ${acc.name}`
        );
      }
      return acc;
    },
    [accounts, lang, message]
  );

  const activeRouteScope: ServiceAccountScope | null =
    pathname === '/ec2'
      ? 'ec2'
      : pathname === '/lightsail'
        ? 'lightsail'
        : pathname === '/cloudfront'
          ? 'cloudfront'
          : pathname === '/vpc'
            ? 'vpc'
            : pathname === '/costexplorer'
              ? 'costexplorer'
              : null;

  const activeRouteAccount = activeRouteScope ? resolveServiceAccount(activeRouteScope) : defaultAccount;
  const serviceId = activeRouteAccount?.id;

  const routeConfig = useMemo(
    () => ({
      path: '/',
      routes: [
        {
          path: '/manage',
          name: lang === 'zh' ? '管理' : 'Manage',
          routes: [
            {
              path: '/overview',
              name: lang === 'zh' ? '总览' : 'Overview',
              icon: <DashboardOutlined style={{ color: '#1677ff' }} />,
            },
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
          name: 'AWS',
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
        {
          path: '/azure',
          name: 'Azure',
          routes: [{
            path: '/azure/vms',
            name: lang === 'zh' ? '虚拟机' : 'Virtual machines',
            icon: <DesktopOutlined style={{ color: '#0078d4' }} />,
          }, {
            path: '/azure/ips',
            name: lang === 'zh' ? '公网 IP' : 'Public IPs',
            icon: <GlobalOutlined style={{ color: '#0078d4' }} />,
          }, {
            path: '/azure/billing',
            name: lang === 'zh' ? '费用管理' : 'Cost management',
            icon: <DollarOutlined style={{ color: '#0078d4' }} />,
          }],
        },
      ],
    }),
    [lang]
  );

  const pageTitles: Record<ServiceKey, string> = {
    '/azure/vms': lang === 'zh' ? 'Azure 虚拟机' : 'Azure Virtual Machines',
    '/azure/ips': lang === 'zh' ? 'Azure 公网 IP' : 'Azure Public IPs',
    '/azure/billing': lang === 'zh' ? 'Azure 费用管理' : 'Azure cost management',
    '/overview': lang === 'zh' ? '资源总览' : 'Overview',
    '/accounts': lang === 'zh' ? '账户管理' : 'Accounts',
    '/settings': lang === 'zh' ? '系统设置' : 'Settings',
    '/ec2': 'Amazon EC2',
    '/lightsail': 'Amazon Lightsail',
    '/cloudfront': 'Amazon CloudFront',
    '/vpc': 'Amazon VPC',
    '/costexplorer': 'AWS Cost Explorer',
  };

  return (
    <Suspense fallback={<Spin size="large" fullscreen />}>
      <PanelLayout
        pageTitle={pageTitles[pathname]}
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
          const currentProxyName = pathname.startsWith('/azure/')
            ? proxies.find(p => p.id === activeAzure?.proxy_id)?.name
            : activeRouteScope ? activeRouteAccount?.proxy_name : null;
          if (isMobile) {
            return [
              <Space key="mobile-actions" size={6}>
                <Tag
                  color={currentProxyName ? 'purple' : proxies.length > 0 ? 'processing' : 'blue'}
                  style={{ cursor: 'pointer', margin: 0 }}
                  onClick={() => setPathname('/settings')}
                >
                  {currentProxyName
                    ? lang === 'zh'
                      ? '独立代理'
                      : 'Proxy'
                    : proxies.length > 0
                      ? lang === 'zh'
                        ? `代理池 ${proxies.length}`
                        : `Proxies ${proxies.length}`
                      : lang === 'zh'
                        ? '直连'
                        : 'Direct'}
                </Tag>
                <Popover
                  trigger="click"
                  placement="bottomRight"
                  content={
                    <Space direction="vertical" size={12} style={{ minWidth: 200 }}>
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
                color={currentProxyName ? 'purple' : proxies.length > 0 ? 'processing' : 'blue'}
                style={{ cursor: 'pointer', margin: 0 }}
                onClick={() => setPathname('/settings')}
              >
                {currentProxyName
                  ? `${lang === 'zh' ? '出口代理' : 'Proxy'}: ${currentProxyName}`
                  : proxies.length > 0
                    ? lang === 'zh'
                      ? `代理池 (${proxies.length})`
                      : `Proxy Pool (${proxies.length})`
                    : lang === 'zh'
                      ? '本机直连'
                      : 'Direct'}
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
          ];
        }}
      >
        {bootLoading ? (
          <div style={{ textAlign: 'center', padding: 80 }}>
            <Spin size="large" />
          </div>
        ) : !catalog ? (
          <StartupError lang={lang} retry={() => { setBootLoading(true); void loadAll(); }} />
        ) : (
          <PanelBoundary lang={lang} route={pathname}>
            {pathname === '/overview' && (
              <OverviewPage
                lang={lang}
                regions={catalog.regions}
                azureAccounts={azureAccounts}
                onAzure={(id, subscription, tab) => {
                  selectAzure(id);
                  writeSession('azure_subscriptions', { [id]: subscription });
                  if (tab === 'cost' || tab === 'idle') writeSession('azure_billing_tab', { tab });
                  setPathname(tab === 'vm' ? '/azure/vms' : tab === 'ip' ? '/azure/ips' : '/azure/billing');
                }}
                accounts={accounts}
                onNavigateService={(service, accountId) => {
                  if (accountId) {
                    handleSelectServiceAccount(service, accountId);
                  }
                  setPathname(`/${service}` as ServiceKey);
                }}
                onManageAccounts={manageAccounts}
                onOpenSettings={() => setPathname('/settings')}
              />
            )}
            {pathname === '/azure/billing' && (
              <AzureBilling lang={lang} accounts={azureAccounts} account={activeAzure}
                onSelect={selectAzure} onManage={() => manageAccounts('azure')} />
            )}
            {(pathname === '/azure/vms' || pathname === '/azure/ips') && (
              <AzureVMs ips={pathname === '/azure/ips'} lang={lang} accounts={azureAccounts} account={activeAzure}
                onSelect={selectAzure} onManage={() => manageAccounts('azure')} />
            )}
            {pathname === '/accounts' && (
              <Tabs activeKey={accountTab} onChange={setAccountTab} items={[
                { key: 'aws', label: lang === 'zh' ? 'AWS 账户' : 'AWS accounts' },
                { key: 'azure', label: lang === 'zh' ? 'Azure 账户' : 'Azure accounts' },
              ]} />
            )}
            {pathname === '/accounts' && accountTab === 'azure' && (
              <AzureAccounts lang={lang} accounts={azureAccounts} proxies={proxies} onRefresh={loadAll}
                onOpen={(id) => { selectAzure(id); setPathname('/azure/vms'); }} />
            )}
            {pathname === '/accounts' && accountTab === 'aws' && (
              <AccountsPage
                lang={lang}
                accounts={accounts}
                proxies={proxies}
                regions={catalog.regions}
                defaultRegion={globalDefaultRegion}
                onNavigateService={(service, accountId) => {
                  handleSelectServiceAccount(service, accountId);
                  setPathname(`/${service}` as ServiceKey);
                }}
                onManageProxies={() => setPathname('/settings')}
                onRefresh={loadAll}
              />
            )}
            {pathname === '/settings' && (
              <SettingsPage
                lang={lang}
                authEnabled={authEnabled}
                proxies={proxies}
                proxyError={proxyError}
                onRefreshAll={loadAll}
              />
            )}
            <AwsScope id={serviceId}>
            {pathname === '/ec2' && (() => {
              const ec2Acc = resolveServiceAccount('ec2');
              return (
                <Ec2Page
                  key={ec2Acc?.id || 'default'}
                  lang={lang}
                  accountKey={ec2Acc?.id || 'default'}
                  accounts={accounts}
                  activeAccount={ec2Acc}
                  onSelectAccount={(id) => handleSelectServiceAccount('ec2', id)}
                  onManageAccounts={() => manageAccounts()}
                  regions={catalog.regions}
                  osList={catalog.os_list}
                  defaultInstanceTypes={catalog.instance_types}
                  defaultRegion={ec2Acc?.default_region || globalDefaultRegion}
                />
              );
            })()}
            {pathname === '/lightsail' && (() => {
              const lsAcc = resolveServiceAccount('lightsail');
              return (
                <LightsailPage
                  lang={lang}
                  accountKey={lsAcc?.id || 'default'}
                  accounts={accounts}
                  activeAccount={lsAcc}
                  onSelectAccount={(id) => handleSelectServiceAccount('lightsail', id)}
                  onManageAccounts={() => manageAccounts()}
                  regions={catalog.regions}
                  defaultRegion={lsAcc?.default_region || globalDefaultRegion}
                />
              );
            })()}
            {pathname === '/cloudfront' && (() => {
              const cfAcc = resolveServiceAccount('cloudfront');
              return (
                <CloudFrontPage
                  lang={lang}
                  accountKey={cfAcc?.id || 'default'}
                  accounts={accounts}
                  activeAccount={cfAcc}
                  onSelectAccount={(id) => handleSelectServiceAccount('cloudfront', id)}
                  onManageAccounts={() => manageAccounts()}
                />
              );
            })()}
            {pathname === '/vpc' && (() => {
              const vpcAcc = resolveServiceAccount('vpc');
              return (
                <VpcPage
                  lang={lang}
                  accountKey={vpcAcc?.id || 'default'}
                  accounts={accounts}
                  activeAccount={vpcAcc}
                  onSelectAccount={(id) => handleSelectServiceAccount('vpc', id)}
                  onManageAccounts={() => manageAccounts()}
                  regions={catalog.regions}
                  defaultRegion={vpcAcc?.default_region || globalDefaultRegion}
                />
              );
            })()}
            {pathname === '/costexplorer' && (() => {
              const ceAcc = resolveServiceAccount('costexplorer');
              return (
                <CostExplorerPage
                  key={ceAcc?.id || 'default'}
                  lang={lang}
                  accountKey={ceAcc?.id || 'default'}
                  accounts={accounts}
                  activeAccount={ceAcc}
                  onSelectAccount={(id) => handleSelectServiceAccount('costexplorer', id)}
                  onManageAccounts={() => manageAccounts()}
                />
              );
            })()}
            </AwsScope>
          </PanelBoundary>
        )}
      </PanelLayout>
    </Suspense>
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
  const [check, setCheck] = useState<'pending' | 'ready' | 'failed'>('pending');
  const [authEnabled, setAuthEnabled] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);
  const [username, setUsername] = useState<string | null>(null);
  const [pending2fa, setPending2fa] = useState<{ username: string; password: string } | null>(null);
  const [totpCode, setTotpCode] = useState('');
  const [useRecoveryMode, setUseRecoveryMode] = useState(false);
  const [verifying2fa, setVerifying2fa] = useState(false);

  const signOutLocally = useCallback(() => {
    endPanelSession();
    inventory.clear();
    clearAwsInventory();
    clearLaunchRefs();
    setPending2fa(null);
    setTotpCode('');
    setUseRecoveryMode(false);
    setUsername(null);
    setAuthEnabled(true);
    setAuthenticated(false);
    setCheck('ready');
  }, []);

  const checkAuth = useCallback(async () => {
    setCheck('pending');
    const generation = sessionGeneration();
    try {
      const res = await api.authStatus();
      if (typeof res?.auth_enabled !== 'boolean' || typeof res.authenticated !== 'boolean') {
        throw new Error('Invalid authentication status');
      }
      if (res.auth_enabled && !res.authenticated) {
        signOutLocally();
        return;
      }
      beginPanelSession();
      setAuthEnabled(res.auth_enabled);
      setAuthenticated(res.authenticated);
      setUsername(res.username || null);
      setCheck('ready');
    } catch {
      if (generation === sessionGeneration()) setCheck('failed');
    }
  }, [signOutLocally]);

  useEffect(() => {
    const unsubscribe = setUnauthorizedHandler(signOutLocally);
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'awspanel_logout' && event.newValue) signOutLocally();
    };
    window.addEventListener('storage', onStorage);
    checkAuth();
    return () => {
      unsubscribe();
      window.removeEventListener('storage', onStorage);
    };
  }, [checkAuth, signOutLocally]);

  const handleLogout = async () => {
    try {
      const res = await api.logout();
      if (!res?.ok) throw new Error(lang === 'zh' ? '退出登录失败' : 'Sign out failed');
      signOutLocally();
      savePreference('awspanel_logout', String(Date.now()));
      message.success(lang === 'zh' ? '已退出登录' : 'Logged out');
    } catch (e: any) {
      message.error(e.message);
    }
  };

  if (check !== 'ready') {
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
        {check === 'pending' ? <Spin size="large" /> : <StartupError lang={lang} retry={checkAuth} />}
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
        beginPanelSession();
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
            <PasswordLogin
              lang={lang}
              onFinish={async (vals) => {
                try {
                  const res = await api.login(vals.username, vals.password);
                  if (res.requires_2fa) {
                    setPending2fa({ username: vals.username, password: vals.password });
                    setTotpCode('');
                    setUseRecoveryMode(false);
                    return true;
                  }
                  if (!res.ok) return false;
                  beginPanelSession();
                  setUsername(res.username || vals.username);
                  setAuthenticated(true);
                  message.success(lang === 'zh' ? '登录成功' : 'Signed in');
                  return true;
                } catch (e: any) {
                  message.error(e.message);
                  return false;
                }
              }}
            />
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
    const saved = preference('awspanel_lang');
    return saved === 'en' ? 'en' : 'zh';
  });
  const setLang = useCallback((next: 'zh' | 'en') => {
    setLangState(next);
    savePreference('awspanel_lang', next);
  }, []);

  const [themeMode, setThemeModeState] = useState<ThemeMode>(() => {
    const saved = preference('awspanel_theme');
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
    savePreference('awspanel_theme', next);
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
        <PanelBoundary lang={lang}>
          <AuthGate
            lang={lang}
            setLang={setLang}
            themeMode={themeMode}
            setThemeMode={setThemeMode}
            isDark={isDark}
          />
        </PanelBoundary>
      </AntdApp>
    </ConfigProvider>
  );
}
