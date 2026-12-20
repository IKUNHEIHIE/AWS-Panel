use crate::error::AppError;
use crate::routes::AppState;
use axum::body::Body;
use axum::extract::State;
use axum::http::header::{COOKIE, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};

type HmacSha256 = Hmac<Sha256>;
const COOKIE_NAME: &str = "awspanel_session";
const SESSION_TTL_SECS: i64 = 7 * 24 * 3600;

#[derive(Clone)]
pub struct AuthConfig {
    pub enabled: bool,
    pub username: String,
    password_hash: Arc<RwLock<[u8; 32]>>,
    session_version: Arc<AtomicU64>,
    signing_key: [u8; 32],
    recent_failures: Arc<Mutex<VecDeque<i64>>>,
}

impl AuthConfig {
    pub fn from_env(
        master_key: [u8; 32],
        persisted_hash_hex: Option<String>,
        session_version: u64,
    ) -> Result<Self, String> {
        let username = std::env::var("ADMIN_USERNAME")
            .unwrap_or_else(|_| "admin".to_string())
            .trim()
            .to_string();
        let password = std::env::var("ADMIN_PASSWORD")
            .unwrap_or_default()
            .trim()
            .to_string();
        let require_auth = std::env::var("REQUIRE_AUTH")
            .map(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);

        let persisted_hash = persisted_hash_hex.and_then(|h| {
            let bytes = hex::decode(h.trim()).ok()?;
            if bytes.len() == 32 {
                let mut arr = [0u8; 32];
                arr.copy_from_slice(&bytes);
                Some(arr)
            } else {
                None
            }
        });

        let enabled = persisted_hash.is_some() || !password.is_empty();
        if require_auth && !enabled {
            return Err(
                "REQUIRE_AUTH=true 但未配置 ADMIN_PASSWORD，请先在 .env 中设置管理员密码".into(),
            );
        }

        let password_hash = persisted_hash.unwrap_or_else(|| sha256_bytes(password.as_bytes()));

        let mut mac = HmacSha256::new_from_slice(&master_key).expect("hmac");
        mac.update(b"awspanel-session-signing-key-v1");
        let derived = mac.finalize().into_bytes();
        let mut signing_key = [0u8; 32];
        signing_key.copy_from_slice(&derived);

        Ok(Self {
            enabled,
            username,
            password_hash: Arc::new(RwLock::new(password_hash)),
            session_version: Arc::new(AtomicU64::new(session_version.max(1))),
            signing_key,
            recent_failures: Arc::new(Mutex::new(VecDeque::new())),
        })
    }

    pub fn current_session_version(&self) -> u64 {
        self.session_version.load(Ordering::Relaxed)
    }

    pub fn set_session_version(&self, ver: u64) {
        self.session_version.store(ver.max(1), Ordering::Relaxed);
    }

    pub fn verify_credentials(&self, username: &str, password: &str) -> Result<bool, AppError> {
        let now = Utc::now().timestamp();
        {
            let mut q = self.recent_failures.lock().unwrap();
            while q.front().map(|&t| now - t > 60).unwrap_or(false) {
                q.pop_front();
            }
            if q.len() >= 10 {
                return Err(AppError {
                    status: StatusCode::TOO_MANY_REQUESTS,
                    code: "TOO_MANY_ATTEMPTS".into(),
                    message: "登录尝试过于频繁，请 1 分钟后再试".into(),
                });
            }
        }

        let candidate_hash = sha256_bytes(password.as_bytes());
        let expected_hash = *self.password_hash.read().unwrap();
        let user_ok = constant_time_eq(self.username.as_bytes(), username.trim().as_bytes());
        let pass_ok = constant_time_eq(&expected_hash, &candidate_hash);
        if user_ok && pass_ok {
            return Ok(true);
        }

        let mut q = self.recent_failures.lock().unwrap();
        q.push_back(now);
        Ok(false)
    }

    pub fn update_password(&self, new_password: &str) -> String {
        let new_hash = sha256_bytes(new_password.as_bytes());
        *self.password_hash.write().unwrap() = new_hash;
        hex::encode(new_hash)
    }

    pub fn issue_token(&self) -> String {
        let exp = Utc::now().timestamp() + SESSION_TTL_SECS;
        let ver = self.current_session_version();
        let payload = format!("{}|{}|{}", self.username, exp, ver);
        let payload_b64 = URL_SAFE_NO_PAD.encode(payload.as_bytes());
        let sig = self.sign(&payload_b64);
        format!("{payload_b64}.{sig}")
    }

    pub fn verify_token(&self, token: &str) -> Option<String> {
        let (payload_b64, sig_hex) = token.split_once('.')?;
        let expected_sig = self.sign(payload_b64);
        if !constant_time_eq(expected_sig.as_bytes(), sig_hex.as_bytes()) {
            return None;
        }
        let raw = URL_SAFE_NO_PAD.decode(payload_b64).ok()?;
        let payload = String::from_utf8(raw).ok()?;
        let parts: Vec<&str> = payload.split('|').collect();
        if parts.len() < 2 {
            return None;
        }
        let user = parts[0];
        let exp: i64 = parts[1].parse().ok()?;
        let ver: u64 = parts.get(2).and_then(|s| s.parse().ok()).unwrap_or(1);
        if Utc::now().timestamp() > exp {
            return None;
        }
        if user != self.username || ver != self.current_session_version() {
            return None;
        }
        Some(user.to_string())
    }

