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
const post = <T>(path: string, data: object) =>
  request<T>('/api/azure/' + path, { method: 'POST', body: JSON.stringify(data) });
export const azure = {
  accounts: () => request<AzureAccount[]>('/api/azure/accounts'),
  test: (data: AzureInput) => post<Subscription[]>('accounts/test', data),
  save: (data: AzureInput) => post<AzureAccount>('accounts', data),
  remove: (id: string) =>
    request('/api/azure/accounts/' + encodeURIComponent(id), { method: 'DELETE' }),
  list: (scope: Scope) => post<{ vms: AzureVM[]; partial: boolean }>('vms', scope),
  start: (scope: Scope, vm: AzureVM) => post('vms/start', { ...scope, group: vm.group, name: vm.name }),
  catalog: (scope: Scope) => post<Catalog>('catalog', scope),
  sizes: (scope: Scope, region: string) => post<Size[]>('sizes', { ...scope, region }),
  price: (scope: Scope, region: string, size: string, spot: boolean) =>
    post<{ hourly: number | null }>('price', { ...scope, region, size, spot }),
  create: (scope: Scope, data: Launch) => post<Progress>('vms/create', { ...scope, ...data }),
  status: (scope: Scope, group: string, deployment: string) =>
    post<Progress>('deployments/status', { ...scope, group, deployment }),
};
