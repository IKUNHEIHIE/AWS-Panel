use crate::crypto::{decrypt_bytes, encrypt_bytes, load_or_create_key};
use crate::models::{AzureAccount, AzureLogin, StoredAzureAccount};
use crate::models::{
    AccountProfile, AccountSummary, AuditLogEntry, AwsCredentials, EnvAccountMeta, LaunchTemplate,
    ManagedKeyPairSummary, PersistedData, ProxyConfig, SavedProxy, SavedProxySummary,
    StoredAccount, StoredBucketKey, StoredInstancePassword, StoredKeyPair, TotpConfig,
};
use chrono::Utc;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, RwLock};
use uuid::Uuid;

mod azure_launch;

pub const ENV_ACCOUNT_ID: &str = "env-default";
pub const TEMP_ACCOUNT_ID: &str = "temp-session";

#[derive(Clone)]
pub struct AppStore {
    inner: Arc<RwLock<StoreInner>>,
    master_key: [u8; 32],
    store_path: PathBuf,
}

struct StoreInner {
    persisted: PersistedData,
    env_account: Option<StoredAccount>,
    temp_account: Option<StoredAccount>,
}

impl AppStore {
    pub fn init(data_dir: PathBuf) -> Result<Self, String> {
        fs::create_dir_all(&data_dir).map_err(|e| format!("create data dir: {e}"))?;
        let key_path = data_dir.join("master.key");
        let store_path = data_dir.join("store.enc.json");
        let master_key = load_or_create_key(&key_path)?;

        let mut persisted = if store_path.exists() {
            let enc = fs::read_to_string(&store_path)
                .map_err(|e| format!("read store.enc.json: {e}"))?;
            if enc.trim().is_empty() {
                PersistedData::default()
            } else {
                let raw = decrypt_bytes(&master_key, &enc)?;
                serde_json::from_slice::<PersistedData>(&raw)
                    .map_err(|e| format!("parse decrypted store: {e}"))?
            }
        } else {
            PersistedData::default()
        };

        let mut env_account = Self::load_env_account();
        if let (Some(acc), Some(meta)) = (&mut env_account, &persisted.env_account_meta) {
            if let Some(n) = meta.name.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                acc.name = n.to_string();
            }
            if let Some(r) = meta
                .default_region
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                acc.default_region = r.to_string();
            }
            acc.note = meta.note.clone();
            if meta.account_id.is_some() {
                acc.account_id = meta.account_id.clone();
            }
            if meta.arn.is_some() {
                acc.arn = meta.arn.clone();
            }
            acc.profile = meta.profile.clone();
            acc.proxy_id = meta.proxy_id.clone();
        }

        if persisted.active_account_id.is_none() {
            if env_account.is_some() {
                persisted.active_account_id = Some(ENV_ACCOUNT_ID.to_string());
            } else if let Some(first) = persisted.accounts.first() {
                persisted.active_account_id = Some(first.id.clone());
            }
        }

        Ok(Self {
            inner: Arc::new(RwLock::new(StoreInner {
                persisted,
                env_account,
                temp_account: None,
            })),
            master_key,
            store_path,
        })
    }

    fn load_env_account() -> Option<StoredAccount> {
        let ak = std::env::var("AWS_ACCESS_KEY_ID").ok()?.trim().to_string();
        let sk = std::env::var("AWS_SECRET_ACCESS_KEY")
            .ok()?
            .trim()
            .to_string();
        if ak.is_empty() || sk.is_empty() {
            return None;
        }
        let token = std::env::var("AWS_SESSION_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let region = std::env::var("AWS_REGION")
            .or_else(|_| std::env::var("AWS_DEFAULT_REGION"))
            .unwrap_or_else(|_| "ap-southeast-1".to_string());
        Some(StoredAccount {
            id: ENV_ACCOUNT_ID.to_string(),
            name: "ENV 默认账户 (.env)".to_string(),
            access_key_id: ak,
            secret_access_key: sk,
            session_token: token,
            default_region: region,
            created_at: Utc::now().to_rfc3339(),
            note: String::new(),
            account_id: None,
            arn: None,
            profile: None,
            proxy_id: None,
        })
    }

    fn resolve_proxy_name(proxies: &[SavedProxy], proxy_id: Option<&str>) -> Option<String> {
        let pid = proxy_id?.trim();
        if pid.is_empty() {
            return None;
        }
        proxies.iter().find(|p| p.id == pid).map(|p| p.name.clone())
    }

    fn save_locked(&self, persisted: &PersistedData) -> Result<(), String> {
        let raw = serde_json::to_vec(persisted).map_err(|e| format!("serialize store: {e}"))?;
        let enc = encrypt_bytes(&self.master_key, &raw)?;
        if self.store_path.exists() {
            let bak_path = self.store_path.with_extension("json.bak");
            let _ = fs::copy(&self.store_path, &bak_path);
        }
        fs::write(&self.store_path, enc).map_err(|e| format!("write store: {e}"))?;
        Ok(())
    }

    pub fn master_key(&self) -> [u8; 32] {
        self.master_key
    }

    pub fn azure_accounts(&self) -> Vec<AzureAccount> {
        self.inner.read().unwrap().persisted.azure_accounts.iter()
            .map(|a| a.account.clone()).collect()
    }

    pub fn azure_account(&self, id: &str) -> Result<StoredAzureAccount, String> {
        self.inner.read().unwrap().persisted.azure_accounts.iter()
            .find(|a| a.account.id == id).cloned().ok_or_else(|| "Azure 账户不存在".into())
    }

    pub fn write_azure_account(&self, id: Option<&str>, value: Option<StoredAzureAccount>) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        if let Some(id) = id {
            let index = next.azure_accounts.iter().position(|a| a.account.id == id)
                .ok_or("Azure 账户不存在")?;
            let previous = next.azure_accounts.remove(index);
            if !value.as_ref().is_some_and(|v| v.account.tenant == previous.account.tenant
                && v.account.app_id == previous.account.app_id) {
                next.azure_logins.retain(|entry| entry.account_id != id);
                next.pending_azure_logins.retain(|entry| entry.launch.account_id != id);
            }
        }
        if let Some(a) = value {
            if let Some(pid) = &a.account.proxy_id {
                if !next.proxies.iter().any(|p| &p.id == pid) {
                    return Err("代理不存在".into());
                }
            }
            if next.azure_accounts.iter().any(|v| v.account.name == a.account.name ||
                (v.account.tenant == a.account.tenant && v.account.app_id == a.account.app_id)) {
                return Err("Azure 账户名称或应用重复".into());
            }
            next.azure_accounts.push(a);
        }
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(())
    }

    pub fn azure_login(&self, account: &str, sub: &str, vm: &str) -> Option<AzureLogin> {
        self.inner.read().unwrap().persisted.azure_logins.iter().find(|entry|
            entry.account_id == account && entry.subscription == sub && entry.vm_id == vm
        ).cloned()
    }

    pub fn save_azure_login(&self, account: &str, sub: &str, vm: &str, path: &str, login: Option<AzureLogin>) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let mut next = guard.persisted.clone();
        let count = next.azure_logins.len() + next.pending_azure_logins.len();
        // A later explicit change or removal must win over delayed deployment responses.
        next.pending_azure_logins.retain(|entry| entry.launch.account_id != account ||
            entry.launch.subscription != sub || !entry.launch.vm_path.eq_ignore_ascii_case(path));
        next.azure_logins.retain(|entry| entry.account_id != account || entry.subscription != sub || entry.vm_id != vm);
        if let Some(entry) = login {
            if entry.account_id != account || entry.subscription != sub || entry.vm_id != vm ||
                !next.azure_accounts.iter().any(|a| a.account.id == account && a.account.subscriptions.iter().any(|s| s.id == sub)) {
                return Err("Azure 账户或订阅已变化".to_string());
            }
            next.azure_logins.push(entry);
        } else if count == next.azure_logins.len() + next.pending_azure_logins.len() {
            return Ok(());
        }
        self.save_locked(&next)?;
        guard.persisted = next;
        Ok(())
    }

    pub fn list_accounts(&self) -> Vec<AccountSummary> {
        let guard = self.inner.read().unwrap();
        let active_id = guard.persisted.active_account_id.as_deref();
        let proxies = &guard.persisted.proxies;
        let mut list = Vec::new();

        if let Some(env_acc) = &guard.env_account {
            list.push(AccountSummary {
                id: env_acc.id.clone(),
                name: env_acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&env_acc.access_key_id),
                default_region: env_acc.default_region.clone(),
                source: "env".into(),
                active: active_id == Some(ENV_ACCOUNT_ID),
                created_at: env_acc.created_at.clone(),
                note: env_acc.note.clone(),
                account_id: env_acc.account_id.clone(),
                arn: env_acc.arn.clone(),
                profile: env_acc.profile.clone(),
                proxy_id: env_acc.proxy_id.clone(),
                proxy_name: Self::resolve_proxy_name(proxies, env_acc.proxy_id.as_deref()),
            });
        }

        if let Some(temp_acc) = &guard.temp_account {
            list.push(AccountSummary {
                id: temp_acc.id.clone(),
                name: temp_acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&temp_acc.access_key_id),
                default_region: temp_acc.default_region.clone(),
                source: "temp".into(),
                active: active_id == Some(TEMP_ACCOUNT_ID),
                created_at: temp_acc.created_at.clone(),
                note: temp_acc.note.clone(),
                account_id: temp_acc.account_id.clone(),
                arn: temp_acc.arn.clone(),
                profile: temp_acc.profile.clone(),
                proxy_id: temp_acc.proxy_id.clone(),
                proxy_name: Self::resolve_proxy_name(proxies, temp_acc.proxy_id.as_deref()),
            });
        }

        for acc in &guard.persisted.accounts {
            list.push(AccountSummary {
                id: acc.id.clone(),
                name: acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&acc.access_key_id),
                default_region: acc.default_region.clone(),
                source: "saved".into(),
                active: active_id == Some(acc.id.as_str()),
                created_at: acc.created_at.clone(),
                note: acc.note.clone(),
                account_id: acc.account_id.clone(),
                arn: acc.arn.clone(),
                profile: acc.profile.clone(),
                proxy_id: acc.proxy_id.clone(),
                proxy_name: Self::resolve_proxy_name(proxies, acc.proxy_id.as_deref()),
            });
        }

        list
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_account(
        &self,
        name: String,
        access_key_id: String,
        secret_access_key: String,
        session_token: Option<String>,
        default_region: String,
        note: String,
        activate: bool,
        proxy_id: Option<String>,
    ) -> Result<AccountSummary, String> {
        let mut guard = self.inner.write().unwrap();
        let clean_proxy_id = proxy_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref pid) = clean_proxy_id {
            if !guard.persisted.proxies.iter().any(|p| p.id == *pid) {
                return Err("所选代理不存在，请先在设置页添加代理".into());
            }
        }
        let proxy_name = Self::resolve_proxy_name(&guard.persisted.proxies, clean_proxy_id.as_deref());
        let id = Uuid::new_v4().to_string();
        let acc = StoredAccount {
            id: id.clone(),
            name,
            access_key_id,
            secret_access_key,
            session_token,
            default_region,
            created_at: Utc::now().to_rfc3339(),
            note,
            account_id: None,
            arn: None,
            profile: None,
            proxy_id: clean_proxy_id,
        };
        guard.persisted.accounts.push(acc.clone());
        if activate || guard.persisted.active_account_id.is_none() {
            guard.persisted.active_account_id = Some(id.clone());
        }
        self.save_locked(&guard.persisted)?;
        Ok(AccountSummary {
            id: acc.id.clone(),
            name: acc.name,
            access_key_preview: StoredAccount::mask_ak(&acc.access_key_id),
            default_region: acc.default_region,
            source: "saved".into(),
            active: guard.persisted.active_account_id.as_deref() == Some(id.as_str()),
            created_at: acc.created_at,
            note: acc.note,
            account_id: acc.account_id,
            arn: acc.arn,
            profile: acc.profile,
            proxy_id: acc.proxy_id,
            proxy_name,
        })
    }

    pub fn set_temp_account(
        &self,
        access_key_id: String,
        secret_access_key: String,
        session_token: Option<String>,
        default_region: String,
        note: String,
        proxy_id: Option<String>,
    ) -> Result<AccountSummary, String> {
        let mut guard = self.inner.write().unwrap();
        let clean_proxy_id = proxy_id
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if let Some(ref pid) = clean_proxy_id {
            if !guard.persisted.proxies.iter().any(|p| p.id == *pid) {
                return Err("所选代理不存在，请先在设置页添加代理".into());
            }
        }
        let proxy_name = Self::resolve_proxy_name(&guard.persisted.proxies, clean_proxy_id.as_deref());
        let acc = StoredAccount {
            id: TEMP_ACCOUNT_ID.to_string(),
            name: "临时账户 (内存会话)".to_string(),
            access_key_id,
            secret_access_key,
            session_token,
            default_region,
            created_at: Utc::now().to_rfc3339(),
            note,
            account_id: None,
            arn: None,
            profile: None,
            proxy_id: clean_proxy_id,
        };
        guard.temp_account = Some(acc.clone());
        guard.persisted.active_account_id = Some(TEMP_ACCOUNT_ID.to_string());
        Ok(AccountSummary {
            id: acc.id,
            name: acc.name,
            access_key_preview: StoredAccount::mask_ak(&acc.access_key_id),
            default_region: acc.default_region,
            source: "temp".into(),
            active: true,
            created_at: acc.created_at,
            note: acc.note,
            account_id: None,
            arn: None,
            profile: None,
            proxy_id: acc.proxy_id,
            proxy_name,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_account(
        &self,
        id: &str,
        name: Option<String>,
        default_region: Option<String>,
        note: Option<String>,
        access_key_id: Option<String>,
        secret_access_key: Option<String>,
        session_token: Option<String>,
        clear_session_token: bool,
        proxy_id: Option<String>,
    ) -> Result<AccountSummary, String> {
        let mut guard = self.inner.write().unwrap();
        let active_id = guard.persisted.active_account_id.clone();

        // Validate proxy_id upfront (Some("") means clear to direct; Some(pid) must exist; None means keep)
        let proxy_update: Option<Option<String>> = match proxy_id {
            None => None,
            Some(raw) => {
                let trimmed = raw.trim();
                if trimmed.is_empty() {
                    Some(None)
                } else {
                    if !guard.persisted.proxies.iter().any(|p| p.id == trimmed) {
                        return Err("所选代理不存在，请刷新后重试".into());
                    }
                    Some(Some(trimmed.to_string()))
                }
            }
        };

        if id == ENV_ACCOUNT_ID {
            let env_proxy_id = {
                let env_acc = guard
                    .env_account
                    .as_mut()
                    .ok_or_else(|| "默认账户不存在".to_string())?;
                if let Some(n) = name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    env_acc.name = n;
                }
                if let Some(r) = default_region
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    env_acc.default_region = r;
                }
                if let Some(nt) = note {
                    env_acc.note = nt.trim().to_string();
                }
                if let Some(new_pid) = proxy_update {
                    env_acc.proxy_id = new_pid;
                }
                env_acc.proxy_id.clone()
            };
            let proxy_name = Self::resolve_proxy_name(&guard.persisted.proxies, env_proxy_id.as_deref());
            let env_acc = guard.env_account.as_ref().unwrap();
            let summary = AccountSummary {
                id: env_acc.id.clone(),
                name: env_acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&env_acc.access_key_id),
                default_region: env_acc.default_region.clone(),
                source: "env".into(),
                active: active_id.as_deref() == Some(ENV_ACCOUNT_ID),
                created_at: env_acc.created_at.clone(),
                note: env_acc.note.clone(),
                account_id: env_acc.account_id.clone(),
                arn: env_acc.arn.clone(),
                profile: env_acc.profile.clone(),
                proxy_id: env_acc.proxy_id.clone(),
                proxy_name,
            };
            guard.persisted.env_account_meta = Some(EnvAccountMeta {
                name: Some(summary.name.clone()),
                default_region: Some(summary.default_region.clone()),
                note: summary.note.clone(),
                account_id: summary.account_id.clone(),
                arn: summary.arn.clone(),
                profile: summary.profile.clone(),
                proxy_id: summary.proxy_id.clone(),
            });
            self.save_locked(&guard.persisted)?;
            return Ok(summary);
        }

        if id == TEMP_ACCOUNT_ID {
            let temp_proxy_id = {
                let temp_acc = guard
                    .temp_account
                    .as_mut()
                    .ok_or_else(|| "临时账户不存在".to_string())?;
                if let Some(n) = name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                    temp_acc.name = n;
                }
                if let Some(r) = default_region
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    temp_acc.default_region = r;
                }
                if let Some(nt) = note {
                    temp_acc.note = nt.trim().to_string();
                }
                if let Some(ak) = access_key_id
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    if temp_acc.access_key_id != ak {
                        temp_acc.access_key_id = ak;
                        temp_acc.account_id = None;
                        temp_acc.arn = None;
                        temp_acc.profile = None;
                    }
                }
                if let Some(sk) = secret_access_key
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    temp_acc.secret_access_key = sk;
                }
                if clear_session_token {
                    temp_acc.session_token = None;
                } else if let Some(st) = session_token
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    temp_acc.session_token = Some(st);
                }
                if let Some(new_pid) = proxy_update {
                    temp_acc.proxy_id = new_pid;
                }
                temp_acc.proxy_id.clone()
            };
            let proxy_name = Self::resolve_proxy_name(&guard.persisted.proxies, temp_proxy_id.as_deref());
            let temp_acc = guard.temp_account.as_ref().unwrap();
            return Ok(AccountSummary {
                id: temp_acc.id.clone(),
                name: temp_acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&temp_acc.access_key_id),
                default_region: temp_acc.default_region.clone(),
                source: "temp".into(),
                active: active_id.as_deref() == Some(TEMP_ACCOUNT_ID),
                created_at: temp_acc.created_at.clone(),
                note: temp_acc.note.clone(),
                account_id: temp_acc.account_id.clone(),
                arn: temp_acc.arn.clone(),
                profile: temp_acc.profile.clone(),
                proxy_id: temp_acc.proxy_id.clone(),
                proxy_name,
            });
        }

        let summary = {
            let proxies_snapshot = guard.persisted.proxies.clone();
            let acc = guard
                .persisted
                .accounts
                .iter_mut()
                .find(|a| a.id == id)
                .ok_or_else(|| "账户不存在".to_string())?;
            if let Some(n) = name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                acc.name = n;
            }
            if let Some(r) = default_region
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                acc.default_region = r;
            }
            if let Some(nt) = note {
                acc.note = nt.trim().to_string();
            }
            if let Some(ak) = access_key_id
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                if acc.access_key_id != ak {
                    acc.access_key_id = ak;
                    acc.account_id = None;
                    acc.arn = None;
                    acc.profile = None;
                }
            }
            if let Some(sk) = secret_access_key
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                acc.secret_access_key = sk;
            }
            if clear_session_token {
                acc.session_token = None;
            } else if let Some(st) = session_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
            {
                acc.session_token = Some(st);
            }
            if let Some(new_pid) = proxy_update {
                acc.proxy_id = new_pid;
            }
            let proxy_name = Self::resolve_proxy_name(&proxies_snapshot, acc.proxy_id.as_deref());
            AccountSummary {
                id: acc.id.clone(),
                name: acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&acc.access_key_id),
                default_region: acc.default_region.clone(),
                source: "saved".into(),
                active: active_id.as_deref() == Some(acc.id.as_str()),
                created_at: acc.created_at.clone(),
                note: acc.note.clone(),
                account_id: acc.account_id.clone(),
                arn: acc.arn.clone(),
                profile: acc.profile.clone(),
                proxy_id: acc.proxy_id.clone(),
                proxy_name,
            }
        };
        self.save_locked(&guard.persisted)?;
        Ok(summary)
    }

    pub fn update_account_identity(&self, id: &str, account_id: String, arn: String) {
        let mut guard = self.inner.write().unwrap();
        if id == ENV_ACCOUNT_ID {
            if let Some(a) = &mut guard.env_account {
                a.account_id = Some(account_id.clone());
                a.arn = Some(arn.clone());
                let meta = EnvAccountMeta {
                    name: Some(a.name.clone()),
                    default_region: Some(a.default_region.clone()),
                    note: a.note.clone(),
                    account_id: a.account_id.clone(),
                    arn: a.arn.clone(),
                    profile: a.profile.clone(),
                    proxy_id: a.proxy_id.clone(),
                };
                guard.persisted.env_account_meta = Some(meta);
                let _ = self.save_locked(&guard.persisted);
            }
            return;
        }
        if id == TEMP_ACCOUNT_ID {
            if let Some(a) = &mut guard.temp_account {
                a.account_id = Some(account_id);
                a.arn = Some(arn);
            }
            return;
        }
        if let Some(a) = guard.persisted.accounts.iter_mut().find(|a| a.id == id) {
            a.account_id = Some(account_id);
            a.arn = Some(arn);
            let _ = self.save_locked(&guard.persisted);
        }
    }

    pub fn update_account_profile(
        &self,
        id: &str,
        profile: AccountProfile,
        auto_fix_region: Option<String>,
    ) -> Result<AccountSummary, String> {
        let mut guard = self.inner.write().unwrap();
        let active_id = guard.persisted.active_account_id.clone();

        if id == ENV_ACCOUNT_ID {
            let env_proxy_id = {
                let env_acc = guard
                    .env_account
                    .as_mut()
                    .ok_or_else(|| "默认账户不存在".to_string())?;
                if let Some(reg) = auto_fix_region {
                    env_acc.default_region = reg;
                }
                env_acc.profile = Some(profile);
                env_acc.proxy_id.clone()
            };
            let proxy_name = Self::resolve_proxy_name(&guard.persisted.proxies, env_proxy_id.as_deref());
            let env_acc = guard.env_account.as_ref().unwrap();
            let summary = AccountSummary {
                id: env_acc.id.clone(),
                name: env_acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&env_acc.access_key_id),
                default_region: env_acc.default_region.clone(),
                source: "env".into(),
                active: active_id.as_deref() == Some(ENV_ACCOUNT_ID),
                created_at: env_acc.created_at.clone(),
                note: env_acc.note.clone(),
                account_id: env_acc.account_id.clone(),
                arn: env_acc.arn.clone(),
                profile: env_acc.profile.clone(),
                proxy_id: env_acc.proxy_id.clone(),
                proxy_name,
            };
            guard.persisted.env_account_meta = Some(EnvAccountMeta {
                name: Some(summary.name.clone()),
                default_region: Some(summary.default_region.clone()),
                note: summary.note.clone(),
                account_id: summary.account_id.clone(),
                arn: summary.arn.clone(),
                profile: summary.profile.clone(),
                proxy_id: summary.proxy_id.clone(),
            });
            self.save_locked(&guard.persisted)?;
            return Ok(summary);
        }

        if id == TEMP_ACCOUNT_ID {
            let temp_proxy_id = {
                let temp_acc = guard
                    .temp_account
                    .as_mut()
                    .ok_or_else(|| "临时账户不存在".to_string())?;
                if let Some(reg) = auto_fix_region {
                    temp_acc.default_region = reg;
                }
                temp_acc.profile = Some(profile);
                temp_acc.proxy_id.clone()
            };
            let proxy_name = Self::resolve_proxy_name(&guard.persisted.proxies, temp_proxy_id.as_deref());
            let temp_acc = guard.temp_account.as_ref().unwrap();
            return Ok(AccountSummary {
                id: temp_acc.id.clone(),
                name: temp_acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&temp_acc.access_key_id),
                default_region: temp_acc.default_region.clone(),
                source: "temp".into(),
                active: active_id.as_deref() == Some(TEMP_ACCOUNT_ID),
                created_at: temp_acc.created_at.clone(),
                note: temp_acc.note.clone(),
                account_id: temp_acc.account_id.clone(),
                arn: temp_acc.arn.clone(),
                profile: temp_acc.profile.clone(),
                proxy_id: temp_acc.proxy_id.clone(),
                proxy_name,
            });
        }

        let summary = {
            let proxies_snapshot = guard.persisted.proxies.clone();
            let acc = guard
                .persisted
                .accounts
                .iter_mut()
                .find(|a| a.id == id)
                .ok_or_else(|| "账户不存在".to_string())?;
            if let Some(reg) = auto_fix_region {
                acc.default_region = reg;
            }
            acc.profile = Some(profile);
            let proxy_name = Self::resolve_proxy_name(&proxies_snapshot, acc.proxy_id.as_deref());
            AccountSummary {
                id: acc.id.clone(),
                name: acc.name.clone(),
                access_key_preview: StoredAccount::mask_ak(&acc.access_key_id),
                default_region: acc.default_region.clone(),
                source: "saved".into(),
                active: active_id.as_deref() == Some(acc.id.as_str()),
                created_at: acc.created_at.clone(),
                note: acc.note.clone(),
                account_id: acc.account_id.clone(),
                arn: acc.arn.clone(),
                profile: acc.profile.clone(),
                proxy_id: acc.proxy_id.clone(),
                proxy_name,
            }
        };
        self.save_locked(&guard.persisted)?;
        Ok(summary)
    }

    pub fn delete_account(&self, id: &str) -> Result<(), String> {
        if id == ENV_ACCOUNT_ID {
            return Err("无法删除 .env 默认账户".into());
        }
        let mut guard = self.inner.write().unwrap();
        if id == TEMP_ACCOUNT_ID {
            guard.temp_account = None;
        } else {
            let before = guard.persisted.accounts.len();
            guard.persisted.accounts.retain(|a| a.id != id);
            if guard.persisted.accounts.len() == before {
                return Err("账户不存在".into());
            }
        }
        if guard.persisted.active_account_id.as_deref() == Some(id) {
            guard.persisted.active_account_id = if guard.env_account.is_some() {
                Some(ENV_ACCOUNT_ID.to_string())
            } else {
                guard.persisted.accounts.first().map(|a| a.id.clone())
            };
        }
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    pub fn get_active_credentials(&self) -> Result<(String, AwsCredentials), String> {
        let guard = self.inner.read().unwrap();
        let active_id = guard
            .persisted
            .active_account_id
            .as_deref()
            .ok_or_else(|| "请先在「账户」页面选择或配置 AWS 凭证".to_string())?;
        self.get_credentials_by_id_locked(&guard, active_id)
    }

    pub fn get_credentials_by_id(&self, id: &str) -> Result<AwsCredentials, String> {
        let guard = self.inner.read().unwrap();
        self.get_credentials_by_id_locked(&guard, id).map(|(_, c)| c)
    }

    fn get_credentials_by_id_locked(
        &self,
        guard: &StoreInner,
        id: &str,
    ) -> Result<(String, AwsCredentials), String> {
        let acc = if id == ENV_ACCOUNT_ID {
            guard.env_account.as_ref()
        } else if id == TEMP_ACCOUNT_ID {
            guard.temp_account.as_ref()
        } else {
            guard.persisted.accounts.iter().find(|a| a.id == id)
        }
        .ok_or_else(|| "当前激活的 AWS 账户不存在，请重新选择".to_string())?;

        Ok((
            acc.id.clone(),
            AwsCredentials {
                access_key_id: acc.access_key_id.clone(),
                secret_access_key: acc.secret_access_key.clone(),
                session_token: acc.session_token.clone(),
                default_region: acc.default_region.clone(),
            },
        ))
    }

    /// Resolves the egress proxy for a specific AWS account.
    /// - If the account has no `proxy_id`, strictly returns Direct (server's own IP).
    /// - If `proxy_id` is set, returns that saved proxy's config (or errors fail-closed if missing, never leaking IP).
    pub fn get_proxy_for_account(&self, account_id: &str) -> Result<ProxyConfig, String> {
        let guard = self.inner.read().unwrap();
        let acc = if account_id == ENV_ACCOUNT_ID {
            guard.env_account.as_ref()
        } else if account_id == TEMP_ACCOUNT_ID {
            guard.temp_account.as_ref()
        } else {
            guard.persisted.accounts.iter().find(|a| a.id == account_id)
        };
        let Some(acc) = acc else {
            return Ok(ProxyConfig::direct());
        };
        let Some(pid) = acc.proxy_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(ProxyConfig::direct());
        };
        let saved = guard
            .persisted
            .proxies
            .iter()
            .find(|p| p.id == pid)
            .ok_or_else(|| {
                format!(
                    "账户「{}」绑定的代理已不存在，为防止出口 IP 泄露已阻止请求；请在账户编辑中重新选择代理或切回本机直连",
                    acc.name
                )
            })?;
        Ok(saved.to_proxy_config())
    }

    fn bound_accounts_for_proxy_locked(guard: &StoreInner, proxy_id: &str) -> Vec<String> {
        let mut names = Vec::new();
        for a in &guard.persisted.azure_accounts {
            if a.account.proxy_id.as_deref() == Some(proxy_id) {
                names.push(format!("Azure / {}", a.account.name));
            }
        }
        if let Some(a) = &guard.env_account {
            if a.proxy_id.as_deref() == Some(proxy_id) {
                names.push(a.name.clone());
            }
        }
        if let Some(a) = &guard.temp_account {
            if a.proxy_id.as_deref() == Some(proxy_id) {
                names.push(a.name.clone());
            }
        }
        for a in &guard.persisted.accounts {
            if a.proxy_id.as_deref() == Some(proxy_id) {
                names.push(a.name.clone());
            }
        }
        names
    }

    fn proxy_to_summary_locked(guard: &StoreInner, p: &SavedProxy) -> SavedProxySummary {
        SavedProxySummary {
            id: p.id.clone(),
            name: p.name.clone(),
            proxy_type: p.proxy_type.clone(),
            host: p.host.clone(),
            port: p.port,
            username: p.username.clone(),
            has_auth: !p.username.trim().is_empty(),
            note: p.note.clone(),
            created_at: p.created_at.clone(),
            bound_accounts: Self::bound_accounts_for_proxy_locked(guard, &p.id),
        }
    }

    pub fn list_proxies(&self) -> Vec<SavedProxySummary> {
        let guard = self.inner.read().unwrap();
        guard
            .persisted
            .proxies
            .iter()
            .map(|p| Self::proxy_to_summary_locked(&guard, p))
            .collect()
    }

    pub fn get_proxy_by_id(&self, id: &str) -> Option<SavedProxy> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .proxies
            .iter()
            .find(|p| p.id == id)
            .cloned()
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add_proxy(
        &self,
        name: String,
        proxy_type: String,
        host: String,
        port: u16,
        username: String,
        password: String,
        note: String,
    ) -> Result<SavedProxySummary, String> {
        let mut guard = self.inner.write().unwrap();
        let entry = SavedProxy {
            id: Uuid::new_v4().to_string(),
            name,
            proxy_type,
            host,
            port,
            username,
            password,
            note,
            created_at: Utc::now().to_rfc3339(),
        };
        guard.persisted.proxies.push(entry.clone());
        self.save_locked(&guard.persisted)?;
        Ok(Self::proxy_to_summary_locked(&guard, &entry))
    }

    #[allow(clippy::too_many_arguments)]
    pub fn update_proxy(
        &self,
        id: &str,
        name: Option<String>,
        proxy_type: Option<String>,
        host: Option<String>,
        port: Option<u16>,
        username: Option<String>,
        password: Option<String>,
        clear_auth: bool,
        note: Option<String>,
    ) -> Result<SavedProxySummary, String> {
        let mut guard = self.inner.write().unwrap();
        let updated = {
            let p = guard
                .persisted
                .proxies
                .iter_mut()
                .find(|x| x.id == id)
                .ok_or_else(|| "代理不存在".to_string())?;
            if let Some(n) = name.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                p.name = n;
            }
            if let Some(t) = proxy_type.map(|s| s.trim().to_lowercase()).filter(|s| !s.is_empty()) {
                p.proxy_type = t;
            }
            if let Some(h) = host.map(|s| s.trim().to_string()).filter(|s| !s.is_empty()) {
                p.host = h;
            }
            if let Some(pt) = port {
                p.port = pt;
            }
            if clear_auth {
                p.username.clear();
                p.password.clear();
            } else {
                if let Some(u) = username {
                    p.username = u.trim().to_string();
                }
                if let Some(pw) = password.filter(|s| !s.is_empty()) {
                    p.password = pw;
                }
            }
            if let Some(nt) = note {
                p.note = nt.trim().to_string();
            }
            p.clone()
        };
        self.save_locked(&guard.persisted)?;
        Ok(Self::proxy_to_summary_locked(&guard, &updated))
    }

    pub fn delete_proxy(&self, id: &str) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let bound = Self::bound_accounts_for_proxy_locked(&guard, id);
        if !bound.is_empty() {
            return Err(format!(
                "该代理正被账户 [{}] 使用，为防止账号出口 IP 泄露，请先在账户编辑中解绑或切换其他代理后再删除",
                bound.join("、")
            ));
        }
        let before = guard.persisted.proxies.len();
        guard.persisted.proxies.retain(|p| p.id != id);
        if guard.persisted.proxies.len() == before {
            return Err("代理不存在".into());
        }
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    pub fn list_templates(&self) -> Vec<LaunchTemplate> {
        self.inner.read().unwrap().persisted.templates.clone()
    }

    pub fn save_template(&self, mut tpl: LaunchTemplate) -> Result<LaunchTemplate, String> {
        let mut guard = self.inner.write().unwrap();
        if tpl.id.trim().is_empty() {
            tpl.id = Uuid::new_v4().to_string();
        }
        if tpl.created_at.trim().is_empty() {
            tpl.created_at = Utc::now().to_rfc3339();
        }
        if let Some(existing) = guard
            .persisted
            .templates
            .iter_mut()
            .find(|t| t.id == tpl.id || t.name == tpl.name)
        {
            *existing = tpl.clone();
        } else {
            guard.persisted.templates.push(tpl.clone());
        }
        self.save_locked(&guard.persisted)?;
        Ok(tpl)
    }

    pub fn delete_template(&self, id: &str) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let before = guard.persisted.templates.len();
        guard.persisted.templates.retain(|t| t.id != id);
        if guard.persisted.templates.len() == before {
            return Err("模板不存在".into());
        }
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    // Managed Key Pairs (encrypted in store.enc.json)
    pub fn list_managed_keys(&self, region: Option<&str>) -> Vec<ManagedKeyPairSummary> {
        let guard = self.inner.read().unwrap();
        guard
            .persisted
            .managed_keys
            .iter()
            .filter(|k| region.map(|r| r.is_empty() || k.region == r).unwrap_or(true))
            .map(|k| ManagedKeyPairSummary {
                id: k.id.clone(),
                region: k.region.clone(),
                key_name: k.key_name.clone(),
                key_pair_id: k.key_pair_id.clone(),
                created_at: k.created_at.clone(),
            })
            .collect()
    }

    pub fn save_managed_key(
        &self,
        region: String,
        key_name: String,
        key_pair_id: String,
        private_key_pem: String,
    ) -> Result<ManagedKeyPairSummary, String> {
        let mut guard = self.inner.write().unwrap();
        let entry = StoredKeyPair {
            id: Uuid::new_v4().to_string(),
            region,
            key_name,
            key_pair_id,
            private_key_pem,
            created_at: Utc::now().to_rfc3339(),
        };
        guard
            .persisted
            .managed_keys
            .retain(|k| !(k.region == entry.region && k.key_name == entry.key_name));
        guard.persisted.managed_keys.push(entry.clone());
        self.save_locked(&guard.persisted)?;
        Ok(ManagedKeyPairSummary {
            id: entry.id,
            region: entry.region,
            key_name: entry.key_name,
            key_pair_id: entry.key_pair_id,
            created_at: entry.created_at,
        })
    }

    pub fn get_managed_key_pem(&self, id: &str) -> Option<String> {
        let guard = self.inner.read().unwrap();
        guard
            .persisted
            .managed_keys
            .iter()
            .find(|k| k.id == id)
            .map(|k| k.private_key_pem.clone())
    }

    pub fn get_managed_key_full(&self, id: &str) -> Option<StoredKeyPair> {
        let guard = self.inner.read().unwrap();
        guard
            .persisted
            .managed_keys
            .iter()
            .find(|k| k.id == id)
            .cloned()
    }

    pub fn delete_managed_key(&self, id: &str) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let before = guard.persisted.managed_keys.len();
        guard.persisted.managed_keys.retain(|k| k.id != id);
        if guard.persisted.managed_keys.len() == before {
            return Err("托管密钥不存在".into());
        }
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    // Audit Logs
    pub fn record_audit(
        &self,
        action: impl Into<String>,
        region: impl Into<String>,
        target: impl Into<String>,
        detail: impl Into<String>,
        ok: bool,
    ) {
        let mut guard = self.inner.write().unwrap();
        guard.persisted.audit_logs.insert(
            0,
            AuditLogEntry {
                id: Uuid::new_v4().to_string(),
                timestamp: Utc::now().to_rfc3339(),
                action: action.into(),
                region: region.into(),
                target: target.into(),
                detail: detail.into(),
                ok,
            },
        );
        if guard.persisted.audit_logs.len() > 500 {
            guard.persisted.audit_logs.truncate(500);
        }
        let _ = self.save_locked(&guard.persisted);
    }

    pub fn list_audit_logs(&self, limit: usize) -> Vec<AuditLogEntry> {
        let guard = self.inner.read().unwrap();
        guard
            .persisted
            .audit_logs
            .iter()
            .take(limit)
            .cloned()
            .collect()
    }

    pub fn clear_audit_logs(&self) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        guard.persisted.audit_logs.clear();
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    // Admin password hash & session version persistence
    pub fn get_admin_password_hash_hex(&self) -> Option<String> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .admin_password_hash_hex
            .clone()
    }

    pub fn set_admin_password_hash_hex(&self, hash_hex: String) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        guard.persisted.admin_password_hash_hex = Some(hash_hex);
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    pub fn get_session_version(&self) -> u64 {
        let v = self.inner.read().unwrap().persisted.session_version;
        if v == 0 { 1 } else { v }
    }

    pub fn bump_session_version(&self) -> Result<u64, String> {
        let mut guard = self.inner.write().unwrap();
        let next = guard.persisted.session_version.max(1) + 1;
        guard.persisted.session_version = next;
        self.save_locked(&guard.persisted)?;
        Ok(next)
    }

    pub fn stats(&self) -> serde_json::Value {
        let guard = self.inner.read().unwrap();
        serde_json::json!({
            "saved_accounts": guard.persisted.accounts.len(),
            "has_env_account": guard.env_account.is_some(),
            "has_temp_account": guard.temp_account.is_some(),
            "templates": guard.persisted.templates.len(),
            "managed_keys": guard.persisted.managed_keys.len(),
            "audit_logs": guard.persisted.audit_logs.len(),
        })
    }

    pub fn export_encrypted_backup(&self) -> Result<String, String> {
        let guard = self.inner.read().unwrap();
        let raw = serde_json::to_vec(&guard.persisted).map_err(|e| format!("serialize backup: {e}"))?;
        encrypt_bytes(&self.master_key, &raw)
    }

    pub fn get_favorite_regions(&self) -> Vec<String> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .favorite_regions
            .clone()
    }

    pub fn set_favorite_regions(&self, regions: Vec<String>) -> Result<Vec<String>, String> {
        self.set_favorites_by_kind("regions", regions)
    }

    pub fn get_all_favorites(&self) -> serde_json::Value {
        let guard = self.inner.read().unwrap();
        serde_json::json!({
            "regions": guard.persisted.favorite_regions,
            "ec2_instance_types": guard.persisted.favorite_ec2_types,
            "lightsail_bundles": guard.persisted.favorite_lightsail_bundles,
            "lightsail_blueprints": guard.persisted.favorite_lightsail_blueprints,
        })
    }

    pub fn set_favorites_by_kind(&self, kind: &str, items: Vec<String>) -> Result<Vec<String>, String> {
        let mut deduped = Vec::new();
        for r in items {
            let trimmed = r.trim().to_string();
            if !trimmed.is_empty() && !deduped.contains(&trimmed) {
                deduped.push(trimmed);
            }
        }
        let mut guard = self.inner.write().unwrap();
        match kind {
            "regions" => guard.persisted.favorite_regions = deduped.clone(),
            "ec2_instance_types" => guard.persisted.favorite_ec2_types = deduped.clone(),
            "lightsail_bundles" => guard.persisted.favorite_lightsail_bundles = deduped.clone(),
            "lightsail_blueprints" => guard.persisted.favorite_lightsail_blueprints = deduped.clone(),
            _ => return Err(format!("不支持的收藏类型: {kind}")),
        }
        self.save_locked(&guard.persisted)?;
        Ok(deduped)
    }

    pub fn get_totp(&self) -> Option<TotpConfig> {
        self.inner.read().unwrap().persisted.totp.clone()
    }

    pub fn set_totp(&self, cfg: Option<TotpConfig>) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        guard.persisted.totp = cfg;
        self.save_locked(&guard.persisted)?;
        Ok(())
    }

    pub fn consume_recovery_code(&self, code_hash: &str) -> Result<Option<usize>, String> {
        let mut guard = self.inner.write().unwrap();
        let Some(totp) = guard.persisted.totp.as_mut() else {
            return Ok(None);
        };
        if let Some(pos) = totp
            .recovery_code_hashes
            .iter()
            .position(|h| h == code_hash)
        {
            totp.recovery_code_hashes.remove(pos);
            let remaining = totp.recovery_code_hashes.len();
            self.save_locked(&guard.persisted)?;
            return Ok(Some(remaining));
        }
        Ok(None)
    }

    pub fn save_instance_password(
        &self,
        service: &str,
        account_id: &str,
        region: &str,
        instance_ref: &str,
        username: &str,
        password: &str,
    ) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let entry = StoredInstancePassword {
            service: service.to_string(),
            account_id: account_id.to_string(),
            region: region.to_string(),
            instance_ref: instance_ref.to_string(),
            username: username.to_string(),
            password: password.to_string(),
            saved_at: Utc::now().to_rfc3339(),
        };
        if let Some(existing) = guard.persisted.instance_passwords.iter_mut().find(|p| {
            p.service == service
                && p.account_id == account_id
                && p.region == region
                && p.instance_ref == instance_ref
        }) {
            *existing = entry;
        } else {
            guard.persisted.instance_passwords.push(entry);
        }
        self.save_locked(&guard.persisted)
    }

    pub fn get_instance_password(
        &self,
        service: &str,
        account_id: &str,
        region: &str,
        instance_ref: &str,
    ) -> Option<StoredInstancePassword> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .instance_passwords
            .iter()
            .find(|p| {
                p.service == service
                    && p.account_id == account_id
                    && p.region == region
                    && p.instance_ref == instance_ref
            })
            .cloned()
    }

    pub fn delete_instance_password(
        &self,
        service: &str,
        account_id: &str,
        region: &str,
        instance_ref: &str,
    ) {
        let mut guard = self.inner.write().unwrap();
        let before = guard.persisted.instance_passwords.len();
        guard.persisted.instance_passwords.retain(|p| {
            !(p.service == service
                && p.account_id == account_id
                && p.region == region
                && p.instance_ref == instance_ref)
        });
        if guard.persisted.instance_passwords.len() != before {
            let _ = self.save_locked(&guard.persisted);
        }
    }

    pub fn save_bucket_key(
        &self,
        account_id: &str,
        region: &str,
        bucket_name: &str,
        access_key_id: &str,
        secret_access_key: &str,
    ) -> Result<(), String> {
        let mut guard = self.inner.write().unwrap();
        let entry = StoredBucketKey {
            account_id: account_id.to_string(),
            region: region.to_string(),
            bucket_name: bucket_name.to_string(),
            access_key_id: access_key_id.to_string(),
            secret_access_key: secret_access_key.to_string(),
            created_at: Utc::now().to_rfc3339(),
        };
        if let Some(existing) = guard.persisted.bucket_keys.iter_mut().find(|k| {
            k.account_id == account_id
                && k.region == region
                && k.bucket_name == bucket_name
                && k.access_key_id == access_key_id
        }) {
            *existing = entry;
        } else {
            guard.persisted.bucket_keys.push(entry);
        }
        self.save_locked(&guard.persisted)
    }

    pub fn list_bucket_keys(
        &self,
        account_id: &str,
        region: &str,
        bucket_name: &str,
    ) -> Vec<StoredBucketKey> {
        self.inner
            .read()
            .unwrap()
            .persisted
            .bucket_keys
            .iter()
            .filter(|k| {
                k.account_id == account_id && k.region == region && k.bucket_name == bucket_name
            })
            .cloned()
            .collect()
    }

    pub fn delete_bucket_key(
        &self,
        account_id: &str,
        region: &str,
        bucket_name: &str,
        access_key_id: &str,
    ) {
        let mut guard = self.inner.write().unwrap();
        let before = guard.persisted.bucket_keys.len();
        guard.persisted.bucket_keys.retain(|k| {
            !(k.account_id == account_id
                && k.region == region
                && k.bucket_name == bucket_name
                && k.access_key_id == access_key_id)
        });
        if guard.persisted.bucket_keys.len() != before {
            let _ = self.save_locked(&guard.persisted);
        }
    }

    pub fn delete_all_bucket_keys_for_bucket(
        &self,
        account_id: &str,
        region: &str,
        bucket_name: &str,
    ) {
        let mut guard = self.inner.write().unwrap();
        let before = guard.persisted.bucket_keys.len();
        guard.persisted.bucket_keys.retain(|k| {
            !(k.account_id == account_id && k.region == region && k.bucket_name == bucket_name)
        });
        if guard.persisted.bucket_keys.len() != before {
            let _ = self.save_locked(&guard.persisted);
        }
    }
}
