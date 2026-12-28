import { request } from './api';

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
export type AzureInput = Omit<AzureAccount, 'subscriptions' | 'id' | 'default_subscription'> & {
  id?: string;
  secret?: string;
  default_subscription?: string;
};
export type Scope = { account_id: string; subscription: string };
export type AzureVM = {
  id: string;
  vm_id?: string;
  name: string;
  group: string;
  region: string;
  size: string;
  state: string;
  os: string;
  provisioning: string;
  public_ips: string[];
  private_ips: string[];
};
export type Catalog = {
  groups: string[];
  regions: { label: string; value: string }[];
};
export type Size = {
  name: string;
  cpu?: string;
  memory?: string;
  spot: boolean;
  arch: string;
  zones?: string[];
  premium: boolean;
};
export type Launch = {
  group: string;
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
  ssh_source?: string;
  spot: boolean;
};
export type Progress = { deployment: string; state: string; error?: string };
export type Power = 'start' | 'powerOff' | 'restart' | 'deallocate';
export type Address = { id: string; address: string; identity: string };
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
  state: string;
  error?: string;
  resources?: { id: string; state: 'Deleted' | 'Retained' | 'Check'; error?: string }[];
};
const target = (scope: Scope, vm: AzureVM) => ({
  ...scope,
  group: vm.group,
  name: vm.name,
  vm_id: vm.vm_id,
});
const post = <T>(path: string, data: object) =>
  request<T>('/api/azure/' + path, { method: 'POST', body: JSON.stringify(data) });
export const azure = {
  accounts: () => request<AzureAccount[]>('/api/azure/accounts'),
  test: (data: AzureInput) => post<Subscription[]>('accounts/test', data),
  save: (data: AzureInput) => post<AzureAccount>('accounts', data),
  remove: (id: string) => request('/api/azure/accounts/' + encodeURIComponent(id), { method: 'DELETE' }),
  list: (scope: Scope) =>
    post<{
      vms: AzureVM[];
      partial: boolean;
      free_tier_end: string | null;
      subscription_unavailable: boolean;
    }>('vms', scope),
  power: (scope: Scope, vm: AzureVM, action: Power) =>
    post<{ operation: string }>('vms/power', { ...target(scope, vm), action }),
  operation: (scope: Scope, operation: string) =>
    post<Operation>('vms/operation', { ...scope, operation }),
  credentials: (scope: Scope, vm: AzureVM, action: 'read' | 'save' | 'remove', value?: Login) =>
    post<{ login?: Login }>('vms/credentials', { ...target(scope, vm), action, ...value }),
  ips: (scope: Scope, vm: AzureVM) => post<IpOptions>('vms/ip-options', target(scope, vm)),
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
  deleteVM: (scope: Scope, vm: AzureVM, confirm: string, resources: Related[], selected: string[]) =>
    post<{ operation: string }>('vms/delete', { ...target(scope, vm), confirm, resources, selected }),
  catalog: (scope: Scope) => post<Catalog>('catalog', scope),
  sizes: (scope: Scope, region: string) => post<Size[]>('sizes', { ...scope, region }),
  price: (scope: Scope, region: string, size: string, spot: boolean) =>
    post<{ hourly: number | null }>('price', { ...scope, region, size, spot }),
  create: (scope: Scope, data: Launch, request_id: string) =>
    post<Progress>('vms/create', { ...scope, ...data, request_id }),
  status: (scope: Scope, group: string, deployment: string) =>
    post<Progress>('deployments/status', { ...scope, group, deployment }),
};
