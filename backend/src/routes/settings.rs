use crate::aws_sigv4::build_http_client;
use crate::error::AppError;
use crate::models::{AuditLogEntry, ProxyConfig, SavedProxySummary};
use crate::routes::AppState;
use axum::extract::{Path, Query, State};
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
    let proxies_count = state.store.list_proxies().len();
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
        "network_mode": if proxies_count > 0 { "per_account_pool" } else { "direct" },
        "proxies_count": proxies_count,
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
    Ok(Json(saved))
}

async fn probe_aws_api_latency(cfg: &ProxyConfig) -> Option<u64> {
    let mut builder = reqwest::Client::builder()
        .user_agent("aws-sdk-rust/1.0 awspanel/0.1")
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(8))
        .connect_timeout(std::time::Duration::from_secs(6));
    if let Some(proxy_url) = cfg.effective_proxy_url() {
        let p = reqwest::Proxy::all(&proxy_url).ok()?;
        builder = builder.proxy(p);
    } else {
        builder = builder.no_proxy();
    }
    let client = builder.build().ok()?;
    let url = "https://sts.amazonaws.com/";
    // Warm up DNS + TCP/TLS (without following 302 redirect to aws.amazon.com)
    client.head(url).send().await.ok()?;
    // Measure clean single-hop AWS API HTTP RTT on the established connection
    let started = std::time::Instant::now();
    client.head(url).send().await.ok()?;
    Some(started.elapsed().as_millis() as u64)
}

async fn resolve_egress_geo(cfg: &ProxyConfig) -> Result<(String, String, String, String, String), AppError> {
    let client = build_http_client(cfg, 8)?;

    // 1. Primary: ipinfo.io/json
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
                    return Ok((
                        ip.to_string(),
                        v.get("country").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        v.get("region").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        v.get("city").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                        v.get("org").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                    ));
                }
            }
        }
    }

    // 2. Fallback 1: myip.ipip.net/json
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
                    return Ok((
                        ip.to_string(),
                        get_loc(0),
                        get_loc(1),
                        get_loc(2),
                        get_loc(4),
                    ));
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
                    return Ok((ip, String::new(), String::new(), String::new(), "AWS CheckIP".into()));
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
    Ok((
        v.get("ip").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        String::new(),
        String::new(),
        String::new(),
        String::new(),
    ))
}

pub async fn probe_egress_ip(cfg: &ProxyConfig) -> Result<Value, AppError> {
    let via_proxy = cfg.effective_proxy_url().is_some();
    let (geo_res, aws_latency_ms) = tokio::join!(resolve_egress_geo(cfg), probe_aws_api_latency(cfg));
    let (ip, country, region, city, org) = geo_res?;
    Ok(json!({
        "ip": ip,
        "country": country,
        "region": region,
        "city": city,
        "org": org,
        "mode": cfg.mode,
        "via_proxy": via_proxy,
        "latency_ms": aws_latency_ms,
        "aws_reachable": aws_latency_ms.is_some(),
        "aws_endpoint": "sts.amazonaws.com",
    }))
}

pub async fn check_ip(
    State(_state): State<AppState>,
    body: axum::body::Bytes,
) -> Result<Json<Value>, AppError> {
    let cfg = if body.is_empty() || body.iter().all(|b| b.is_ascii_whitespace()) {
        ProxyConfig::direct()
    } else {
        serde_json::from_slice::<ProxyConfig>(&body).unwrap_or_else(|_| ProxyConfig::direct())
    };
    let res = probe_egress_ip(&cfg).await?;
    Ok(Json(res))
}

// ============================================================================
// Multi-Proxy Pool CRUD & Egress Testing (Per-Account Isolation)
// ============================================================================

#[derive(Deserialize)]
pub struct CreateProxyReq {
    #[serde(default)]
    pub name: String,
    #[serde(default = "default_socks5")]
    pub proxy_type: String, // "socks5" | "http" | "https"
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
    #[serde(default)]
    pub note: String,
    /// Optional convenience link: `socks5://user:pass@host:port` or `host:port:user:pass`
    #[serde(default)]
    pub link: Option<String>,
}

fn default_socks5() -> String {
    "socks5".into()
}

#[derive(Deserialize)]
pub struct UpdateProxyReq {
    pub name: Option<String>,
    pub proxy_type: Option<String>,
    pub host: Option<String>,
    pub port: Option<u16>,
    pub username: Option<String>,
    pub password: Option<String>,
    #[serde(default)]
    pub clear_auth: bool,
    pub note: Option<String>,
}

fn normalize_proxy_type(raw: &str) -> Result<String, AppError> {
    match raw.trim().to_lowercase().as_str() {
        "" | "socks5" | "socks5h" => Ok("socks5".into()),
        "http" => Ok("http".into()),
        "https" => Ok("https".into()),
        other => Err(AppError::bad_request(format!(
            "不支持的代理协议类型: {other}（仅支持 socks5 / http / https）"
        ))),
    }
}

