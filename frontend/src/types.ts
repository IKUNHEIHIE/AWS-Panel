export interface RegionInfo {
  code: string;
  flag: string;
  name_en: string;
  name_zh: string;
  popular: boolean;
  lightsail: boolean;
}

export interface OsInfo {
  id: string;
  name: string;
  family: 'linux' | 'windows';
  default_user: string;
  min_disk_gb: number;
}

export interface InstanceTypeInfo {
  instance_type: string;
  vcpu: number;
  memory_gib: number;
  network: string;
  arch: string;
}

export interface CatalogResponse {
  default_region: string;
  regions: RegionInfo[];
  os_list: OsInfo[];
  instance_types: InstanceTypeInfo[];
}

export interface AccountProfile {
  account_type: 'free_plan' | 'paid_plan' | 'standard' | 'scp_restricted' | string;
  plan_status?: string | null;
  plan_expiration?: string | null;
  plan_remaining_credits?: number | null;
  scp_arn?: string | null;
  restricted_to_free_tier: boolean;
  spot_allowed: boolean;
  allowed_ec2_regions: string[];
  allowed_lightsail_regions: string[];
  allowed_ec2_instance_types: InstanceTypeInfo[];
  full_region_scan: boolean;
  probed_at: string;
}

export interface AccountSummary {
  id: string;
  name: string;
  access_key_preview: string;
  default_region: string;
  source: 'env' | 'saved' | 'temp';
  active: boolean;
  created_at: string;
  note: string;
  account_id?: string | null;
  arn?: string | null;
  profile?: AccountProfile | null;
  proxy_id?: string | null;
  proxy_name?: string | null;
}

export interface AccountActiveServices {
  region: string;
  ec2_running: number;
  ec2_stopped: number;
  lightsail_running: number;
  lightsail_stopped: number;
  lightsail_buckets: number;
  cloudfront_enabled: number;
  cloudfront_total: number;
  checked_at: string;
  error?: string | null;
}

export interface AccountActiveServicesResponse {
  checked_at: string;
  accounts: Record<string, AccountActiveServices>;
}

export interface SavedProxySummary {
  id: string;
  name: string;
  proxy_type: 'socks5' | 'http' | 'https' | string;
  host: string;
  port: number;
  username: string;
  has_auth: boolean;
  note: string;
  created_at: string;
  bound_accounts: string[];
}

export interface ProxyConfig {
  mode: 'direct' | 'proxy';
  input_mode: 'link' | 'manual';
  link: string;
  proxy_type: 'http' | 'https' | 'socks5';
  host: string;
  port: string;
  username: string;
  password: string;
  remember: boolean;
}

export interface CheckIpResult {
  ip: string;
  country: string;
  region: string;
  city: string;
  org: string;
  mode: string;
  via_proxy: boolean;
  latency_ms?: number | null;
  aws_reachable?: boolean;
  aws_endpoint?: string;
}

export interface LaunchTemplate {
  id: string;
  name: string;
  mode: 'general' | 'http' | 'socks5';
  region: string;
  instance_type: string;
  os_id: string;
  auth_type: 'password' | 'key_pair';
  key_name?: string | null;
  proxy_username?: string | null;
  proxy_port?: number | null;
  disk_gb: number;
  count: number;
  userdata: string;
  instance_name: string;
  spot: boolean;
  ipv6: boolean;
  wavelength: boolean;
  data_disk_type?: string | null;
  data_disk_gb?: number | null;
  data_disk_delete_on_termination?: boolean;
  created_at: string;
}

export interface QuotaItem {
  code: string;
  name: string;
  value: number | null;
  unit: string;
  error?: string | null;
}

export type RegionOptStatus =
  | 'ENABLED_BY_DEFAULT'
  | 'ENABLED'
  | 'ENABLING'
  | 'DISABLING'
  | 'DISABLED'
  | string;

export interface RegionStatusItem {
  code: string;
  flag: string;
  name_zh: string;
  name_en: string;
  opt_status: RegionOptStatus;
  enabled: boolean;
  can_enable: boolean;
  can_disable: boolean;
}

