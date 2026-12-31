import { awsChanges } from './pages/instances/overviewChanges';
import { clearSessionWhere, sessionGeneration } from './storage';
import { createAwsRegions } from './pages/instances/awsRegions';
import { createEc2Inventory } from './pages/ec2/inventory';
import type {
  AccountSummary,
  CatalogResponse,
  CheckIpResult,
  CloudFrontDist,
  CostRow,
  Ec2Instance,
  InstanceTypeInfo,
  LaunchTemplate,
  ProxyConfig,
  QuotaItem,
  VpcItem,
} from './types';

let onUnauthorizedHandler: (() => void) | null = null;
export function setUnauthorizedHandler(fn: () => void) {
  onUnauthorizedHandler = fn;
  return () => {
    if (onUnauthorizedHandler === fn) onUnauthorizedHandler = null;
  };
}

export class ApiError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const generation = sessionGeneration();
  const resp = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options?.headers ?? {}),
    },
  });
  const text = await resp.text();
  if (generation !== sessionGeneration()) throw new ApiError('Session changed', 401);
  let data: any = {};
  try {
    data = !text && resp.status === 204 ? {} : JSON.parse(text);
  } catch {
    // A proxy can return an HTML error page with HTTP 200. Do not replace
    // the last successful inventory or confirm a write with that response.
    if (resp.ok) throw new ApiError('Invalid JSON response', resp.status);
    // Do not display or persist gateway pages and echoed request bodies.
    data = { error: { message: 'HTTP ' + resp.status } };
  }
  if (!resp.ok) {
    // A rejected current password or cloud credential does not end the panel session.
    if (resp.status === 401 && data?.error?.code === 'UNAUTHORIZED' && onUnauthorizedHandler) {
      onUnauthorizedHandler();
    }
    const msg = data?.error?.message || data?.message || `HTTP ${resp.status}`;
    const code = data?.error?.code ? `[${data.error.code}] ` : '';
    throw new ApiError(`${code}${msg}`, resp.status);
  }
  return data as T;
}