    fn sign(&self, data: &str) -> String {
        let mut mac = HmacSha256::new_from_slice(&self.signing_key).expect("hmac");
        mac.update(data.as_bytes());
        hex::encode(mac.finalize().into_bytes())
    }
}

fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(input);
    let out = h.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_session_cookie(headers: &HeaderMap) -> Option<String> {
    let cookie_str = headers.get(COOKIE)?.to_str().ok()?;
    for part in cookie_str.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == COOKIE_NAME {
                return Some(v.trim().to_string());
            }
        }
    }
    None
}

fn is_https_request(headers: &HeaderMap) -> bool {
    headers
        .get("x-forwarded-proto")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.eq_ignore_ascii_case("https"))
        .unwrap_or(false)
}

pub async fn auth_status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Json<serde_json::Value> {
    if !state.auth.enabled {
        return Json(json!({
            "auth_enabled": false,
            "authenticated": true,
            "username": state.auth.username,
        }));
    }
    let user = extract_session_cookie(&headers).and_then(|t| state.auth.verify_token(&t));
    Json(json!({
        "auth_enabled": true,
        "authenticated": user.is_some(),
        "username": user,
    }))
}

#[derive(Deserialize)]
pub struct LoginReq {
    pub username: String,
    pub password: String,
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LoginReq>,
) -> Result<Response, AppError> {
    if !state.auth.enabled {
        return Ok(Json(json!({ "ok": true, "username": state.auth.username })).into_response());
    }
    let ok = state
        .auth
        .verify_credentials(&req.username, &req.password)?;
    if !ok {
        state.store.record_audit("auth:login", "-", req.username, "登录失败（密码错误）", false);
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "管理员账号或密码错误".into(),
        });
    }

    state.store.record_audit("auth:login", "-", &state.auth.username, "管理员登录成功", true);
    let token = state.auth.issue_token();
    let secure_attr = if is_https_request(&headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    );
    let mut resp = Json(json!({
        "ok": true,
        "username": state.auth.username,
    }))
    .into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

#[derive(Deserialize)]
pub struct ChangePasswordReq {
    pub current_password: String,
    pub new_password: String,
}

pub async fn change_password(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<ChangePasswordReq>,
) -> Result<Response, AppError> {
    if !state.auth.enabled {
        return Err(AppError::bad_request("当前未启用管理员认证模式"));
    }
    if req.new_password.trim().len() < 8 {
        return Err(AppError::bad_request("新密码长度不能少于 8 位"));
    }
    let ok = state
        .auth
        .verify_credentials(&state.auth.username, &req.current_password)?;
    if !ok {
        state.store.record_audit("auth:change_password", "-", &state.auth.username, "原密码验证失败", false);
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "当前密码不正确".into(),
        });
    }

    let hash_hex = state.auth.update_password(req.new_password.trim());
    state
        .store
        .set_admin_password_hash_hex(hash_hex)
        .map_err(AppError::internal)?;
    let new_ver = state
        .store
        .bump_session_version()
        .map_err(AppError::internal)?;
    state.auth.set_session_version(new_ver);
    state.store.record_audit(
        "auth:change_password",
        "-",
        &state.auth.username,
        format!("管理员密码已更新，旧会话全部失效 (session v{new_ver})"),
        true,
    );

    let token = state.auth.issue_token();
    let secure_attr = if is_https_request(&headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    );
    let mut resp = Json(json!({ "ok": true, "session_version": new_ver })).into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

pub async fn revoke_other_sessions(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    if !state.auth.enabled {
        return Err(AppError::bad_request("当前未启用管理员认证模式"));
    }
    let new_ver = state
        .store
        .bump_session_version()
        .map_err(AppError::internal)?;
    state.auth.set_session_version(new_ver);
    state.store.record_audit(
        "auth:revoke_sessions",
        "-",
        &state.auth.username,
        format!("已强制下线其他所有设备会话 (session v{new_ver})"),
        true,
    );

    let token = state.auth.issue_token();
    let secure_attr = if is_https_request(&headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    );
    let mut resp = Json(json!({ "ok": true, "session_version": new_ver })).into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

pub async fn logout(headers: HeaderMap) -> Response {
    let secure_attr = if is_https_request(&headers) {
        "; Secure"
    } else {
        ""
    };
    let cookie = format!("{COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0{secure_attr}");
    let mut resp = Json(json!({ "ok": true })).into_response();
    if let Ok(hv) = HeaderValue::from_str(&cookie) {
        resp.headers_mut().insert(SET_COOKIE, hv);
    }
    resp
}

pub async fn require_auth(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    if !state.auth.enabled {
        return next.run(req).await;
    }
    let valid = extract_session_cookie(req.headers())
        .and_then(|t| state.auth.verify_token(&t))
        .is_some();
    if !valid {
        return AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "UNAUTHORIZED".into(),
            message: "请先登录管理员账号".into(),
        }
        .into_response();
    }
    next.run(req).await
}
