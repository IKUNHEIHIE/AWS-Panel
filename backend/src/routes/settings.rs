use crate::aws_sigv4::build_http_client;
use crate::error::AppError;
use crate::models::{AuditLogEntry, ProxyConfig};
use crate::routes::AppState;
use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub struct AuditQuery {
    #[serde(default = "default_audit_limit")]
    pub limit: usize,
}

fn default_audit_limit() -> usize {
    100
}

pub async fn list_audit_logs(
    State(state): State<AppState>,
    Query(q): Query<AuditQuery>,
) -> Json<Vec<AuditLogEntry>> {
    Json(state.store.list_audit_logs(q.limit.clamp(1, 500)))
}

pub async fn clear_audit_logs(State(state): State<AppState>) -> Result<Json<Value>, AppError> {
    state.store.clear_audit_logs().map_err(AppError::internal)?;
    Ok(Json(json!({ "ok": true })))
}

pub async fn get_system_info(State(state): State<AppState>) -> Json<Value> {
    let now = chrono::Utc::now();
    let uptime_seconds = (now - state.started_at).num_seconds().max(0);
    let proxy = state.store.get_proxy();
    let totp_enabled = state
        .store
        .get_totp()
        .map(|t| t.enabled)
        .unwrap_or(false);
    Json(json!({
        "version": env!("CARGO_PKG_VERSION"),
        "started_at": state.started_at.to_rfc3339(),
        "uptime_seconds": uptime_seconds,
        "bind_addr": state.bind_addr,
        "auth_enabled": state.auth.enabled,
        "totp_enabled": totp_enabled,
        "admin_username": state.auth.username,
        "session_version": state.auth.current_session_version(),
        "network_mode": proxy.mode,
        "counts": state.store.stats(),
    }))
}

pub async fn export_backup(State(state): State<AppState>) -> Result<Json<Value>, AppError> {
    let ciphertext = state
        .store
        .export_encrypted_backup()
        .map_err(AppError::internal)?;
    state.store.record_audit(
        "settings:export_backup",
        "-",
        "store.enc.json",
        "导出 AES-256-GCM 加密配置备份",
        true,
    );
    Ok(Json(json!({
        "format": "awspanel-encrypted-store-v1",
        "exported_at": chrono::Utc::now().to_rfc3339(),
        "cipher": "AES-256-GCM",
        "note": "该备份使用服务端 data/master.key 加密，恢复时将 payload 写入 data/store.enc.json 并保留原 master.key 即可。",
        "payload": ciphertext,
    })))
}

pub async fn get_network_settings(State(state): State<AppState>) -> Json<ProxyConfig> {
    Json(state.store.get_proxy())
}

pub async fn update_network_settings(
    State(state): State<AppState>,
    Json(cfg): Json<ProxyConfig>,
) -> Result<Json<ProxyConfig>, AppError> {
    if let Some(url) = cfg.effective_proxy_url() {
        reqwest::Proxy::all(&url)
            .map_err(|e| AppError::bad_request(format!("代理格式无效 ({url}): {e}")))?;
    }
    let saved = state.store.set_proxy(cfg).map_err(AppError::internal)?;
    state.store.record_audit(
        "settings:network",
        "-",
        format!("{:?}", saved.mode),
        if saved.effective_proxy_url().is_some() {
            "启用自定义代理模式"
        } else {
            "切换为后端直连模式"
        },
        true,
    );
    Ok(Json(saved))
}

