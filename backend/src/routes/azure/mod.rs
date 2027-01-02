mod addresses;
mod allocation;
mod cleanup;
mod client;
mod costs;
mod credentials;
mod jobs;
pub use jobs::Jobs;
mod firewall;
mod free_usage;
mod idle;
mod launch;
mod launch_login;
pub use launch_login::resume_logins;
mod machines;
mod maintenance;
mod public_ips;
mod quotas;
mod recovery;
mod retail;
mod subscription_type;
mod traffic;

use super::AppState;
use crate::{
    error::AppError,
    models::{AzureAccount, AzureSubscription, StoredAzureAccount},
};
use axum::{
    extract::{Path, State},
    routing::{delete, get, post},
    Json, Router,
};
use client::Azure;
use serde::Deserialize;
use serde_json::{json, Value};
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/accounts", get(accounts).post(save))
        .route("/accounts/test", post(test_account))
        .route("/accounts/{id}", delete(remove))
        .route("/vms", post(machines::list))
        .route("/vms/start", post(machines::start))
        .route("/vms/power", post(machines::power_action))
        .route("/vms/operation", post(jobs::status))
        .route("/vms/delete-preview", post(cleanup::preview))
        .route("/vms/delete", post(cleanup::delete))
        .route("/vms/credentials", post(credentials::manage))
        .route("/vms/ip-options", post(addresses::options))
        .route("/vms/ipv4-preview", post(allocation::preview_v4))
        .route("/vms/allocate-ipv4", post(allocation::allocate_v4))
        .route("/vms/ipv6-preview", post(allocation::preview))
        .route("/vms/allocate-ipv6", post(allocation::allocate))
        .route("/vms/change-ip", post(addresses::swap))
        .route("/vms/maintenance", post(maintenance::preview))
        .route("/vms/resize", post(maintenance::resize))
        .route("/vms/reset-password", post(maintenance::reset))
        .route("/vms/reimage", post(maintenance::reimage))
        .route("/vms/firewall", post(firewall::list))
        .route("/vms/firewall/change", post(firewall::change))
        .route("/public-ips", post(public_ips::list))
        .route("/public-ips/change", post(public_ips::change))
        .route("/public-ips/associate", post(public_ips::associate))
        .route("/vms/retry-cleanup", post(cleanup::retry))
        .route("/deployments/resources", post(recovery::resources))
        .route("/catalog", post(machines::catalog))
        .route("/subscription-info", post(quotas::subscription))
        .route("/subscription-type", post(subscription_type::lookup))
        .route("/costs", post(costs::query))
        .route("/free-usage", post(free_usage::query))
        .route("/idle", post(idle::scan))
        .route("/idle/clean", post(idle::clean))
        .route("/quota", post(quotas::quota))
        .route("/sizes", post(machines::sizes))
        .route("/price", post(machines::price))
        .route("/retail", post(retail::prices))
        .route("/vms/create", post(launch::create))
        .route("/deployments/status", post(launch::status))
}

type Response = Result<Json<Value>, AppError>;

fn guid(id: &str) -> Result<String, AppError> {
    Uuid::parse_str(id.trim())
        .map(|v| v.to_string())
        .map_err(|_| AppError::bad_request("Azure ID 必须是 UUID"))
}

fn region(value: &str) -> Result<(), AppError> {
    if value.is_empty()
        || value.len() > 48
        || !value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
    {
        return Err(AppError::bad_request("Azure 区域代码无效"));
    }
    Ok(())
}

fn segment(name: &str) -> Result<&str, AppError> {
    if name.is_empty()
        || name.len() > 300
        || name.ends_with('.')
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_.()".contains(c))
    {
        return Err(AppError::bad_request("Azure 资源名称无效"));
    }
    Ok(name)
}

async fn accounts(State(state): State<AppState>) -> Json<Vec<AzureAccount>> {
    Json(state.store.azure_accounts())
}

#[derive(Deserialize)]
struct AccountInput {
    id: Option<String>,
    name: String,
    tenant: String,
    app_id: String,
    secret: Option<String>,
    default_subscription: Option<String>,
    default_region: Option<String>,
    proxy_id: Option<String>,
}

// Older clients can still supply a region. New accounts need no placeholder.
fn account_region(input: Option<String>, saved: Option<&str>) -> Result<String, AppError> {
    if let Some(value) = input.filter(|s| !s.is_empty()) {
        region(&value)?;
        return Ok(value);
    }
    Ok(saved.unwrap_or_default().to_owned())
}

