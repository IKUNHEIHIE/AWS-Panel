import { request } from './api';
import type { InstanceTraffic } from './types';
import { createInventoryCache } from './pages/azure/inventoryCache';
import { createQuotaCache } from './pages/azure/quotaCache';
import type { FreeUsage, IdleReport, IdleDisk, IdleVM } from './pages/azure/optimization';
import type { CostReport } from './pages/azure/costSummary';

export interface Subscription {
  id: string;
  name: string;
}
export interface AzureAccount {
  id: string;
  name: string;
  tenant: string;
  app_id: string;
  default_region: string;
  default_subscription: string;
  subscriptions: Subscription[];
  proxy_id?: string;
}
export type AzureInput = Omit<AzureAccount, 'subscriptions' | 'id' | 'default_subscription' | 'default_region'> & {
  id?: string;
  secret?: string;
  default_subscription?: string;
};
export type Scope = { account_id: string; subscription: string; operation_id?: string };
export type SubscriptionKind =
  | 'student'
  | 'student_starter'
  | 'free_trial'
  | 'paid'
  | 'prepaid'
  | 'benefit'
  | 'unknown';
export type AzureVM = InstanceTraffic & {
  id: string;
  vm_id?: string;
  name: string;
  group: string;
  region: string;
  size: string;
  state: string;
  os: string;
  provisioning: string;
  spot?: boolean;
  os_disk_gb?: number | null;
  os_disk_type?: string | null;
  ip_meters?: string[] | null;
  public_ips: string[];
  private_ips: string[];
};
export type Catalog = {
  groups: string[];
  regions: { label: string; value: string }[];
};
export type SubscriptionInfo = {
  info: { name: string | null; state: string | null; quota_id: string | null; spending_limit: string | null } | null;
  info_error: string | null;
  regions: { value: string; label: string }[] | null;
  regions_error: string | null;
};
export type Quota = {
  region: string;
  usage: { name: string; label: string; current: number | null; limit: number | null; remaining: number | null }[];
};
export type Size = {
  name: string;
  family?: string | null;
  cpu?: string;
  memory?: string;
  spot: boolean;
  arch: string;
  zones?: string[];
  premium: boolean;
};
export type Launch = {
  group: string;
  create_group: boolean;
  name: string;
  region: string;
  size: string;
  username: string;
  image: string;
  ssh_key?: string;
  password?: string;
  disk: string;
  disk_gb?: number;
  init_script?: string;
  zone?: string;
  public_ipv4: boolean;
  public_ipv6: boolean;
  open_ssh: boolean;
  spot: boolean;
};
export type Progress = { deployment: string; state: string; error?: string; login_saved?: boolean };
export type Power = 'start' | 'powerOff' | 'restart' | 'deallocate';
export type Address = { id: string; address: string; identity: string };
export type IPv4Plan = {
  nic: string;
  nic_etag: string;
  private_ipv4: string;
  subnet: string;
  zones: string[] | null;
};
export type IPv6Plan = {
  nic: string;
  nic_etag: string;
  subnet: string;
  vnet_etag: string | null;
  subnet_etag: string | null;
  network_prefix: string | null;
  subnet_prefix: string | null;
  add_config: boolean;
  zones: string[] | null;
};
export type IpOptions = { nic: string; etag: string; old: Address; available: Address[] };
export type Login = { username: string; kind: 'password' | 'key'; secret: string };
export type Related = {
  id: string;
  kind: 'os' | 'data' | 'nic' | 'ip';
  identity: string;
  automatic: boolean;
  selectable: boolean;
  parent?: string;
};
export type Operation = {
  ipv4?: string;
  ipv6?: string;
  state: string;
  error?: string;
  can_retry_cleanup?: boolean;
  resources?: { id: string; state: 'Deleted' | 'Retained' | 'Check'; error?: string }[];
};
export type PublicIP = {
  meter?: string | null;
  id: string;
  name: string;
  group: string;
  region: string;
  address: string | null;
  version: string;
  sku: string;
  zones?: string[];
  allocation: string;
  state: string;
  binding?: string;
  identity: string;
  etag: string;
  idle: boolean;
  manageable: boolean;
};
export type SecurityRule = {
  name: string;
  priority: number;
  access: 'Allow' | 'Deny';
  protocol: string;
  ports: string;
  source: string;
  source_ports: string;
  destination: string;
  description?: string;
  default: boolean;
};
export type SecurityGroup = {
  id: string;
  name: string;
  etag: string;
  shared: boolean;
  via: string[];
  bindings: string[];
  rules: SecurityRule[];
  open_all:
    | { state: 'open' | 'blocked' }
    | { state: 'ready'; rule: Omit<SecurityRule, 'source_ports' | 'destination' | 'default'> };
};
export type Profile = {
  state: string;
  size: string;
  spot: boolean;
  user?: string;
  ssh_only: boolean;
  can_reset: boolean;
  can_reimage: boolean;
  image?: string;
  sku?: string;
  os_disk?: string;
  os_action: string;
  data_disks: { name: string; lun: number; id: string }[];
};
export type Maintenance = {
  profile: Profile;
  sizes: { name: string; cpu: number; memory_mb: number; max_disks: number }[];
};
export type MaintenanceAction = 'resize' | 'reset-password' | 'reimage';
export type ResourceCheck = {
  partial: boolean;
  resources: { id: string; state: 'Present' | 'Absent' | 'Unknown' }[];
};
const target = (scope: Scope, vm: AzureVM) => ({
  ...scope,
  group: vm.group,
  name: vm.name,
  vm_id: vm.vm_id,
});
const post = <T>(path: string, data: object) =>
  request<T>('/api/azure/' + path, {
    method: 'POST',
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(120000),
  });
