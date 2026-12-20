pub mod accounts;
pub mod cloudfront;
pub mod cost_explorer;
pub mod ec2;
pub mod lightsail;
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