type RequestFn = typeof request;
const buildApi = (request: RequestFn) => ({
  // Auth
  authStatus: () =>
    request<{ auth_enabled: boolean; authenticated: boolean; username?: string | null }>(
      '/api/auth/status'
    ),
  login: (username: string, password: string, totp_code?: string) =>
    request<{
      ok: boolean;
      requires_2fa?: boolean;
      username?: string;
      used_recovery_code?: boolean;
      remaining_recovery_codes?: number | null;
    }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ username, password, totp_code: totp_code || undefined }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),
  get2faStatus: () =>
    request<{
      auth_enabled: boolean;
      enabled: boolean;
      enabled_at?: string | null;
      remaining_recovery_codes: number;
      env_bypass: boolean;
    }>('/api/auth/2fa/status'),
  setup2fa: () =>
    request<{
      secret: string;
      otpauth_uri: string;
      issuer: string;
      account: string;
    }>('/api/auth/2fa/setup', { method: 'POST' }),
  enable2fa: (current_password: string, code: string) =>
    request<{
      ok: boolean;
      recovery_codes: string[];
      session_version: number;
    }>('/api/auth/2fa/enable', {
      method: 'POST',
      body: JSON.stringify({ current_password, code }),
    }),
  disable2fa: (current_password: string, code: string) =>
    request<{ ok: boolean }>('/api/auth/2fa/disable', {
      method: 'POST',
      body: JSON.stringify({ current_password, code }),
    }),
  regenerate2faRecoveryCodes: (current_password: string, code: string) =>
    request<{ ok: boolean; recovery_codes: string[] }>('/api/auth/2fa/recovery-codes', {
      method: 'POST',
      body: JSON.stringify({ current_password, code }),
    }),
  changePassword: (current_password: string, new_password: string) =>
    request<{ ok: boolean; session_version?: number }>('/api/auth/change-password', {
      method: 'POST',
      body: JSON.stringify({ current_password, new_password }),
    }),
  revokeOtherSessions: () =>
    request<{ ok: boolean; session_version: number }>('/api/auth/revoke-sessions', {
      method: 'POST',
    }),
  listAuditLogs: (limit = 200, azure = false) =>
    request<import('./types').AuditLogEntry[]>(`/api/audit-logs?limit=${limit}${azure ? '&azure=true' : ''}`),
  clearAuditLogs: () => request<{ ok: boolean }>('/api/audit-logs', { method: 'DELETE' }),
  getSystemInfo: () =>
    request<{
      version: string;
      started_at: string;
      uptime_seconds: number;
      bind_addr: string;
      auth_enabled: boolean;
      totp_enabled?: boolean;
      admin_username: string;
      session_version: number;
      network_mode: string;
      counts: {
        saved_accounts: number;
        has_env_account: boolean;
        has_temp_account: boolean;
        templates: number;
        managed_keys: number;
        audit_logs: number;
      };
    }>('/api/settings/system-info'),
  exportBackup: () =>
    request<{
      format: string;
      exported_at: string;
      cipher: string;
      note: string;
      payload: string;
    }>('/api/settings/backup'),

  getCatalog: () => request<CatalogResponse>('/api/catalog'),

  // Accounts
  listAccounts: () => request<AccountSummary[]>('/api/accounts'),
  addAccount: (body: {
    name: string;
    access_key_id: string;
    secret_access_key: string;
    session_token?: string;
    default_region?: string;
    note?: string;
    activate?: boolean;
    proxy_id?: string;
  }) => request<AccountSummary>('/api/accounts', { method: 'POST', body: JSON.stringify(body) }),
  updateAccount: (
    id: string,
    body: {
      name?: string;
      default_region?: string;
      note?: string;
      access_key_id?: string;
      secret_access_key?: string;
      session_token?: string;
      clear_session_token?: boolean;
      proxy_id?: string;
    }
  ) =>
    request<AccountSummary>(`/api/accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  setTempAccount: (body: {
    access_key_id: string;
    secret_access_key: string;
    session_token?: string;
    default_region?: string;
    note?: string;
    proxy_id?: string;
  }) => request<AccountSummary>('/api/accounts/temp', { method: 'POST', body: JSON.stringify(body) }),
  checkAccountIp: (id: string) =>
    request<CheckIpResult>(`/api/accounts/${encodeURIComponent(id)}/check-ip`, { method: 'POST' }),
  verifyAccount: (id: string) =>
    request<{ ok: boolean; account_id: string; arn: string; user_id: string }>(`/api/accounts/${id}/verify`, {
      method: 'POST',
    }),
  probeAccountCapabilities: (id: string, full_region_scan = false) =>
    request<{
      ok: boolean;
      account: AccountSummary;
      profile: import('./types').AccountProfile;
      auto_fixed_region?: string | null;
    }>(`/api/accounts/${encodeURIComponent(id)}/capabilities`, {
      method: 'POST',
      body: JSON.stringify({ full_region_scan }),
    }),
  checkAccountActiveServices: (account_ids?: string[]) =>
    request<import('./types').AccountActiveServicesResponse>('/api/accounts/active-services', {
      method: 'POST',
      body: JSON.stringify({ account_ids: account_ids ?? [] }),
    }),
  deleteAccount: (id: string) => request<{ ok: boolean }>(`/api/accounts/${id}`, { method: 'DELETE' }),

  // Settings / Network & Multi-Proxy Pool
  checkIp: (cfg?: ProxyConfig) =>
    request<CheckIpResult>('/api/settings/check-ip', {
      method: 'POST',
      body: JSON.stringify(cfg ?? { mode: 'direct' }),
    }),
  listProxies: () =>
    request<{ proxies: import('./types').SavedProxySummary[] }>('/api/proxies'),
  addProxy: (body: {
    name?: string;
    proxy_type?: string;
    host?: string;
    port?: number;
    username?: string;
    password?: string;
    note?: string;
    link?: string;
  }) =>
    request<import('./types').SavedProxySummary>('/api/proxies', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateProxy: (
    id: string,
    body: {
      name?: string;
      proxy_type?: string;
      host?: string;
      port?: number;
      username?: string;
      password?: string;
      clear_auth?: boolean;
      note?: string;
    }
  ) =>
    request<import('./types').SavedProxySummary>(`/api/proxies/${encodeURIComponent(id)}`, {
      method: 'PUT',
      body: JSON.stringify(body),
    }),
  deleteProxy: (id: string) =>
    request<{ ok: boolean }>(`/api/proxies/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  testProxy: (id: string) =>
    request<CheckIpResult>(`/api/proxies/${encodeURIComponent(id)}/test`, { method: 'POST' }),
  getFavoriteRegions: () => request<{ regions: string[] }>('/api/settings/favorite-regions'),
  setFavoriteRegions: (regions: string[]) =>
    request<{ regions: string[] }>('/api/settings/favorite-regions', {
      method: 'PUT',
      body: JSON.stringify({ regions }),
    }),
  getFavorites: () =>
    request<{
      regions: string[];
      ec2_instance_types: string[];
      lightsail_bundles: string[];
      lightsail_blueprints: string[];
    }>('/api/settings/favorites'),
  setFavorites: (
    kind: 'regions' | 'ec2_instance_types' | 'lightsail_bundles' | 'lightsail_blueprints',
    items: string[]
  ) =>
    request<{ kind: string; items: string[] }>('/api/settings/favorites', {
      method: 'PUT',
      body: JSON.stringify({ kind, items }),
    }),

  // EC2
  checkQuota: (region: string) =>
    request<{ region: string; quotas: QuotaItem[] }>('/api/ec2/quota', {
      method: 'POST',
      body: JSON.stringify({ region }),
    }),
  ondemandPrices: (region: string, product: 'linux' | 'windows' = 'linux', force = false) =>
    request<{
      region: string;
      os: string;
      source: string;
      fetched_at: string;
      hours_per_month: number;
      count: number;
      prices: Record<string, { hourly: number; monthly: number }>;
      ebs: { fallback_types?: string[]; gp3: number; gp2: number; st1: number; sc1: number };
    }>('/api/ec2/ondemand-prices', {
      method: 'POST',
      body: JSON.stringify({ region, product, force }),
    }),
  spotPrices: (region: string, product: 'linux' | 'windows' = 'linux', force = false) =>
    request<{
      region: string;
      product: string;
      fetched_at: string;
      hours_per_month: number;
      count: number;
      prices: Record<
        string,
        {
          min_hourly: number;
          max_hourly: number;
          min_monthly: number;
          max_monthly: number;
          cheapest_az: string;
          az_hourly: Record<string, number>;
        }
      >;
    }>('/api/ec2/spot-prices', {
      method: 'POST',
      body: JSON.stringify({ region, product, force }),
    }),
  listRegionStatuses: () =>
    request<import('./types').RegionStatusesResponse>('/api/ec2/regions/status'),
  enableRegion: (region: string) =>
    request<{ ok: boolean; region: string; opt_status: string }>('/api/ec2/regions/enable', {
      method: 'POST',
      body: JSON.stringify({ region }),
    }),
  disableRegion: (region: string) =>
    request<{ ok: boolean; region: string; opt_status: string }>('/api/ec2/regions/disable', {
      method: 'POST',
      body: JSON.stringify({ region }),
    }),
  listInstanceTypes: (region: string) =>
    request<InstanceTypeInfo[]>(`/api/ec2/instance-types?region=${encodeURIComponent(region)}`),
  listKeyPairs: (region: string) =>
    request<{ key_pairs: Array<{ key_name: string; key_pair_id: string; key_type: string; fingerprint: string }> }>(
      `/api/ec2/key-pairs?region=${encodeURIComponent(region)}`
    ),
  createKeyPair: (region: string, key_name: string, save_to_panel = true) =>
    request<{ key_name: string; key_pair_id: string; key_material: string; managed_id?: string | null }>(
      '/api/ec2/key-pairs',
      {
        method: 'POST',
        body: JSON.stringify({ region, key_name, save_to_panel }),
      }
    ),
  listManagedKeys: (region?: string) =>
    request<{ managed_keys: import('./types').ManagedKeyPairSummary[] }>(
      `/api/ec2/managed-keys${region ? `?region=${encodeURIComponent(region)}` : ''}`
    ),
  deleteManagedKey: (id: string) =>
    request<{ ok: boolean }>(`/api/ec2/managed-keys/${id}`, { method: 'DELETE' }),
  downloadManagedKey: (id: string) =>
    request<{ key_name: string; region: string; key_pair_id: string; key_material: string }>(
      `/api/ec2/managed-keys/${id}/download`
    ),
  scanAllRegions: (scope: 'popular' | 'all' = 'popular', regions?: string[]) =>
    request<{
      scanned_regions: string[];
      instances: import('./types').ScannedInstanceItem[];
      orphaned_eips: import('./types').OrphanedEipItem[];
    }>('/api/ec2/scan-all', { method: 'POST', body: JSON.stringify({ scope, regions }) }),
  listEips: (region: string) =>
    request<{
      region: string;
      eips: import('./types').ElasticIpItem[];
      instances: import('./types').BindableEc2Instance[];
      instances_complete?: boolean;
    }>('/api/ec2/eips', {
      method: 'POST',
      body: JSON.stringify({ region }),
    }),
  allocateStandaloneEip: (region: string, name = '', instance_id = '') =>
    request<{ ok: boolean; allocation_id: string; association_id: string; public_ip: string }>(
      '/api/ec2/eip/allocate',
      {
        method: 'POST',
        body: JSON.stringify({ region, name, instance_id }),
      }
    ),
  associateEip: (region: string, allocation_id: string, instance_id: string) =>
    request<{ ok: boolean; allocation_id: string; association_id: string; instance_id: string }>(
      '/api/ec2/eip/associate',
      {
        method: 'POST',
        body: JSON.stringify({ region, allocation_id, instance_id }),
      }
    ),
  disassociateEip: (region: string, association_id: string, allocation_id = '') =>
    request<{ ok: boolean }>('/api/ec2/eip/disassociate', {
      method: 'POST',
      body: JSON.stringify({ region, association_id, allocation_id }),
    }),
  releaseEip: (region: string, allocation_id: string, association_id?: string) =>
    request<{ ok: boolean }>('/api/ec2/eip/release', {
      method: 'POST',
      body: JSON.stringify({ region, allocation_id, association_id: association_id || undefined }),
    }),
  probeConnectivity: (body: {
    host: string;
    port: number;
    mode: 'tcp' | 'http' | 'socks5';
    username?: string;
    password?: string;
  }) =>
    request<import('./types').ProbeResult>('/api/ec2/probe', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  terminationProtection: (region: string, instance_id: string, isProtected?: boolean) =>
    request<{ ok: boolean; instance_id: string; protected: boolean }>(
      '/api/ec2/instances/protection',
      {
        method: 'POST',
        body: JSON.stringify({ region, instance_id, protected: isProtected }),
      }
    ),
  listTemplates: () => request<LaunchTemplate[]>('/api/ec2/templates'),
  saveTemplate: (tpl: Omit<LaunchTemplate, 'id' | 'created_at'> & { id?: string; created_at?: string }) =>
    request<LaunchTemplate>('/api/ec2/templates', {
      method: 'POST',
      body: JSON.stringify({ id: '', created_at: '', ...tpl }),
    }),
  deleteTemplate: (id: string) => request<{ ok: boolean }>(`/api/ec2/templates/${id}`, { method: 'DELETE' }),
  launchInstance: (payload: Record<string, any>) =>
    request<{
      ok: boolean;
      region: string;
      ami_id: string;
      ami_name: string;
      instance_ids: string[];
      default_user?: string;
      os_family?: string;
      ipv6_enabled?: boolean;
      wavelength_note?: string;
      review_required?: boolean;
    }>('/api/ec2/launch', { method: 'POST', body: JSON.stringify(payload) }),
  reviewEc2Launch: (region: string, request_id: string, acknowledge = false) =>
    request<{
      status: 'confirmed' | 'closed' | 'missing' | 'pending';
      request_id?: string;
      instance_ids?: string[];
      can_close?: boolean;
    }>('/api/ec2/launch/review', {
      method: 'POST', body: JSON.stringify({ region, request_id, acknowledge }),
    }),
  checkInstances: (region: string, include_traffic = true, accountId?: string) =>
    request<{
      region: string;
      instances: Ec2Instance[];
      eips?: import('./types').ElasticIpItem[] | null;
    }>('/api/ec2/instances', {
      method: 'POST',
      headers: accountId ? { 'X-AWS-Account-Id': accountId } : undefined,
      body: JSON.stringify({ region, include_traffic }),
    }),
  instanceAction: (
    region: string,
    instance_ids: string[],
    action: 'start' | 'stop' | 'reboot' | 'terminate',
    release_eips = false,
    confirmed_eips?: { instance_id: string; allocation_id: string; association_id: string }[]
  ) =>
    request<{ ok: boolean; released_eips?: string[]; unconfirmed_eips?: string[]; unconfirmed_instances?: string[] }>('/api/ec2/instances/action', {
      method: 'POST',
      body: JSON.stringify({ region, instance_ids, action, release_eips, confirmed_eips }),
    }),
  renameInstances: (region: string, instance_ids: string[], name: string) =>
    request<{ ok: boolean }>('/api/ec2/instances/rename', {
      method: 'POST',
      body: JSON.stringify({ region, instance_ids, name }),
    }),
  getEc2Credential: (region: string, instance_id: string, key_name?: string) =>
    request<{
      ok: boolean;
      saved_password?: string | null;
      saved_username?: string | null;
      saved_password_at?: string | null;
      managed_key?: import('./types').ManagedKeyPairSummary | null;
      key_username?: string | null;
      login_username?: string | null;
      ami_name?: string | null;
    }>('/api/ec2/instances/credential', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id, key_name: key_name || undefined }),
    }),
  resetEc2Password: (region: string, instance_id: string, new_password: string, platform?: string) =>
    request<{
      ok: boolean;
      region: string;
      instance_id: string;
      username: string;
      saved_password: string | null;
      password_saved: boolean;
    }>('/api/ec2/instances/reset-password', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id, new_password, platform }),
    }),
  getWindowsPassword: (
    region: string,
    instance_id: string,
    private_key_pem: string,
    managed_key_id?: string | null
  ) =>
    request<{ ready: boolean; message?: string; encrypted_data: string; decrypted_password?: string | null }>(
      '/api/ec2/instances/windows-password',
      {
        method: 'POST',
        body: JSON.stringify({ region, instance_id, private_key_pem, managed_key_id }),
      }
    ),
  getUserData: (region: string, instance_id: string) =>
    request<{ userdata: string }>('/api/ec2/instances/userdata/get', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id }),
    }),
  setUserData: (region: string, instance_id: string, userdata: string) =>
    request<{ ok: boolean; note: string }>('/api/ec2/instances/userdata/set', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id, userdata }),
    }),
  reinstallInstance: (region: string, instance_id: string, os_id: string, arch = 'x86_64') =>
    request<{ ok: boolean; task_id: string; ami_id: string; ami_name: string }>('/api/ec2/instances/reinstall', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id, os_id, arch }),
    }),
  rotateIp: (region: string, instance_id: string) =>
    request<{ ok: boolean; new_public_ip: string }>('/api/ec2/instances/rotate-ip', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id }),
    }),
  allocateEip: (region: string, instance_id: string) =>
    request<{ ok: boolean; allocation_id: string; public_ip: string }>('/api/ec2/instances/allocate-eip', {
      method: 'POST',
      body: JSON.stringify({ region, instance_id }),
    }),
  manageIps: (body: Record<string, any>) =>
    request<any>('/api/ec2/instances/ips', { method: 'POST', body: JSON.stringify(body) }),
  manageEc2Firewall: (body: {
    region: string;
    instance_id: string;
    op: 'list' | 'open_all' | 'add_rule' | 'revoke_rule';
    group_id?: string;
    protocol?: string;
    from_port?: number;
    to_port?: number;
    cidr?: string;
    is_ipv6?: boolean;
    description?: string;
  }) => request<any>('/api/ec2/instances/firewall', { method: 'POST', body: JSON.stringify(body) }),
  createAga: (body: { region: string; instance_id: string; name?: string; from_port?: number; to_port?: number; protocol?: string }) =>
    request<any>('/api/ec2/instances/create-aga', { method: 'POST', body: JSON.stringify(body) }),

  // VPC
  listVpcs: (region: string) =>
    request<{ region: string; vpcs: VpcItem[] }>('/api/vpc/list', { method: 'POST', body: JSON.stringify({ region }) }),
  createDefaultVpc: (region: string) =>
    request<{ ok: boolean; vpc_id: string }>('/api/vpc/create-default', { method: 'POST', body: JSON.stringify({ region }) }),
  createVpc: (body: { region: string; cidr_block: string; name?: string; enable_ipv6?: boolean }) =>
    request<{ ok: boolean; vpc_id: string }>('/api/vpc/create', { method: 'POST', body: JSON.stringify(body) }),
  enableVpcIpv6: (region: string, vpc_id: string) =>
    request<{ ok: boolean }>('/api/vpc/enable-ipv6', { method: 'POST', body: JSON.stringify({ region, vpc_id }) }),
  openSecurityGroup: (region: string, group_id: string) =>
    request<{ ok: boolean }>('/api/vpc/open-sg', { method: 'POST', body: JSON.stringify({ region, group_id }) }),
  deleteVpc: (region: string, vpc_id: string) =>
    request<{ ok: boolean }>('/api/vpc/delete', { method: 'POST', body: JSON.stringify({ region, vpc_id }) }),

  // Lightsail
  listLightsail: (region: string) =>
    request<{ region: string; instances: any[]; static_ips: any[] }>('/api/lightsail/instances', {
      method: 'POST',
      body: JSON.stringify({ region }),
    }),
  getLightsailCatalog: (region: string) =>
    request<{ region: string; blueprints: any[]; bundles: any[]; availability_zones: string[] }>('/api/lightsail/catalog', {
      method: 'POST',
      body: JSON.stringify({ region }),
    }),
  launchLightsail: (body: Record<string, any>) =>
    request<{
      ok: boolean;
      region?: string;
      instance_names?: string[];
      unsaved_passwords?: string[];
      is_windows?: boolean;
      mode?: string;
    }>('/api/lightsail/launch', { method: 'POST', body: JSON.stringify(body) }),
  lightsailAction: (
    region: string,
    instance_names: string | string[],
    action: 'start' | 'stop' | 'reboot' | 'delete',
    release_static_ips = false,
    confirmed_ips?: { name: string; arn: string; attachedTo: string; ipAddress: string }[]
  ) =>
    request<{
      ok: boolean;
      succeeded?: string[];
      failed?: Array<{ name: string; error: string }>;
      released_static_ips?: string[];
      unconfirmed_static_ips?: string[];
    }>('/api/lightsail/action', {
      method: 'POST',
      body: JSON.stringify(
        Array.isArray(instance_names)
          ? { region, instance_names, action, release_static_ips, confirmed_ips }
          : { region, instance_name: instance_names, action, release_static_ips, confirmed_ips }
      ),
    }),
  lightsailStaticIp: (body: { region: string; instance_name: string; op: 'attach_new' | 'detach_release'; static_ip_name?: string; static_ip_arn?: string; ip_address?: string }) =>
    request<{ ok: boolean; static_ip_name?: string }>('/api/lightsail/static-ip', { method: 'POST', body: JSON.stringify(body) }),
  lightsailOpenPorts: (body: { region: string; instance_name: string; open_all?: boolean; from_port?: number; to_port?: number; protocol?: string }) =>
    request<{ ok: boolean }>('/api/lightsail/open-ports', { method: 'POST', body: JSON.stringify(body) }),
  manageLightsailPorts: (body: {
    region: string;
    instance_name: string;
    op: 'list' | 'open_all' | 'add_port' | 'close_port';
    from_port?: number;
    to_port?: number;
    protocol?: string;
    cidr?: string;
  }) => request<any>('/api/lightsail/ports', { method: 'POST', body: JSON.stringify(body) }),
  getLightsailAccess: (region: string, instance_name: string, protocol: 'ssh' | 'rdp' = 'ssh') =>
    request<{
      ok: boolean;
      region: string;
      instance_name: string;
      protocol: string;
      username: string;
      ip_address: string;
      password?: string | null;
      saved_password?: string | null;
      saved_username?: string | null;
      saved_password_at?: string | null;
      password_ssh_command?: string | null;
      pem_filename: string;
      default_private_key_pem?: string | null;
      temp_private_key_pem?: string | null;
      cert_key?: string | null;
      ssh_command: string;
    }>('/api/lightsail/access', {
      method: 'POST',
      body: JSON.stringify({ region, instance_name, protocol }),
    }),
  getLightsailBucketBundles: (region: string) =>
    request<{ region: string; bundles: import('./types').LightsailBucketBundle[] }>(
      '/api/lightsail/buckets/bundles',
      { method: 'POST', body: JSON.stringify({ region }) }
    ),
  listLightsailBuckets: (region: string) =>
    request<{
      region: string;
      buckets: import('./types').LightsailBucketItem[];
      bundles: import('./types').LightsailBucketBundle[];
    }>('/api/lightsail/buckets', { method: 'POST', body: JSON.stringify({ region }) }),
  createLightsailBucket: (body: {
    region: string;
    bucket_name: string;
    bundle_id: string;
    public_read: boolean;
    enable_versioning?: boolean;
    auto_create_key?: boolean;
  }) =>
    request<{
      ok: boolean;
      region: string;
      bucket_name: string;
      bundle_id: string;
      endpoint: string;
      url: string;
      public_read: boolean;
      access_key?: import('./types').LightsailBucketAccessKey | null;
      key_error?: string | null;
    }>('/api/lightsail/buckets/create', { method: 'POST', body: JSON.stringify(body) }),
  updateLightsailBucket: (body: {
    region: string;
    bucket_name: string;
    public_read?: boolean;
    enable_versioning?: boolean;
    bundle_id?: string;
  }) =>
    request<{ ok: boolean; bucket_name: string }>('/api/lightsail/buckets/update', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteLightsailBucket: (region: string, bucket_name: string, force_delete: boolean) =>
    request<{ ok: boolean }>('/api/lightsail/buckets/delete', {
      method: 'POST',
      body: JSON.stringify({ region, bucket_name, force_delete }),
    }),
  manageLightsailBucketKeys: (body: {
    region: string;
    bucket_name: string;
    op: 'list' | 'create' | 'delete';
    access_key_id?: string;
  }) =>
    request<{
      ok: boolean;
      region: string;
      bucket_name: string;
      endpoint: string;
      url: string;
      keys?: import('./types').LightsailBucketAccessKey[];
      access_key?: import('./types').LightsailBucketAccessKey;
    }>('/api/lightsail/buckets/keys', { method: 'POST', body: JSON.stringify(body) }),

  // CloudFront & ACM (us-east-1)
  listCloudFront: () => request<{ distributions: CloudFrontDist[] }>('/api/cloudfront/list', { method: 'POST', body: '{}' }),
  createCloudFront: (body: {
    origin_domain: string;
    origin_protocol_policy: string;
    viewer_protocol_policy: string;
    price_class: string;
    comment?: string;
    aliases?: string[];
    acm_certificate_arn?: string | null;
    origin_http_port?: number;
    origin_https_port?: number;
    forward_host_header?: boolean;
  }) =>
    request<{ ok: boolean; id: string; domain_name: string; status?: string; aliases?: string[] }>(
      '/api/cloudfront/create',
      { method: 'POST', body: JSON.stringify(body) }
    ),
  getCloudFrontConfig: (id: string) =>
    request<import('./types').CloudFrontDistConfig>('/api/cloudfront/config', {
      method: 'POST',
      body: JSON.stringify({ id }),
    }),
  updateCloudFront: (body: {
    id: string;
    aliases?: string[];
    acm_certificate_arn?: string;
    origin_domain?: string;
    origin_http_port?: number;
    origin_https_port?: number;
    origin_protocol_policy?: string;
    viewer_protocol_policy?: string;
    price_class?: string;
    comment?: string;
    forward_host_header?: boolean;
  }) => request<{ ok: boolean; id: string }>('/api/cloudfront/update', { method: 'POST', body: JSON.stringify(body) }),
  toggleCloudFront: (id: string, enabled: boolean) =>
    request<{ ok: boolean }>('/api/cloudfront/toggle', { method: 'POST', body: JSON.stringify({ id, enabled }) }),
  invalidateCloudFront: (id: string, paths: string[]) =>
    request<{ ok: boolean; invalidation_id: string }>('/api/cloudfront/invalidate', {
      method: 'POST',
      body: JSON.stringify({ id, paths }),
    }),
  deleteCloudFront: (id: string) =>
    request<{ ok: boolean }>('/api/cloudfront/delete', { method: 'POST', body: JSON.stringify({ id }) }),
  listCloudFrontCerts: () =>
    request<{ region: string; certificates: import('./types').AcmCertificate[] }>('/api/cloudfront/certs', {
      method: 'POST',
      body: '{}',
    }),
  requestCloudFrontCert: (domain_name: string, subject_alternative_names: string[] = []) =>
    request<{ ok: boolean; certificate: import('./types').AcmCertificate }>('/api/cloudfront/certs/request', {
      method: 'POST',
      body: JSON.stringify({ domain_name, subject_alternative_names }),
    }),
  deleteCloudFrontCert: (arn: string) =>
    request<{ ok: boolean }>('/api/cloudfront/certs/delete', {
      method: 'POST',
      body: JSON.stringify({ arn }),
    }),

  // Overview Dashboard
  getOverviewSummary: (account_ids: string[] = [], include_cost = false) =>
    request<import('./types').OverviewSummaryResponse>('/api/overview/summary', {
      method: 'POST',
      body: JSON.stringify({ account_ids, include_cost }),
    }),

  // Cost Explorer & Free Credits
  queryCost: (body: {
    start?: string;
    end?: string;
    granularity: 'MONTHLY' | 'DAILY';
    group_by_service?: boolean;
  }) =>
    request<{
      start: string;
      end: string;
      granularity: string;
      group_by_service?: boolean;
      total: string;
      unit: string;
      rows: CostRow[];
      services?: import('./types').CostServiceRow[];
    }>('/api/cost-explorer/query', { method: 'POST', body: JSON.stringify(body) }),
  getCredits: (lang: 'zh' | 'en' = 'zh') =>
    request<import('./types').CreditsResponse>('/api/cost-explorer/credits', {
      method: 'POST',
      body: JSON.stringify({ lang }),
    }),
});