fn parse_proxy_link(raw: &str) -> Result<(String, String, u16, String, String), AppError> {
    let s = raw.trim();
    if s.is_empty() {
        return Err(AppError::bad_request("代理链接不能为空"));
    }
    if let Some((scheme_raw, rest)) = s.split_once("://") {
        let ptype = normalize_proxy_type(scheme_raw)?;
        let authority = rest.split('/').next().unwrap_or(rest);
        let (auth_part, hostport) = match authority.rsplit_once('@') {
            Some((a, hp)) => (Some(a), hp),
            None => (None, authority),
        };
        let (host, port_str) = hostport
            .rsplit_once(':')
            .ok_or_else(|| AppError::bad_request("代理链接缺少端口（格式示例：socks5://user:pass@host:port）"))?;
        let port = port_str
            .parse::<u16>()
            .map_err(|_| AppError::bad_request("代理端口无效"))?;
        let (user, pass) = match auth_part {
            Some(a) => match a.split_once(':') {
                Some((u, p)) => (
                    percent_encoding::percent_decode_str(u).decode_utf8_lossy().into_owned(),
                    percent_encoding::percent_decode_str(p).decode_utf8_lossy().into_owned(),
                ),
                None => (
                    percent_encoding::percent_decode_str(a).decode_utf8_lossy().into_owned(),
                    String::new(),
                ),
            },
            None => (String::new(), String::new()),
        };
        return Ok((ptype, host.trim().to_string(), port, user, pass));
    }

    // Fallback shorthand: host:port or host:port:user:pass
    let parts: Vec<&str> = s.split(':').collect();
    if parts.len() == 2 {
        let port = parts[1]
            .trim()
            .parse::<u16>()
            .map_err(|_| AppError::bad_request("代理端口无效"))?;
        return Ok(("socks5".into(), parts[0].trim().to_string(), port, String::new(), String::new()));
    }
    if parts.len() == 4 {
        let port = parts[1]
            .trim()
            .parse::<u16>()
            .map_err(|_| AppError::bad_request("代理端口无效"))?;
        return Ok((
            "socks5".into(),
            parts[0].trim().to_string(),
            port,
            parts[2].trim().to_string(),
            parts[3].trim().to_string(),
        ));
    }
    Err(AppError::bad_request(
        "无法识别代理链接格式，支持 socks5://user:pass@host:port 或 host:port:user:pass",
    ))
}

pub async fn list_proxies(State(state): State<AppState>) -> Json<Value> {
    let proxies: Vec<SavedProxySummary> = state.store.list_proxies();
    Json(json!({ "proxies": proxies }))
}

pub async fn add_proxy(
    State(state): State<AppState>,
    Json(req): Json<CreateProxyReq>,
) -> Result<Json<SavedProxySummary>, AppError> {
    let (ptype, host, port, username, password) = if let Some(link) = req
        .link
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        parse_proxy_link(link)?
    } else {
        let ptype = normalize_proxy_type(&req.proxy_type)?;
        (
            ptype,
            req.host.trim().to_string(),
            req.port,
            req.username.trim().to_string(),
            req.password,
        )
    };

    if host.is_empty() || port == 0 {
        return Err(AppError::bad_request("代理主机地址与端口不能为空"));
    }

    let name = if req.name.trim().is_empty() {
        format!("{} · {host}:{port}", ptype.to_uppercase())
    } else {
        req.name.trim().to_string()
    };

    // Validate URL syntax with reqwest before persisting
    let test_cfg = ProxyConfig {
        mode: crate::models::NetworkMode::Proxy,
        input_mode: "manual".into(),
        link: String::new(),
        proxy_type: ptype.clone(),
        host: host.clone(),
        port: port.to_string(),
        username: username.clone(),
        password: password.clone(),
        remember: true,
    };
    if let Some(url) = test_cfg.effective_proxy_url() {
        reqwest::Proxy::all(&url)
            .map_err(|e| AppError::bad_request(format!("代理格式无效: {e}")))?;
    }

    let saved = state
        .store
        .add_proxy(name.clone(), ptype, host.clone(), port, username, password, req.note.trim().to_string())
        .map_err(AppError::internal)?;

    state.store.record_audit(
        "settings:proxy_add",
        "-",
        &name,
        format!("新增代理节点 {host}:{port}"),
        true,
    );
    Ok(Json(saved))
}

pub async fn update_proxy(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateProxyReq>,
) -> Result<Json<SavedProxySummary>, AppError> {
    let ptype = match req.proxy_type {
        Some(raw) => Some(normalize_proxy_type(&raw)?),
        None => None,
    };
    if let Some(port) = req.port {
        if port == 0 {
            return Err(AppError::bad_request("代理端口必须在 1-65535 之间"));
        }
    }
    let updated = state
        .store
        .update_proxy(
            &id,
            req.name,
            ptype,
            req.host,
            req.port,
            req.username,
            req.password,
            req.clear_auth,
            req.note,
        )
        .map_err(AppError::bad_request)?;

    state.store.record_audit(
        "settings:proxy_edit",
        "-",
        &updated.name,
        format!("更新代理节点 {}:{}", updated.host, updated.port),
        true,
    );
    Ok(Json(updated))
}

pub async fn delete_proxy(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    state
        .store
        .delete_proxy(&id)
        .map_err(AppError::bad_request)?;
    state
        .store
        .record_audit("settings:proxy_delete", "-", &id, "删除代理节点", true);
    Ok(Json(json!({ "ok": true })))
}

pub async fn test_proxy(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let saved = state
        .store
        .get_proxy_by_id(&id)
        .ok_or_else(|| AppError::not_found("代理节点不存在"))?;
    let cfg = saved.to_proxy_config();
    let res = probe_egress_ip(&cfg).await?;
    Ok(Json(res))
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