async fn verify(state: &AppState, input: AccountInput) -> Result<StoredAzureAccount, AppError> {
    let name = input.name.trim();
    if name.is_empty() || name.chars().count() > 80 {
        return Err(AppError::bad_request("Azure 账户名无效"));
    }
    let tenant = guid(&input.tenant)?;
    let app_id = guid(&input.app_id)?;
    let old = input
        .id
        .as_ref()
        .map(|id| state.store.azure_account(id))
        .transpose()
        .map_err(AppError::bad_request)?
        .filter(|v| v.account.tenant == tenant && v.account.app_id == app_id);
    let default_region = account_region(
        input.default_region,
        old.as_ref().map(|v| v.account.default_region.as_str()),
    )?;
    let secret = input
        .secret
        .filter(|v| !v.trim().is_empty())
        .or_else(|| old.map(|v| v.secret))
        .ok_or_else(|| AppError::bad_request("请填写应用密钥，切换应用或租户时必须重新输入"))?;
    let azure = Azure::login(
        &state.store,
        &tenant,
        &app_id,
        &secret,
        input.proxy_id.as_deref(),
    )
    .await?;
    let subscriptions: Vec<_> = azure
        .list("/subscriptions?api-version=2022-12-01")
        .await?
        .into_iter()
        .filter(|s| s["state"] == "Enabled")
        .filter_map(|s| {
            let id = guid(s["subscriptionId"].as_str()?).ok()?;
            let name = s["displayName"].as_str().unwrap_or(&id).to_owned();
            Some(AzureSubscription { id, name })
        })
        .collect();
    let first = subscriptions
        .first()
        .ok_or_else(|| AppError::bad_request("未发现可访问的启用订阅，请检查 Azure 角色授权"))?;
    let default_subscription = input
        .default_subscription
        .filter(|id| subscriptions.iter().any(|s| s.id == *id))
        .unwrap_or_else(|| first.id.clone());
    let account = AzureAccount {
        id: input.id.unwrap_or_else(|| Uuid::new_v4().to_string()),
        name: name.into(),
        tenant,
        app_id,
        subscriptions,
        default_subscription,
        default_region,
        proxy_id: input.proxy_id,
    };
    Ok(StoredAzureAccount { account, secret })
}

async fn test_account(State(state): State<AppState>, Json(input): Json<AccountInput>) -> Response {
    Ok(Json(json!(
        verify(&state, input).await?.account.subscriptions
    )))
}

async fn save(State(state): State<AppState>, Json(input): Json<AccountInput>) -> Response {
    let id = input.id.clone();
    let value = verify(&state, input).await?;
    let result = value.account.clone();
    state
        .store
        .write_azure_account(id.as_deref(), Some(value))
        .map_err(AppError::bad_request)?;
    state.store.record_audit(
        "Azure.SaveAccount",
        &result.default_region,
        &result.name,
        &result.id,
        true,
    );
    Ok(Json(json!(result)))
}

async fn remove(State(state): State<AppState>, Path(id): Path<String>) -> Response {
    state
        .store
        .write_azure_account(Some(&id), None)
        .map_err(AppError::bad_request)?;
    state
        .store
        .record_audit("Azure.RemoveAccount", "", &id, "Local only", true);
    Ok(Json(json!({"ok":true})))
}

#[derive(Clone, Deserialize)]
struct Scope {
    account_id: String,
    subscription: String,
    operation_id: Option<String>,
}

impl Scope {
    fn resolve(&self, state: &AppState) -> Result<StoredAzureAccount, AppError> {
        let stored = state
            .store
            .azure_account(&self.account_id)
            .map_err(AppError::bad_request)?;
        let a = &stored.account;
        if guid(&self.subscription)? != self.subscription
            || !a.subscriptions.iter().any(|s| s.id == self.subscription)
        {
            return Err(AppError::bad_request(
                "该订阅不属于所选 Azure 账户，请重新验证账户",
            ));
        }
        Ok(stored)
    }

    async fn connect(&self, state: &AppState) -> Result<Azure, AppError> {
        let stored = self.resolve(state)?;
        let a = stored.account;
        Azure::login(
            &state.store,
            &a.tenant,
            &a.app_id,
            &stored.secret,
            a.proxy_id.as_deref(),
        )
        .await
    }