const job = (path: string, data: object) => post<{ operation: string }>(path, data);
export const azure = {
  accounts: () => request<AzureAccount[]>('/api/azure/accounts'),
  test: (data: AzureInput) => post<Subscription[]>('accounts/test', data),
  save: (data: AzureInput) => post<AzureAccount>('accounts', data),
  remove: (id: string) =>
    request('/api/azure/accounts/' + encodeURIComponent(id), { method: 'DELETE' }),
  list: (scope: Scope, includeIdle = false) =>
    post<{
      vms: AzureVM[];
      idle?: IdleReport;
      public_ips?: PublicIP[] | null;
      partial: boolean;
      free_tier_end: string | null;
      subscription_unavailable: boolean;
    }>('vms', includeIdle ? { ...scope, include_idle: true } : scope),
  power: (scope: Scope, vm: AzureVM, action: Power) =>
    post<{ operation: string }>('vms/power', { ...target(scope, vm), action }),
  operation: (scope: Scope, operation: string) =>
    post<Operation>('vms/operation', { ...scope, operation }),
  retryCleanup: (scope: Scope, operation: string) =>
    job('vms/retry-cleanup', { ...scope, operation }),
  resources: (scope: Scope, group: string, deployment: string) =>
    post<ResourceCheck>('deployments/resources', { ...scope, group, deployment }),
  firewall: (scope: Scope, vm: AzureVM) =>
    post<{ groups: SecurityGroup[] }>('vms/firewall', target(scope, vm)),
  changeRule: (
    scope: Scope,
    vm: AzureVM,
    group: SecurityGroup,
    action: string,
    rule: Partial<SecurityRule>,
    confirm: string
  ) =>
    job('vms/firewall/change', {
      ...target(scope, vm),
      group_id: group.id,
      etag: group.etag,
      action,
      rule_name: rule.name,
      rule: action === 'delete' ? undefined : rule,
      confirm,
    }),
  maintenance: (scope: Scope, vm: AzureVM, resize: boolean) =>
    post<Maintenance>('vms/maintenance', { ...target(scope, vm), resize }),
  maintain: (
    scope: Scope,
    vm: AzureVM,
    action: MaintenanceAction,
    profile: Profile,
    data: { confirm: string; password?: string; size?: string; acknowledge?: boolean }
  ) => job('vms/' + action, { ...target(scope, vm), profile, ...data }),
  publicIps: (scope: Scope) => post<PublicIP[]>('public-ips', scope),
  createIp: (
    scope: Scope,
    config: { group: string; region: string; name: string; zone?: string; version: 'IPv4' | 'IPv6' }
  ) => job('public-ips/change', { ...scope, ...config, action: 'create' }),
  releaseIp: (scope: Scope, address: PublicIP) =>
    job('public-ips/change', {
      ...scope,
      action: 'release',
      name: address.name,
      group: address.group,
      region: address.region,
      address,
      confirm: address.address,
    }),
  associateIp: (scope: Scope, vm: AzureVM, address: PublicIP, attach: boolean) =>
    job('public-ips/associate', { ...target(scope, vm), address, attach, confirm: vm.name }),
  credentials: (scope: Scope, vm: AzureVM, action: 'read' | 'save' | 'remove', value?: Login) =>
    post<{ login?: Login; pending?: boolean }>('vms/credentials', {
      ...target(scope, vm),
      action,
      ...value,
    }),
  ips: (scope: Scope, vm: AzureVM) => post<IpOptions>('vms/ip-options', target(scope, vm)),
  previewIPv4: (scope: Scope, vm: AzureVM) => post<IPv4Plan>('vms/ipv4-preview', target(scope, vm)),
  allocateIPv4: (scope: Scope, vm: AzureVM, plan: IPv4Plan) =>
    job('vms/allocate-ipv4', { ...target(scope, vm), plan }),
  previewIPv6: (scope: Scope, vm: AzureVM) => post<IPv6Plan>('vms/ipv6-preview', target(scope, vm)),
  allocateIPv6: (scope: Scope, vm: AzureVM, plan: IPv6Plan) =>
    job('vms/allocate-ipv6', { ...target(scope, vm), plan }),
  changeIp: (scope: Scope, vm: AzureVM, options: IpOptions, address: Address) =>
    post<{ operation: string }>('vms/change-ip', {
      ...target(scope, vm),
      nic: options.nic,
      etag: options.etag,
      old: options.old,
      new: address,
    }),
  preview: (scope: Scope, vm: AzureVM) =>
    post<{ resources: Related[] }>('vms/delete-preview', target(scope, vm)),
  deleteVM: (
    scope: Scope,
    vm: AzureVM,
    confirm: string,
    resources: Related[],
    selected: string[]
  ) =>
    post<{ operation: string }>('vms/delete', {
      ...target(scope, vm),
      confirm,
      resources,
      selected,
    }),
  catalog: (scope: Scope) => post<Catalog>('catalog', scope),
  subscriptionInfo: (scope: Scope) => post<SubscriptionInfo>('subscription-info', scope),
  subscriptionType: (scope: Scope) => post<{ kind: SubscriptionKind }>('subscription-type', scope),
  idle: (scope: Scope) => post<IdleReport>('idle', scope),
  cleanIdle: (scope: Scope, kind: 'vm' | 'disk', item: IdleVM | IdleDisk, confirm: string) =>
    job('idle/clean', { ...scope, kind, item, confirm }),
  freeUsage: (scope: Scope) => post<FreeUsage>('free-usage', scope),
  costs: (scope: Scope, month: string, resources: boolean) =>
    post<CostReport>('costs', { ...scope, month, resources }),
  quota: (scope: Scope, region: string) => post<Quota>('quota', { ...scope, region }),
  sizes: (scope: Scope, region: string) => post<Size[]>('sizes', { ...scope, region }),
  price: (scope: Scope, region: string, size: string, spot: boolean) =>
    post<{ hourly: number | null }>('price', { ...scope, region, size, spot }),
  retail: (scope: Scope, region: string, kind: 'compute' | 'disk' | 'ip') =>
    post<Record<string, number>>('retail', { ...scope, region, kind }),
  create: (scope: Scope, data: Launch, request_id: string) =>
    post<Progress>('vms/create', { ...scope, ...data, request_id }),
  status: (scope: Scope, group: string, deployment: string) =>
    post<Progress>('deployments/status', { ...scope, group, deployment }),
};

export const quotaCache = createQuotaCache(azure);
const baseInventory = createInventoryCache(azure);
export const inventory = {
  ...baseInventory,
  clear(accountId?: string) {
    baseInventory.clear(accountId);
    quotaCache.clear(accountId);
  },
};
