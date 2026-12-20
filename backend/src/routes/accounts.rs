use crate::aws_sigv4::{xml_descendant_text, AwsClient};
use crate::error::AppError;
use crate::models::{AccountSummary, AwsCredentials};
use crate::routes::AppState;
use axum::extract::{Path, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub struct CreateAccountReq {
    pub name: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub default_region: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default = "default_true")]
    pub activate: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
pub struct UpdateAccountReq {
    pub name: Option<String>,
    pub default_region: Option<String>,
    pub note: Option<String>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub session_token: Option<String>,
    #[serde(default)]
    pub clear_session_token: bool,
}

#[derive(Deserialize)]
pub struct TempAccountReq {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub default_region: Option<String>,
    #[serde(default)]
    pub note: String,
}

pub async fn list_accounts(State(state): State<AppState>) -> Json<Vec<AccountSummary>> {
    Json(state.store.list_accounts())
}

pub async fn add_account(
    State(state): State<AppState>,
    Json(req): Json<CreateAccountReq>,
) -> Result<Json<AccountSummary>, AppError> {
    if req.name.trim().is_empty()
        || req.access_key_id.trim().is_empty()
        || req.secret_access_key.trim().is_empty()
    {
        return Err(AppError::bad_request(
            "账户名称、Access Key ID 和 Secret Access Key 均为必填项",
        ));
    }
    let summary = state
        .store
        .add_account(
            req.name.trim().to_string(),
            req.access_key_id.trim().to_string(),
            req.secret_access_key.trim().to_string(),
            req.session_token
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty()),
            req.default_region
                .unwrap_or_else(|| "ap-southeast-1".to_string()),
            req.note.trim().to_string(),
            req.activate,
        )
        .map_err(AppError::internal)?;
    state.store.record_audit("accounts:add", &summary.default_region, &summary.name, "新增加密保存账户", true);
    Ok(Json(summary))
}

pub async fn set_temp_account(
    State(state): State<AppState>,
    Json(req): Json<TempAccountReq>,
) -> Result<Json<AccountSummary>, AppError> {
    if req.access_key_id.trim().is_empty() || req.secret_access_key.trim().is_empty() {
        return Err(AppError::bad_request(
            "Access Key ID 和 Secret Access Key 均为必填项",
        ));
    }
    let summary = state.store.set_temp_account(
        req.access_key_id.trim().to_string(),
        req.secret_access_key.trim().to_string(),
        req.session_token
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty()),
        req.default_region
            .unwrap_or_else(|| "ap-southeast-1".to_string()),
        req.note.trim().to_string(),
    );
    state.store.record_audit("accounts:temp", &summary.default_region, &summary.name, "启用临时账户", true);
    Ok(Json(summary))
}

pub async fn activate_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    state
        .store
        .activate_account(&id)
        .map_err(AppError::not_found)?;
    Ok(Json(json!({ "ok": true, "active_id": id })))
}

pub async fn update_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateAccountReq>,
) -> Result<Json<AccountSummary>, AppError> {
    let summary = state
        .store
        .update_account(
            &id,
            req.name,
            req.default_region,
            req.note,
            req.access_key_id,
            req.secret_access_key,
            req.session_token,
            req.clear_session_token,
        )
        .map_err(AppError::bad_request)?;
    state.store.record_audit(
        "accounts:edit",
        &summary.default_region,
        &summary.name,
        "更新账户信息或备注",
        true,
    );
    Ok(Json(summary))
}

pub async fn delete_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    state
        .store
        .delete_account(&id)
        .map_err(AppError::bad_request)?;
    state.store.record_audit("accounts:delete", "-", &id, "删除已保存账户", true);
    Ok(Json(json!({ "ok": true })))
}

pub async fn verify_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let creds: AwsCredentials = state
        .store
        .get_credentials_by_id(&id)
        .map_err(AppError::not_found)?;
    let proxy = state.store.get_proxy();
    let client = AwsClient::new(creds, proxy);

    let xml = client
        .query_xml(
            "sts",
            "us-east-1",
            "sts.amazonaws.com",
            "2011-06-15",
            "GetCallerIdentity",
            &[],
        )
        .await?;

    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("解析 STS 响应失败: {e}")))?;
    let root = doc.root_element();
    let account = xml_descendant_text(root, "Account").unwrap_or_default();
    let arn = xml_descendant_text(root, "Arn").unwrap_or_default();
    let user_id = xml_descendant_text(root, "UserId").unwrap_or_default();

    state
        .store
        .update_account_identity(&id, account.clone(), arn.clone());

    Ok(Json(json!({
        "ok": true,
        "account_id": account,
        "arn": arn,
        "user_id": user_id,
    })))
}