    fn group(&self, name: &str) -> Result<String, AppError> {
        Ok(format!(
            "/subscriptions/{}/resourceGroups/{}",
            self.subscription,
            segment(name)?
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::AppStore;

    #[test]
    fn recent_azure_actions_are_filtered_before_limiting() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = AppStore::init(dir.clone()).unwrap();
        store.record_audit("Azure.StartVM", "", "one", "", true);
        store.record_audit("Azure.RestartVM", "", "two", "", false);
        store.record_audit("EC2.Start", "", "three", "", true);
        assert_eq!(store.recent_actions(1, "Azure.")[0].target, "two");
        assert_eq!(store.recent_actions(10, "Azure.").len(), 2);
        assert_eq!(store.list_audit_logs(1)[0].target, "three");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn region_is_optional_for_accounts_but_validated_when_supplied() {
        let input: AccountInput = serde_json::from_value(json!({
            "name": "Demo", "tenant": "tenant", "app_id": "app"
        }))
        .unwrap();
        assert_eq!(account_region(input.default_region, None).unwrap(), "");
        assert_eq!(account_region(None, Some("eastus")).unwrap(), "eastus");
        assert_eq!(
            account_region(Some("westus".into()), None).unwrap(),
            "westus"
        );
        assert!(account_region(Some("bad region".into()), None).is_err());
        assert!(region("").is_err());
    }

    #[test]
    fn encrypted_accounts_and_legacy_store() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = AppStore::init(dir.clone()).unwrap();
        let mut old = json!(crate::models::PersistedData::default());
        old.as_object_mut().unwrap().remove("azure_accounts");
        let legacy: crate::models::PersistedData = serde_json::from_value(old).unwrap();
        assert!(legacy.azure_accounts.is_empty());
        let value = StoredAzureAccount {
            account: AzureAccount {
                id: "sample".into(),
                name: "Test".into(),
                tenant: String::new(),
                app_id: String::new(),
                default_subscription: String::new(),
                subscriptions: vec![AzureSubscription {
                    id: "sub".into(),
                    name: "demo".into(),
                }],
                default_region: "eastus".into(),
                proxy_id: None,
            },
            secret: "example-secret".into(),
        };
        store
            .write_azure_account(None, Some(value.clone()))
            .unwrap();
        assert!(store.write_azure_account(None, Some(value)).is_err());
        let login = crate::models::AzureLogin {
            account_id: "sample".into(),
            subscription: "sub".into(),
            vm_id: "vm1".into(),
            username: "azureuser".into(),
            kind: "password".into(),
            secret: "vm-login-secret".into(),
        };
        store
            .save_azure_login("sample", "sub", "vm1", "/vm1", Some(login))
            .unwrap();
        assert!(!std::fs::read_to_string(dir.join("store.enc.json"))
            .unwrap()
            .contains("vm-login-secret"));
        assert!(!std::fs::read_to_string(dir.join("store.enc.json"))
            .unwrap()
            .contains("example-secret"));
        let store = AppStore::init(dir.clone()).unwrap();
        assert_eq!(
            store.azure_login("sample", "sub", "vm1").unwrap().secret,
            "vm-login-secret"
        );
        assert!(store.azure_login("sample", "other", "vm1").is_none());
        assert!(store.azure_login("other", "sub", "vm1").is_none());
        assert!(store.azure_login("sample", "sub", "replacement").is_none());
        assert!(!json!(store.azure_accounts())
            .to_string()
            .contains("example-secret"));
        assert_eq!(
            store.azure_account("sample").unwrap().secret,
            "example-secret"
        );
        let proxy = store
            .add_proxy(
                "demo".into(),
                "http".into(),
                "127.0.0.1".into(),
                8888,
                String::new(),
                String::new(),
                String::new(),
            )
            .unwrap();
        let mut edited = store.azure_account("sample").unwrap();
        edited.account.proxy_id = Some(proxy.id.clone());
        store
            .write_azure_account(Some("sample"), Some(edited))
            .unwrap();
        assert!(store.delete_proxy(&proxy.id).is_err());
        store.write_azure_account(Some("sample"), None).unwrap();
        assert!(store.azure_login("sample", "sub", "vm1").is_none());
        assert!(store.delete_proxy(&proxy.id).is_ok());
        assert!(store.azure_accounts().is_empty());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