pub async fn check_ip(
    State(state): State<AppState>,
    body: Option<Json<ProxyConfig>>,
) -> Result<Json<Value>, AppError> {
    let cfg = body.map(|b| b.0).unwrap_or_else(|| state.store.get_proxy());
    let client = build_http_client(&cfg, 8)?;
    let via_proxy = cfg.effective_proxy_url().is_some();

    // 1. Primary: ipinfo.io/json (global + China direct with User-Agent)
    if let Ok(resp) = client
        .get("https://ipinfo.io/json")
        .header("user-agent", "curl/8.0")
        .header("accept", "application/json")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                let ip = v.get("ip").and_then(|x| x.as_str()).unwrap_or("");
                if !ip.is_empty() {
                    return Ok(Json(json!({
                        "ip": ip,
                        "country": v.get("country").and_then(|x| x.as_str()).unwrap_or(""),
                        "region": v.get("region").and_then(|x| x.as_str()).unwrap_or(""),
                        "city": v.get("city").and_then(|x| x.as_str()).unwrap_or(""),
                        "org": v.get("org").and_then(|x| x.as_str()).unwrap_or(""),
                        "mode": cfg.mode,
                        "via_proxy": via_proxy,
                    })));
                }
            }
        }
    }

    // 2. Fallback 1: myip.ipip.net/json (fast & reliable in mainland China)
    if let Ok(resp) = client
        .get("https://myip.ipip.net/json")
        .header("user-agent", "curl/8.0")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(v) = resp.json::<Value>().await {
                let ip = v.pointer("/data/ip").and_then(|x| x.as_str()).unwrap_or("");
                if !ip.is_empty() {
                    let loc = v
                        .pointer("/data/location")
                        .and_then(|x| x.as_array())
                        .cloned()
                        .unwrap_or_default();
                    let get_loc = |idx: usize| -> String {
                        loc.get(idx)
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string()
                    };
                    return Ok(Json(json!({
                        "ip": ip,
                        "country": get_loc(0),
                        "region": get_loc(1),
                        "city": get_loc(2),
                        "org": get_loc(4),
                        "mode": cfg.mode,
                        "via_proxy": via_proxy,
                    })));
                }
            }
        }
    }

    // 3. Fallback 2: AWS official checkip endpoint
    if let Ok(resp) = client
        .get("https://checkip.amazonaws.com/")
        .header("user-agent", "curl/8.0")
        .send()
        .await
    {
        if resp.status().is_success() {
            if let Ok(text) = resp.text().await {
                let ip = text.trim().to_string();
                if !ip.is_empty() {
                    return Ok(Json(json!({
                        "ip": ip,
                        "country": "",
                        "region": "",
                        "city": "",
                        "org": "AWS CheckIP",
                        "mode": cfg.mode,
                        "via_proxy": via_proxy,
                    })));
                }
            }
        }
    }

    // 4. Fallback 3: ipify.org
    let resp = client
        .get("https://api.ipify.org?format=json")
        .header("user-agent", "curl/8.0")
        .send()
        .await
        .map_err(|e| AppError::aws(502, "CHECK_IP_FAILED", format!("检查出站 IP 失败: {e}")))?;
    let v = resp
        .json::<Value>()
        .await
        .map_err(|e| AppError::internal(format!("解析 IP 响应失败: {e}")))?;
    Ok(Json(json!({
        "ip": v.get("ip").and_then(|x| x.as_str()).unwrap_or(""),
        "country": "",
        "region": "",
        "city": "",
        "org": "",
        "mode": cfg.mode,
        "via_proxy": via_proxy,
    })))
}

#[derive(Deserialize)]
pub struct FavoriteRegionsReq {
    pub regions: Vec<String>,
}

pub async fn get_favorite_regions(State(state): State<AppState>) -> Json<Value> {
    Json(json!({ "regions": state.store.get_favorite_regions() }))
}

pub async fn set_favorite_regions(
    State(state): State<AppState>,
    Json(req): Json<FavoriteRegionsReq>,
) -> Result<Json<Value>, AppError> {
    let saved = state
        .store
        .set_favorite_regions(req.regions)
        .map_err(AppError::internal)?;
    Ok(Json(json!({ "regions": saved })))
}

#[derive(Deserialize)]
pub struct UpdateFavoritesReq {
    pub kind: String,
    pub items: Vec<String>,
}

pub async fn get_favorites(State(state): State<AppState>) -> Json<Value> {
    Json(state.store.get_all_favorites())
}

pub async fn set_favorites(
    State(state): State<AppState>,
    Json(req): Json<UpdateFavoritesReq>,
) -> Result<Json<Value>, AppError> {
    let saved = state
        .store
        .set_favorites_by_kind(req.kind.trim(), req.items)
        .map_err(AppError::bad_request)?;
    Ok(Json(json!({
        "kind": req.kind,
        "items": saved,
    })))
}