export interface RegionStatusesResponse {
  source: 'account' | 'ec2_fallback' | string;
  summary: {
    total: number;
    enabled: number;
    enabled_by_default: number;
    opted_in: number;
    disabled: number;
    transitioning: number;
  };
  regions: RegionStatusItem[];
}

export interface InstanceTraffic {
  traffic_in_bytes?: number | null;
  traffic_out_bytes?: number | null;
  traffic_total_bytes?: number | null;
  traffic_billable_only?: boolean;
}

export interface Ec2Instance extends InstanceTraffic {
  instance_id: string;
  name: string;
  state: string;
  instance_type: string;
  public_ip: string;
  private_ip: string;
  ipv6: string;
  launch_time: string;
  duration_seconds: number;
  availability_zone: string;
  vpc_id: string;
  subnet_id: string;
  key_name: string;
  platform: string;
  lifecycle: string;
  network_interface_id: string;
  eip_allocation_id?: string | null;
  eip_association_id?: string | null;
  volumes?: Array<{
    volume_id: string;
    device_name: string;
    size_gb: number;
    volume_type: string;
  }>;
  total_disk_gb?: number;
}

export interface VpcItem {
  vpc_id: string;
  name: string;
  state: string;
  cidr_block: string;
  is_default: boolean;
  ipv6_cidrs: string[];
  subnets: Array<{
    subnet_id: string;
    cidr_block: string;
    availability_zone: string;
    available_ips: string;
    map_public_ip: boolean;
    ipv6_cidrs: string[];
  }>;
  internet_gateways: Array<{
    internet_gateway_id: string;
    vpc_id: string;
  }>;
  security_groups: Array<{
    group_id: string;
    group_name: string;
    description: string;
  }>;
}

export interface LightsailBucketBundle {
  bundle_id: string;
  name: string;
  price: number;
  storage_gb: number;
  transfer_gb: number;
  is_active: boolean;
}

export interface LightsailBucketItem {
  name: string;
  region: string;
  endpoint: string;
  url: string;
  bundle_id: string;
  bundle_name: string;
  price?: number | null;
  storage_gb?: number | null;
  transfer_gb?: number | null;
  public_read: boolean;
  object_versioning: boolean;
  created_at: string;
  size_bytes?: number | null;
  object_count?: number | null;
  saved_keys_count: number;
}

export interface LightsailBucketAccessKey {
  saved?: boolean;
  access_key_id: string;
  secret_access_key?: string | null;
  status: string;
  created_at?: string;
  last_used_at?: string | null;
  env_snippet?: string | null;
}

export interface CloudFrontDist {
  id: string;
  arn: string;
  domain_name: string;
  status: string;
  enabled: boolean;
  comment: string;
  price_class: string;
  last_modified: string;
  origins: string[];
  aliases: string[];
  acm_certificate_arn?: string | null;
}

export interface CloudFrontDistConfig {
  id: string;
  enabled: boolean;
  comment: string;
  price_class: string;
  aliases: string[];
  acm_certificate_arn?: string | null;
  origin_domain: string;
  has_custom_origin: boolean;
  origin_http_port: number;
  origin_https_port: number;
  origin_protocol_policy: string;
  viewer_protocol_policy: string;
  has_forwarded_values: boolean;
  forward_host_header: boolean;
}

export interface AcmValidationOption {
  domain_name: string;
  validation_status: string;
  validation_method: string;
  record_name?: string | null;
  record_type?: string | null;
  record_value?: string | null;
}

export interface AcmCertificate {
  arn: string;
  domain_name: string;
  subject_alternative_names: string[];
  status: string;
  cert_type: string;
  created_at?: string | null;
  not_after?: string | null;
  in_use: boolean;
  in_use_by: string[];
  validations: AcmValidationOption[];
}

export interface CostRow {
  start: string;
  end: string;
  amount: string;
  amount_num: number;
  unit: string;
}

export interface CostServiceRow {
  service: string;
  amount: string;
  amount_num: number;
  unit: string;
  pct: number;
}

