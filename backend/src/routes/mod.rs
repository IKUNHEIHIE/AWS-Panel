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
use axum::extract::State;
use axum::Json;
use serde_json::{json, Value};

#[derive(Clone)]
pub struct AppState {
    pub store: AppStore,
    pub auth: AuthConfig,
    pub started_at: chrono::DateTime<chrono::Utc>,
    pub bind_addr: String,
}

impl AppState {
    pub fn aws_client(&self) -> Result<(String, AwsClient), AppError> {
        let (acc_id, creds) = self
            .store
            .get_active_credentials()
            .map_err(AppError::bad_request)?;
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
