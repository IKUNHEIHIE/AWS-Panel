use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AwsCredentials {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub default_region: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AccountProfile {
    pub account_type: String, // "free_plan" | "paid_plan" | "standard" | "scp_restricted"
    #[serde(default)]
    pub plan_status: Option<String>,
    #[serde(default)]
    pub plan_expiration: Option<String>,
    #[serde(default)]
    pub plan_remaining_credits: Option<f64>,
    #[serde(default)]
    pub scp_arn: Option<String>,
    #[serde(default)]
    pub restricted_to_free_tier: bool,
    #[serde(default = "default_true_bool")]
    pub spot_allowed: bool,
    #[serde(default)]
    pub allowed_ec2_regions: Vec<String>,
    #[serde(default)]
    pub allowed_lightsail_regions: Vec<String>,
    #[serde(default)]
    pub allowed_ec2_instance_types: Vec<InstanceTypeInfo>,
    #[serde(default)]
    pub full_region_scan: bool,
    #[serde(default)]
    pub probed_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredAccount {
    pub id: String,
    pub name: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub default_region: String,
    pub created_at: String,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub arn: Option<String>,
    #[serde(default)]
    pub profile: Option<AccountProfile>,
    #[serde(default)]
    pub proxy_id: Option<String>,
}

/// Public view of an account (never exposes secret_access_key!)
#[derive(Debug, Clone, Serialize)]
pub struct AccountSummary {
    pub id: String,
    pub name: String,
    pub access_key_preview: String,
    pub default_region: String,
    pub source: String, // "env" | "saved" | "temp"
    pub active: bool,
    pub created_at: String,
    pub note: String,
    pub account_id: Option<String>,
    pub arn: Option<String>,
    pub profile: Option<AccountProfile>,
    pub proxy_id: Option<String>,
    pub proxy_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct EnvAccountMeta {
    pub name: Option<String>,
    pub default_region: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub account_id: Option<String>,
    #[serde(default)]
    pub arn: Option<String>,
    #[serde(default)]
    pub profile: Option<AccountProfile>,
    #[serde(default)]
    pub proxy_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct TotpConfig {
    pub enabled: bool,
    pub secret_base32: String,
    #[serde(default)]
    pub enabled_at: Option<String>,
    #[serde(default)]
    pub recovery_code_hashes: Vec<String>,
}

impl StoredAccount {
    pub fn mask_ak(ak: &str) -> String {
        if ak.len() <= 8 {
            "****".to_string()
        } else {
            format!("{}****{}", &ak[..4], &ak[ak.len() - 4..])
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum NetworkMode {
    Direct,
    Proxy,
}

impl Default for NetworkMode {
    fn default() -> Self {
        Self::Direct
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct ProxyConfig {
    #[serde(default)]
    pub mode: NetworkMode,
    #[serde(default)]
    pub input_mode: String, // "link" | "manual"
    #[serde(default)]
    pub link: String,
    #[serde(default)]
    pub proxy_type: String, // "http" | "https" | "socks5"
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: String,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub remember: bool,
}

impl ProxyConfig {
    pub fn direct() -> Self {
        Self {
            mode: NetworkMode::Direct,
            input_mode: "manual".into(),
            proxy_type: "socks5".into(),
            ..Default::default()
        }
    }

    pub fn effective_proxy_url(&self) -> Option<String> {
        if self.mode != NetworkMode::Proxy {
            return None;
        }
        if self.input_mode == "link" || !self.link.trim().is_empty() && self.host.trim().is_empty() {
            let trimmed = self.link.trim();
            if trimmed.is_empty() {
                return None;
            }
            if trimmed.contains("://") {
                return Some(trimmed.to_string());
            }
            return Some(format!("http://{trimmed}"));
        }
        let host = self.host.trim();
        let port = self.port.trim();
        if host.is_empty() || port.is_empty() {
            return None;
        }
        let scheme = match self.proxy_type.trim().to_lowercase().as_str() {
            "https" => "https",
            "socks5" | "socks5h" => "socks5h",
            _ => "http",
        };
        if !self.username.trim().is_empty() {
            const USERINFO_SET: &percent_encoding::AsciiSet = &percent_encoding::NON_ALPHANUMERIC
                .remove(b'_')
                .remove(b'-')
                .remove(b'.')
                .remove(b'~');
            let u = percent_encoding::utf8_percent_encode(self.username.trim(), USERINFO_SET);
            let p = percent_encoding::utf8_percent_encode(&self.password, USERINFO_SET);
            Some(format!("{scheme}://{u}:{p}@{host}:{port}"))
        } else {
            Some(format!("{scheme}://{host}:{port}"))
        }
    }
}

fn default_socks5_type() -> String {
    "socks5".into()
}

/// Encrypted saved proxy entry inside the multi-proxy pool for per-account IP isolation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SavedProxy {
    pub id: String,
    pub name: String,
    #[serde(default = "default_socks5_type")]
    pub proxy_type: String, // "socks5" | "http" | "https"
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub note: String,
    pub created_at: String,
}

impl SavedProxy {
    pub fn to_proxy_config(&self) -> ProxyConfig {
        ProxyConfig {
            mode: NetworkMode::Proxy,
            input_mode: "manual".into(),
            link: String::new(),
            proxy_type: self.proxy_type.clone(),
            host: self.host.clone(),
            port: self.port.to_string(),
            username: self.username.clone(),
            password: self.password.clone(),
            remember: true,
        }
    }
}

/// Public summary of a saved proxy (never exposes raw password).
#[derive(Debug, Clone, Serialize)]
pub struct SavedProxySummary {
    pub id: String,
    pub name: String,
    pub proxy_type: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub has_auth: bool,
    pub note: String,
    pub created_at: String,
    pub bound_accounts: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct LaunchTemplate {
    pub id: String,
    pub name: String,
    pub mode: String, // "general" | "http" | "socks5"
    pub region: String,
    pub instance_type: String,
    pub os_id: String,
    pub auth_type: String, // "password" | "key_pair"
    pub key_name: Option<String>,
    pub proxy_username: Option<String>,
    pub proxy_port: Option<u16>,
    pub disk_gb: u32,
    pub count: u32,
    pub userdata: String,
    pub instance_name: String,
    pub spot: bool,
    pub ipv6: bool,
    pub wavelength: bool,
    #[serde(default)]
    pub data_disk_type: Option<String>,
    #[serde(default)]
    pub data_disk_gb: Option<u32>,
    #[serde(default = "default_true_bool")]
    pub data_disk_delete_on_termination: bool,
    pub created_at: String,
}

fn default_true_bool() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredKeyPair {
    pub id: String,
    #[serde(default)]
    pub owner: String,
    pub region: String,
    pub key_name: String,
    pub key_pair_id: String,
    pub private_key_pem: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ManagedKeyPairSummary {
    pub id: String,
    pub region: String,
    pub key_name: String,
    pub key_pair_id: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredInstancePassword {
    pub service: String,      // "lightsail" | "ec2"
    pub account_id: String,   // internal account key id
    pub region: String,
    pub instance_ref: String, // Lightsail instance_name or EC2 instance_id
    pub username: String,     // "root" | "Administrator"
    pub password: String,
    pub saved_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredBucketKey {
    pub account_id: String,
    pub region: String,
    pub bucket_name: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditLogEntry {
    pub id: String,
    pub timestamp: String,
    pub action: String,
    pub region: String,
    pub target: String,
    pub detail: String,
    pub ok: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AzureSubscription {
    pub id: String,
    pub name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AzureAccount {
    pub id: String,
    pub name: String,
    pub tenant: String,
    pub app_id: String,
    pub subscriptions: Vec<AzureSubscription>,
    pub default_subscription: String,
    pub default_region: String,
    pub proxy_id: Option<String>,
}

// Only the public account projection crosses the HTTP boundary.
#[derive(Clone, Serialize, Deserialize)]
pub struct StoredAzureAccount {
    pub account: AzureAccount,
    pub secret: String,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct AzureLogin {
    pub account_id: String,
    pub subscription: String,
    pub vm_id: String,
    pub username: String,
    pub kind: String,
    pub secret: String,
}

// Only the deployment metadata is used by the background watcher.
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AzureLaunch {
    pub account_id: String,
    pub subscription: String,
    pub group: String,
    pub vm_path: String,
    pub deployment: String,
    pub stamp: String,
    pub expires_at: i64,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct PendingAzureLogin {
    pub launch: AzureLaunch,
    pub username: String,
    pub secret: String,
}

// The whole store is encrypted. Remove the pending secret on finalization.
#[derive(Clone, Serialize, Deserialize)]
pub struct Ec2Launch {
    pub account_id: String,
    pub region: String,
    pub request_id: String,
    pub token: String,
    pub created_at: i64,
    pub count: u32,
    pub username: String,
    pub password: String,
    // None = unconfirmed, empty = rejected or manually closed.
    pub instance_ids: Option<Vec<String>>,
}

#[derive(Clone, Serialize, Deserialize, Default)]
pub struct PersistedData {
    #[serde(default)]
    pub azure_accounts: Vec<StoredAzureAccount>,
    #[serde(default)]
    pub azure_logins: Vec<AzureLogin>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pending_azure_logins: Vec<PendingAzureLogin>,
    pub accounts: Vec<StoredAccount>,
    pub active_account_id: Option<String>,
    pub proxy: Option<ProxyConfig>,
    #[serde(default)]
    pub proxies: Vec<SavedProxy>,
    pub templates: Vec<LaunchTemplate>,
    #[serde(default)]
    pub managed_keys: Vec<StoredKeyPair>,
    #[serde(default)]
    pub instance_passwords: Vec<StoredInstancePassword>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ec2_launches: Vec<Ec2Launch>,
    #[serde(default)]
    pub bucket_keys: Vec<StoredBucketKey>,
    #[serde(default)]
    pub audit_logs: Vec<AuditLogEntry>,
    #[serde(default)]
    pub(crate) login_limits: crate::auth::LoginLimits,
    #[serde(default)]
    pub admin_password_hash_hex: Option<String>,
    #[serde(default = "default_session_version")]
    pub session_version: u64,
    #[serde(default, skip_serializing_if = "std::collections::HashMap::is_empty")]
    pub revoked_sessions: std::collections::HashMap<String, i64>,
    #[serde(default)]
    pub favorite_regions: Vec<String>,
    #[serde(default)]
    pub favorite_ec2_types: Vec<String>,
    #[serde(default)]
    pub favorite_lightsail_bundles: Vec<String>,
    #[serde(default)]
    pub favorite_lightsail_blueprints: Vec<String>,
    #[serde(default)]
    pub env_account_meta: Option<EnvAccountMeta>,
    #[serde(default)]
    pub totp: Option<TotpConfig>,
}

fn default_session_version() -> u64 {
    1
}

#[derive(Debug, Clone, Serialize)]
pub struct RegionInfo {
    pub code: &'static str,
    pub flag: &'static str,
    pub name_en: &'static str,
    pub name_zh: &'static str,
    pub popular: bool,
    pub lightsail: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct OsInfo {
    pub id: &'static str,
    pub name: &'static str,
    pub family: &'static str, // "linux" | "windows"
    pub default_user: &'static str,
    pub min_disk_gb: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InstanceTypeInfo {
    pub instance_type: String,
    pub vcpu: u32,
    pub memory_gib: f64,
    pub network: String,
    pub arch: String, // "x86_64" | "arm64"
}