export const api = buildApi(request);

export function createAwsApi(accountId?: string) {
  // An async continuation belongs to the account that started it, even after navigation.
  return buildApi(<T>(url: string, options?: RequestInit) => {
    if (!accountId) return Promise.reject(new Error('请先选择 AWS 账户 / Select an AWS account'));
    const send = () => request<T>(url, {
      ...options,
      headers: { ...options?.headers, 'X-AWS-Account-Id': accountId },
    });
    // Invalidate lists fetched on other pages as well, even if a response was lost.
    const body = typeof options?.body === 'string' ? JSON.parse(options.body) : undefined;
    const region = body?.region;
    if (url.startsWith('/api/cloudfront/')) {
      const lists = awsRegions.forCloudFront(accountId);
      const change = url.slice('/api/cloudfront/'.length);
      if (['certs/request', 'certs/delete'].includes(change)) {
        return send().finally(lists.certificates.invalidate);
      }
      if (['create', 'update', 'delete', 'toggle'].includes(change)) {
        return send().finally(() => {
          lists.distributions.invalidate();
          if (change !== 'toggle') lists.certificates.invalidate();
        });
      }
    }
    if (!region) return send();
    if (['/api/lightsail/buckets/create', '/api/lightsail/buckets/update', '/api/lightsail/buckets/delete'].includes(url) ||
        (url === '/api/lightsail/buckets/keys' && body.op !== 'list')) {
      const { buckets } = awsRegions.forRegion(accountId, region);
      return send().finally(buckets.invalidate);
    }
    const addressChange = url.startsWith('/api/ec2/eip/');
    const instanceChange = ['/api/ec2/instances/action', '/api/ec2/instances/rotate-ip',
      '/api/ec2/instances/allocate-eip', '/api/ec2/launch'].includes(url) ||
      (url === '/api/ec2/instances/ips' && body.op !== 'list');
    const lightsailChange = ['/api/lightsail/launch', '/api/lightsail/action', '/api/lightsail/static-ip'].includes(url);
    const networkChange = url.startsWith('/api/vpc/') && url !== '/api/vpc/list';
    if (!addressChange && !instanceChange && !lightsailChange && !networkChange) return send();
    const lists = awsRegions.forRegion(accountId, region);
    const instances = addressChange ? ec2Inventory.forRegion(accountId, region) : undefined;
    return send().finally(() => {
      if (addressChange || instanceChange || lightsailChange) awsChanges.mark(accountId, region);
      if (addressChange || instanceChange) lists.eips.invalidate();
      instances?.invalidate();
      if (lightsailChange) lists.lightsail.invalidate();
      if (networkChange) lists.vpcs.invalidate();
    });
  });
}