export interface ManagedKeyPairSummary {
  id: string;
  region: string;
  key_name: string;
  key_pair_id: string;
  created_at: string;
}

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  action: string;
  region: string;
  target: string;
  detail: string;
  ok: boolean;
}

export interface ScannedInstanceItem {
  region: string;
  instance_id: string;
  name: string;
  state: string;
  instance_type: string;
  public_ip: string;
  ipv6: string;
  lifecycle: string;
  duration_seconds: number;
}

export interface OrphanedEipItem {
  region: string;
  allocation_id: string;
  public_ip: string;
}

export interface ElasticIpItem {
  allocation_id: string;
  public_ip: string;
  association_id: string;
  instance_id: string;
  instance_name: string;
  network_interface_id: string;
  private_ip: string;
  domain: string;
  name: string;
  network_border_group: string;
  is_attached: boolean;
}

export interface BindableEc2Instance {
  instance_id: string;
  name: string;
  state: string;
  public_ip: string;
  private_ip: string;
  vpc_id: string;
}

export interface ProbeResult {
  ok: boolean;
  mode: string;
  latency_ms: number;
  exit_ip?: string;
  message: string;
}

export interface CreditItem {
  credit_id: string;
  description: string;
  status: string;
  credit_type: string;
  initial_amount: number;
  remaining_amount: number;
  available_amount: number;
  estimated_amount: number;
  used_amount: number;
  currency: string;
  start_date: string;
  end_date: string;
  days_remaining: number | null;
  applicable_product_count: number;
}

export interface FreeTierActivity {
  activityId: string;
  title: string;
  status: string;
  programType: string;
  reward?: {
    credit?: {
      amount: number;
      unit: string;
    };
  };
}

export interface CreditsResponse {
  account_id: string;
  summary: {
    total_initial: number;
    total_remaining: number;
    total_estimated_remaining: number;
    total_used: number;
    currency: string;
    active_count: number;
    earliest_expiration: string | null;
    earliest_days_remaining: number | null;
  };
  credits: CreditItem[];
  plan_state?: {
    accountPlanType?: string;
    accountPlanStatus?: string;
    accountPlanExpirationDate?: string;
    accountPlanRemainingCredits?: { amount: number; unit: string };
  } | null;
  activities: FreeTierActivity[];
  credits_error?: string | null;
}

export interface OverviewAccountItem {
  inventory_complete?: boolean;
  idle_complete?: boolean;
  account_id: string;
  account_name: string;
  aws_account_id?: string | null;
  note?: string;
  region: string;
  account_type?: string;
  plan_type?: string | null;
  remaining_credits_usd?: number | null;
  credits_expiration?: string | null;
  mtd_cost_usd?: number | null;
  ec2_running?: number;
  ec2_stopped?: number;
  lightsail_running?: number;
  lightsail_stopped?: number;
  idle_eips?: number;
  idle_static_ips?: number;
  orphaned_volumes?: number;
  orphaned_volumes_gb?: number;
  error?: string;
}

export interface OverviewInstanceItem {
  service: 'ec2' | 'lightsail';
  account_id: string;
  account_name: string;
  region: string;
  id: string;
  name: string;
  state: string;
  spec: string;
  public_ip: string;
}

export interface OverviewIdleResourceItem {
  kind: 'ec2_eip' | 'lightsail_static_ip' | 'ebs_volume';
  account_id: string;
  account_name: string;
  region: string;
  resource_id: string;
  label: string;
  est_monthly_usd: number;
  detail: string;
}

export interface OverviewSummaryResponse {
  fetched_at: string;
  include_cost: boolean;
  totals: {
    accounts: number;
    ec2_running: number;
    ec2_stopped: number;
    lightsail_running: number;
    lightsail_stopped: number;
    idle_eips: number;
    idle_static_ips: number;
    orphaned_volumes: number;
    orphaned_volumes_gb: number;
    idle_total: number;
    mtd_cost_usd?: number | null;
    total_remaining_credits_usd?: number | null;
  };
  accounts: OverviewAccountItem[];
  instances: OverviewInstanceItem[];
  idle_resources: OverviewIdleResourceItem[];
}

