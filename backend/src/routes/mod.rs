pub mod accounts;
pub mod cloudfront;
pub mod cost_explorer;
pub mod ec2;
pub mod lightsail;
pub mod overview;
pub mod settings;
pub mod vpc;

use crate::auth::AuthConfig;
use crate::aws_sigv4::AwsClient;
use crate::error::AppError;
use crate::store::AppStore;
use axum::body::Body;
use axum::extract::State;
use axum::http::Request;
use axum::middleware::Next;
use axum::response::Response;
use axum::Json;
use serde_json::{json, Value};

tokio::task_local! {
    pub static REQUEST_ACCOUNT_ID: Option<String>;
}

/// Captures optional `X-AWS-Account-Id` header per request so each service page
/// (EC2 / Lightsail / CloudFront / VPC / Cost Explorer) can independently target
/// its own AWS account concurrently without mutating global state.
pub async fn account_scope_middleware(req: Request<Body>, next: Next) -> Response {
    let acc_id = req
        .headers()
        .get("x-aws-account-id")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    REQUEST_ACCOUNT_ID.scope(acc_id, next.run(req)).await
}

#[derive(Clone)]
pub struct AppState {
    pub store: AppStore,
    pub auth: AuthConfig,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub bind_addr: String,
}

impl AppState {
    pub fn aws_client(&self) -> Result<(String, AwsClient), AppError> {
        let requested_id = REQUEST_ACCOUNT_ID
            .try_with(|opt| opt.clone())
            .ok()
            .flatten();
        let (acc_id, creds) = if let Some(id) = requested_id {
            let c = self
                .store
                .get_credentials_by_id(&id)
                .map_err(|_| AppError::bad_request("当前选择的 AWS 账户不存在或已被删除，请重新选择账户"))?;
            (id, c)
        } else {
            self.store
                .get_active_credentials()
                .map_err(AppError::bad_request)?
        };
        let proxy = self.store.get_proxy();
        Ok((acc_id, AwsClient::new(creds, proxy)))
    }
}

pub async fn get_catalog(State(state): State<AppState>) -> Json<Value> {
    let default_region = state
        .store
        .get_active_credentials()
        .map(|(_, c)| c.default_region)
        .unwrap_or_else(|_| "ap-southeast-1".to_string());
    Json(json!({
        "default_region": default_region,
        "regions": crate::catalog::all_regions(),
        "os_list": crate::catalog::all_os(),
        "instance_types": crate::catalog::default_instance_types(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn make_test_state() -> (AppState, PathBuf, String, String) {
        let dir = std::env::temp_dir().join(format!("awspanel_test_{}", uuid::Uuid::new_v4()));
        let store = AppStore::init(dir.clone()).expect("init test store");
        let acc_a = store
            .add_account(
                "Account A".into(),
                "AKIAEXAMPLEAAAA1111".into(),
                "secretA".into(),
                None,
                "ap-southeast-1".into(),
                "primary".into(),
                true,
            )
            .expect("add account A");
        let acc_b = store
            .add_account(
                "Account B".into(),
                "AKIAEXAMPLEBBBB2222".into(),
                "secretB".into(),
                None,
                "us-east-1".into(),
                "secondary".into(),
                false,
            )
            .expect("add account B");
        let auth = AuthConfig::from_env([7u8; 32], None, 1).expect("init auth");
        let state = AppState {
            store,
            auth,
            started_at: chrono::Utc::now(),
            bind_addr: "127.0.0.1:0".into(),
        };
        (state, dir, acc_a.id, acc_b.id)
    }

    #[tokio::test]
    async fn test_request_account_scope_isolation() {
        let (state, dir, id_a, id_b) = make_test_state();

        // 1. No header -> falls back to default active account (A)
        let (resolved_default, _) = REQUEST_ACCOUNT_ID
            .scope(None, async { state.aws_client() })
            .await
            .expect("resolve default");
        assert_eq!(resolved_default, id_a);

        // 2. Concurrent requests targeting A and B remain strictly isolated
        let (res_a, res_b) = tokio::join!(
            REQUEST_ACCOUNT_ID.scope(Some(id_a.clone()), async {
                tokio::task::yield_now().await;
                state.aws_client()
            }),
            REQUEST_ACCOUNT_ID.scope(Some(id_b.clone()), async {
                tokio::task::yield_now().await;
                state.aws_client()
            })
        );
        assert_eq!(res_a.expect("resolve A").0, id_a);
        assert_eq!(res_b.expect("resolve B").0, id_b);

        // 3. Unknown account ID fails explicitly (never silently launches into wrong account)
        let res_unknown = REQUEST_ACCOUNT_ID
            .scope(Some("non-existent-id".into()), async { state.aws_client() })
            .await;
        assert!(res_unknown.is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }
}