export function clearAwsInventory(account?: string) {
  awsRegions.clear(account);
  ec2Inventory.clear(account);
  if (account) awsChanges.mark(account, '*');
  else awsChanges.clear();
  clearSessionWhere(key => key.startsWith('awspanel_') && (
    !account || key === 'awspanel_overview_snapshot_v1' ||
    ['ec2', 'ls', 'vpc', 'cf', 'cf_certs', 'ce'].some(s => key === 'awspanel_' + s + '_' + account) ||
    key.startsWith('awspanel_ls_buckets_' + account + '_')
  ));
}

export function formatRegionLabel(r: { flag: string; name_en: string; name_zh: string; code: string }, lang: 'zh' | 'en') {
  return lang === 'zh'
    ? `${r.flag} ${r.name_zh} (${r.code})`
    : `${r.flag} ${r.name_en} (${r.code})`;
}

export function formatBytes(bytes?: number | null): string {
  if (bytes === null || bytes === undefined) return '-';
  if (bytes < 1024) return `${bytes.toFixed(0)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(2)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function formatDuration(seconds: number, lang: 'zh' | 'en'): string {
  if (!seconds || seconds <= 0) return '-';
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  if (lang === 'zh') {
    if (days > 0) return `${days}天 ${hours}小时`;
    if (hours > 0) return `${hours}小时 ${mins}分`;
    return `${mins}分钟`;
  }
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m`;
}

export const awsRegions = createAwsRegions(createAwsApi);
export const ec2Inventory = createEc2Inventory((...args) => api.checkInstances(...args));
