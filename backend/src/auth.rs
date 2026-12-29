use crate::error::AppError;
use crate::models::TotpConfig;
use crate::routes::AppState;
use crate::store::SessionChange;
use crate::totp;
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
use std::sync::{Arc, Mutex, RwLock};

type HmacSha256 = Hmac<Sha256>;
const COOKIE_NAME: &str = "awspanel_session";
const SESSION_TTL_SECS: i64 = 7 * 24 * 3600;

#[derive(Clone)]
pub struct AuthConfig {
    pub enabled: bool,
    pub username: String,
    pub env_disable_2fa: bool,
    password_hash: Arc<RwLock<[u8; 32]>>,
    signing_key: [u8; 32],
    recent_failures: Arc<Mutex<VecDeque<i64>>>,
    // Serialize login and security changes. No guard is held over an await point.
    changes: Arc<Mutex<()>>,
    pending_totp_secret: Arc<RwLock<Option<(String, String)>>>,
    last_used_totp_step: Arc<Mutex<Option<u64>>>,
}

impl AuthConfig {
    pub fn from_env(
        master_key: [u8; 32],
        persisted_hash_hex: Option<String>,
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

        let persisted_hash = persisted_hash_hex
            .map(|h| {
                let mut bytes = [0u8; 32];
                hex::decode_to_slice(h.trim(), &mut bytes)
                    .map_err(|_| "invalid stored administrator credentials")?;
                Ok::<_, String>(bytes)
            })
            .transpose()?;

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

        let env_disable_2fa = std::env::var("DISABLE_2FA")
            .map(|v| matches!(v.trim().to_lowercase().as_str(), "1" | "true" | "yes"))
            .unwrap_or(false);

        Ok(Self {
            enabled,
            username,
            env_disable_2fa,
            password_hash: Arc::new(RwLock::new(password_hash)),
            signing_key,
            recent_failures: Arc::new(Mutex::new(VecDeque::new())),
            changes: Arc::new(Mutex::new(())),
            pending_totp_secret: Arc::new(RwLock::new(None)),
            last_used_totp_step: Arc::new(Mutex::new(None)),
        })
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

    pub fn record_failure(&self) {
        let now = Utc::now().timestamp();
        let mut q = self.recent_failures.lock().unwrap();
        q.push_back(now);
    }

    fn clear_pending(&self) {
        *self.pending_totp_secret.write().unwrap() = None;
    }

    pub fn verify_and_mark_totp(&self, secret_base32: &str, code: &str) -> bool {
        let now = Utc::now().timestamp();
        let mut guard = self.last_used_totp_step.lock().unwrap();
        if let Some(step) = totp::verify_totp_code(secret_base32, code, now, *guard) {
            *guard = Some(step);
            return true;
        }
        false
    }

    fn issue_token(&self, ver: u64) -> String {
        let exp = Utc::now().timestamp() + SESSION_TTL_SECS;
        // Two devices can sign in during the same second. Give them independent logouts.
        let payload = format!("{}|{}|{}|{}", self.username, exp, ver, uuid::Uuid::new_v4());
        let payload_b64 = URL_SAFE_NO_PAD.encode(payload.as_bytes());
        let sig = self.sign(&payload_b64);
        format!("{payload_b64}.{sig}")
    }

    fn verify_token(&self, token: &str) -> Option<(u64, i64)> {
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
        if user != self.username {
            return None;
        }
        Some((ver, exp))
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

fn session(state: &AppState, headers: &HeaderMap) -> Option<(String, i64)> {
    let token = extract_session_cookie(headers)?;
    let (version, expiry) = state.auth.verify_token(&token)?;
    let id = hex::encode(sha256_bytes(token.as_bytes()));
    state
        .store
        .session_valid(version, &id)
        .then_some((id, expiry))
}

fn unauthorized() -> AppError {
    AppError {
        status: StatusCode::UNAUTHORIZED,
        code: "UNAUTHORIZED".into(),
        message: "请先登录管理员账号".into(),
    }
}

// Recheck the session after acquiring the lock, in case a concurrent request
// changed credentials or signed out while this request was reading its body.
fn admin_change<'a>(
    state: &'a AppState,
    headers: &HeaderMap,
) -> Result<(std::sync::MutexGuard<'a, ()>, String), AppError> {
    let guard = state.auth.changes.lock().unwrap();
    let (id, _) = session(state, headers).ok_or_else(unauthorized)?;
    Ok((guard, id))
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
    let user = session(&state, &headers).map(|_| &state.auth.username);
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
    #[serde(default)]
    pub totp_code: Option<String>,
}

fn build_session_cookie(token: &str, headers: &HeaderMap) -> String {
    let secure_attr = if is_https_request(headers) {
        "; Secure"
    } else {
        ""
    };
    format!(
        "{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Lax; Max-Age={SESSION_TTL_SECS}{secure_attr}"
    )
}

pub async fn login(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<LoginReq>,
) -> Result<Response, AppError> {
    if !state.auth.enabled {
        return Ok(Json(json!({ "ok": true, "username": state.auth.username })).into_response());
    }
    let _guard = state.auth.changes.lock().unwrap();
    let ok = state
        .auth
        .verify_credentials(&req.username, &req.password)?;
    if !ok {
        state
            .store
            .record_audit("auth:login", "-", "-", "登录失败（密码错误）", false);
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "管理员账号或密码错误".into(),
        });
    }

    let mut used_recovery_code = false;
    let mut remaining_recovery_codes: Option<usize> = None;

    if !state.auth.env_disable_2fa {
        if let Some(totp_cfg) = state.store.get_totp().filter(|t| t.enabled) {
            let raw_code = req.totp_code.as_deref().unwrap_or("").trim();
            if raw_code.is_empty() {
                return Ok(Json(json!({
                    "ok": false,
                    "requires_2fa": true,
                }))
                .into_response());
            }

            let totp_ok = state
                .auth
                .verify_and_mark_totp(&totp_cfg.secret_base32, raw_code);
            if !totp_ok {
                let rec_hash = totp::hash_recovery_code(raw_code);
                match state
                    .store
                    .consume_recovery_code(&rec_hash)
                    .map_err(AppError::internal)?
                {
                    Some(rem) => {
                        used_recovery_code = true;
                        remaining_recovery_codes = Some(rem);
                    }
                    None => {
                        state.auth.record_failure();
                        state.store.record_audit(
                            "auth:login",
                            "-",
                            &state.auth.username,
                            "登录失败（2FA 验证码错误）",
                            false,
                        );
                        return Err(AppError {
                            status: StatusCode::UNAUTHORIZED,
                            code: "INVALID_2FA_CODE".into(),
                            message: "两步验证码或恢复码不正确，请重试".into(),
                        });
                    }
                }
            }
        }
    }

    state.store.record_audit(
        "auth:login",
        "-",
        &state.auth.username,
        if used_recovery_code {
            format!(
                "管理员通过 2FA 恢复码登录成功（剩余 {} 个恢复码）",
                remaining_recovery_codes.unwrap_or(0)
            )
        } else {
            "管理员登录成功".to_string()
        },
        true,
    );
    let token = state.auth.issue_token(state.store.get_session_version());
    let cookie = build_session_cookie(&token, &headers);
    let mut resp = Json(json!({
        "ok": true,
        "username": state.auth.username,
        "used_recovery_code": used_recovery_code,
        "remaining_recovery_codes": remaining_recovery_codes,
    }))
    .into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

#[derive(Deserialize)]
pub struct TwoFaConfirmReq {
    pub current_password: String,
    pub code: String,
}

pub async fn totp_status(State(state): State<AppState>) -> Json<serde_json::Value> {
    let cfg = state.store.get_totp();
    let enabled = cfg.as_ref().map(|c| c.enabled).unwrap_or(false);
    Json(json!({
        "auth_enabled": state.auth.enabled,
        "enabled": enabled,
        "enabled_at": cfg.as_ref().and_then(|c| c.enabled_at.clone()),
        "remaining_recovery_codes": cfg.as_ref().map(|c| c.recovery_code_hashes.len()).unwrap_or(0),
        "env_bypass": state.auth.env_disable_2fa,
    }))
}

pub async fn totp_setup(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, AppError> {
    if !state.auth.enabled {
        return Err(AppError::bad_request("请先启用管理员密码认证后再配置 2FA"));
    }
    let (_guard, id) = admin_change(&state, &headers)?;
    let secret = totp::generate_secret_base32();
    let issuer = "AWS Panel";
    let otpauth_uri = totp::build_otpauth_uri(issuer, &state.auth.username, &secret);
    *state.auth.pending_totp_secret.write().unwrap() = Some((id, secret.clone()));
    Ok(Json(json!({
        "secret": secret,
        "otpauth_uri": otpauth_uri,
        "issuer": issuer,
        "account": state.auth.username,
    })))
}

pub async fn totp_enable(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TwoFaConfirmReq>,
) -> Result<Response, AppError> {
    if !state.auth.enabled {
        return Err(AppError::bad_request("当前未启用管理员认证模式"));
    }
    let (_guard, id) = admin_change(&state, &headers)?;
    let pass_ok = state
        .auth
        .verify_credentials(&state.auth.username, &req.current_password)?;
    if !pass_ok {
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "管理员当前密码不正确".into(),
        });
    }

    let pending_secret = state
        .auth
        .pending_totp_secret
        .read()
        .unwrap()
        .as_ref()
        .filter(|(owner, _)| owner == &id)
        .map(|(_, secret)| secret.clone())
        .ok_or_else(|| AppError::bad_request("请先生成 2FA 二维码后再验证开启"))?;

    if !state.auth.verify_and_mark_totp(&pending_secret, &req.code) {
        return Err(AppError::bad_request(
            "6 位动态验证码校验失败，请确认验证器时间同步后重试",
        ));
    }

    let recovery_codes = totp::generate_recovery_codes(8);
    let recovery_hashes: Vec<String> = recovery_codes
        .iter()
        .map(|c| totp::hash_recovery_code(c))
        .collect();

    let new_ver = state
        .store
        .rotate_sessions(SessionChange::EnableTotp(TotpConfig {
            enabled: true,
            secret_base32: pending_secret,
            enabled_at: Some(Utc::now().to_rfc3339()),
            recovery_code_hashes: recovery_hashes,
        }))
        .map_err(AppError::internal)?;
    state.auth.clear_pending();

    state.store.record_audit(
        "auth:2fa_enable",
        "-",
        &state.auth.username,
        format!("已开启 TOTP 双因素认证，旧会话全部失效 (session v{new_ver})"),
        true,
    );

    let token = state.auth.issue_token(new_ver);
    let cookie = build_session_cookie(&token, &headers);
    let mut resp = Json(json!({
        "ok": true,
        "recovery_codes": recovery_codes,
        "session_version": new_ver,
    }))
    .into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

pub async fn totp_disable(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TwoFaConfirmReq>,
) -> Result<Json<serde_json::Value>, AppError> {
    if !state.auth.enabled {
        return Err(AppError::bad_request("当前未启用管理员认证模式"));
    }
    let (_guard, _) = admin_change(&state, &headers)?;
    let pass_ok = state
        .auth
        .verify_credentials(&state.auth.username, &req.current_password)?;
    if !pass_ok {
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "管理员当前密码不正确".into(),
        });
    }

    let Some(cfg) = state.store.get_totp().filter(|t| t.enabled) else {
        return Err(AppError::bad_request("2FA 当前未开启"));
    };

    if !state.auth.env_disable_2fa {
        let totp_ok = state
            .auth
            .verify_and_mark_totp(&cfg.secret_base32, &req.code);
        if !totp_ok {
            // A successful disable removes the whole configuration in a single commit.
            let rec_hash = totp::hash_recovery_code(&req.code);
            if !cfg.recovery_code_hashes.contains(&rec_hash) {
                return Err(AppError::bad_request("动态验证码或恢复码不正确"));
            }
        }
    }

    state.store.set_totp(None).map_err(AppError::internal)?;
    state.auth.clear_pending();
    state.store.record_audit(
        "auth:2fa_disable",
        "-",
        &state.auth.username,
        "已关闭 TOTP 双因素认证",
        true,
    );
    Ok(Json(json!({ "ok": true })))
}

pub async fn totp_regenerate_recovery(
    State(state): State<AppState>,
    headers: HeaderMap,
    Json(req): Json<TwoFaConfirmReq>,
) -> Result<Json<serde_json::Value>, AppError> {
    if !state.auth.enabled {
        return Err(AppError::bad_request("当前未启用管理员认证模式"));
    }
    let (_guard, _) = admin_change(&state, &headers)?;
    let pass_ok = state
        .auth
        .verify_credentials(&state.auth.username, &req.current_password)?;
    if !pass_ok {
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "管理员当前密码不正确".into(),
        });
    }

    let mut cfg = state
        .store
        .get_totp()
        .filter(|t| t.enabled)
        .ok_or_else(|| AppError::bad_request("2FA 当前未开启"))?;

    if !state
        .auth
        .verify_and_mark_totp(&cfg.secret_base32, &req.code)
    {
        return Err(AppError::bad_request("请提供有效的 6 位动态验证码"));
    }

    let recovery_codes = totp::generate_recovery_codes(8);
    cfg.recovery_code_hashes = recovery_codes
        .iter()
        .map(|c| totp::hash_recovery_code(c))
        .collect();
    state
        .store
        .set_totp(Some(cfg))
        .map_err(AppError::internal)?;
    state.store.record_audit(
        "auth:2fa_recovery_regen",
        "-",
        &state.auth.username,
        "重新生成 8 个 2FA 恢复码（旧恢复码已失效）",
        true,
    );
    Ok(Json(json!({
        "ok": true,
        "recovery_codes": recovery_codes,
    })))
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
    let (_guard, _) = admin_change(&state, &headers)?;
    if req.new_password.trim().len() < 8 {
        return Err(AppError::bad_request("新密码长度不能少于 8 位"));
    }
    let ok = state
        .auth
        .verify_credentials(&state.auth.username, &req.current_password)?;
    if !ok {
        state.store.record_audit(
            "auth:change_password",
            "-",
            &state.auth.username,
            "原密码验证失败",
            false,
        );
        return Err(AppError {
            status: StatusCode::UNAUTHORIZED,
            code: "INVALID_CREDENTIALS".into(),
            message: "当前密码不正确".into(),
        });
    }

    let hash = sha256_bytes(req.new_password.trim().as_bytes());
    let new_ver = state
        .store
        .rotate_sessions(SessionChange::Password(hex::encode(hash)))
        .map_err(AppError::internal)?;
    *state.auth.password_hash.write().unwrap() = hash;
    state.auth.clear_pending();
    state.store.record_audit(
        "auth:change_password",
        "-",
        &state.auth.username,
        format!("管理员密码已更新，旧会话全部失效 (session v{new_ver})"),
        true,
    );

    let cookie = build_session_cookie(&state.auth.issue_token(new_ver), &headers);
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
    let (_guard, _) = admin_change(&state, &headers)?;
    let new_ver = state
        .store
        .rotate_sessions(SessionChange::RevokeOthers)
        .map_err(AppError::internal)?;
    state.auth.clear_pending();
    state.store.record_audit(
        "auth:revoke_sessions",
        "-",
        &state.auth.username,
        format!("已强制下线其他所有设备会话 (session v{new_ver})"),
        true,
    );

    let cookie = build_session_cookie(&state.auth.issue_token(new_ver), &headers);
    let mut resp = Json(json!({ "ok": true, "session_version": new_ver })).into_response();
    resp.headers_mut().insert(
        SET_COOKIE,
        HeaderValue::from_str(&cookie).map_err(|e| AppError::internal(e.to_string()))?,
    );
    Ok(resp)
}

pub async fn logout(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, AppError> {
    let _guard = state.auth.changes.lock().unwrap();
    if let Some((id, expires)) = session(&state, &headers) {
        state
            .store
            .revoke_session(id.clone(), expires)
            .map_err(AppError::internal)?;
        let mut pending = state.auth.pending_totp_secret.write().unwrap();
        if pending.as_ref().is_some_and(|(owner, _)| owner == &id) {
            *pending = None;
        }
    }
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
    Ok(resp)
}

pub async fn require_auth(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    if !state.auth.enabled {
        return next.run(req).await;
    }
    if session(&state, req.headers()).is_none() {
        return unauthorized().into_response();
    }
    next.run(req).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{vault_owner, AppStore, TEMP_ACCOUNT_ID};
    use std::{fs, path::PathBuf};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            Self(std::env::temp_dir().join(format!("panel-auth-{}", uuid::Uuid::new_v4())))
        }

        fn state(&self) -> AppState {
            let store = AppStore::init(self.0.clone()).unwrap();
            let hash = store
                .get_admin_password_hash_hex()
                .unwrap_or_else(|| hex::encode(sha256_bytes(b"test-current")));
            let mut auth = AuthConfig::from_env(store.master_key(), Some(hash)).unwrap();
            auth.env_disable_2fa = false;
            AppState {
                auth,
                store,
                azure_jobs: Default::default(),
                started_at: Utc::now(),
                bind_addr: "127.0.0.1:0".into(),
            }
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn device(state: &AppState) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(
            COOKIE,
            format!(
                "{COOKIE_NAME}={}",
                state.auth.issue_token(state.store.get_session_version())
            )
            .parse()
            .unwrap(),
        );
        headers.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        headers
    }

    fn password_change() -> Json<ChangePasswordReq> {
        Json(ChangePasswordReq {
            current_password: "test-current".into(),
            new_password: "test-next".into(),
        })
    }

    #[tokio::test]
    async fn logout_revokes_only_this_session_across_restarts() {
        let dir = Fixture::new();
        let state = dir.state();
        let first = device(&state);
        let second = device(&state);
        let response = logout(State(state.clone()), first.clone()).await.unwrap();
        let cookie = response.headers()[SET_COOKIE].to_str().unwrap();
        for attr in ["Max-Age=0", "HttpOnly", "Secure", "SameSite=Lax"] {
            assert!(cookie.contains(attr));
        }
        for current in [state, dir.state()] {
            assert!(session(&current, &first).is_none());
            assert!(session(&current, &second).is_some());
        }
    }

    #[tokio::test]
    async fn pre_upgrade_session_works_until_revoked() {
        let dir = Fixture::new();
        let state = dir.state();
        let exp = Utc::now().timestamp() + 60;
        let data = URL_SAFE_NO_PAD.encode(format!("{}|{exp}|1", state.auth.username));
        let mut old = HeaderMap::new();
        let cookie = format!("{COOKIE_NAME}={data}.{}", state.auth.sign(&data));
        old.insert(COOKIE, cookie.parse().unwrap());
        assert!(session(&state, &old).is_some());
        let _ = revoke_other_sessions(State(state.clone()), device(&state))
            .await
            .unwrap();
        assert!(session(&dir.state(), &old).is_none());
    }

    #[tokio::test]
    async fn password_and_session_change_commit_together() {
        let dir = Fixture::new();
        let state = dir.state();
        let first = device(&state);
        let second = device(&state);
        let response = change_password(State(state.clone()), first.clone(), password_change())
            .await
            .unwrap();
        let mut current = HeaderMap::new();
        let cookie = response.headers()[SET_COOKIE]
            .to_str()
            .unwrap()
            .split(';')
            .next()
            .unwrap();
        current.insert(COOKIE, cookie.parse().unwrap());
        for app in [state, dir.state()] {
            assert!(session(&app, &first).is_none() && session(&app, &second).is_none());
            assert!(session(&app, &current).is_some());
            assert!(app
                .auth
                .verify_credentials(&app.auth.username, "test-next")
                .unwrap());
        }
    }

    #[tokio::test]
    async fn failed_vault_writes_do_not_commit_security_changes() {
        let dir = Fixture::new();
        let state = dir.state();
        let first = device(&state);
        state
            .store
            .set_totp(Some(TotpConfig {
                recovery_code_hashes: vec!["test-recovery".into()],
                ..Default::default()
            }))
            .unwrap();
        let file = dir.0.join("store.enc.json");
        let saved = dir.0.join("original");
        fs::rename(&file, &saved).unwrap();
        fs::create_dir(&file).unwrap(); // make replacement fail even for a privileged test runner
        assert!(
            change_password(State(state.clone()), first.clone(), password_change())
                .await
                .is_err()
        );
        assert!(state.store.consume_recovery_code("test-recovery").is_err());
        assert!(state
            .store
            .rotate_sessions(SessionChange::EnableTotp(TotpConfig::default()))
            .is_err());
        assert!(logout(State(state.clone()), first.clone()).await.is_err());
        assert!(state
            .auth
            .verify_credentials(&state.auth.username, "test-current")
            .unwrap());
        assert_eq!(state.store.get_session_version(), 1);
        assert!(state.store.get_admin_password_hash_hex().is_none());
        assert!(session(&state, &first).is_some());
        fs::remove_dir(&file).unwrap();
        fs::rename(saved, file).unwrap();
        assert_eq!(
            state.store.consume_recovery_code("test-recovery").unwrap(),
            Some(0)
        );
        assert_eq!(
            dir.state()
                .store
                .consume_recovery_code("test-recovery")
                .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn totp_setup_is_bound_to_its_session_and_rotates_old_sessions() {
        let dir = Fixture::new();
        let state = dir.state();
        let owner = device(&state);
        let other = device(&state);
        let setup = totp_setup(State(state.clone()), owner.clone())
            .await
            .unwrap();
        let bytes = totp::base32_decode(setup.0["secret"].as_str().unwrap()).unwrap();
        let req = || {
            Json(TwoFaConfirmReq {
                current_password: "test-current".into(),
                code: totp::hotp_code(&bytes, Utc::now().timestamp() as u64 / 30),
            })
        };
        assert!(totp_enable(State(state.clone()), other.clone(), req())
            .await
            .is_err());
        let result = totp_enable(State(state.clone()), owner.clone(), req())
            .await
            .unwrap();
        assert!(result.headers().contains_key(SET_COOKIE));
        let restored = dir.state();
        assert!(restored.store.get_totp().unwrap().enabled);
        assert!(session(&restored, &owner).is_none() && session(&restored, &other).is_none());
    }

    #[tokio::test]
    async fn rejected_login_does_not_copy_user_input_to_audit() {
        let dir = Fixture::new();
        let state = dir.state();
        let req = LoginReq {
            username: "private-marker".into(),
            password: "private-marker".into(),
            totp_code: None,
        };
        assert!(login(State(state.clone()), HeaderMap::new(), Json(req))
            .await
            .is_err());
        let logs = state.store.list_audit_logs(1);
        assert_eq!(logs.len(), 1);
        assert!(!serde_json::to_string(&logs)
            .unwrap()
            .contains("private-marker"));
    }

    #[test]
    fn temporary_bucket_credentials_are_isolated_and_recoverable() {
        let dir = Fixture::new();
        let store = dir.state().store;
        let a = vault_owner(TEMP_ACCOUNT_ID, "account-a");
        let b = vault_owner(TEMP_ACCOUNT_ID, "account-b");
        store
            .save_bucket_key(&a, "east", "test", "example", "test-only")
            .unwrap();
        let restored = dir.state().store;
        assert_eq!(restored.list_bucket_keys(&a, "east", "test").len(), 1);
        assert!(restored.list_bucket_keys(&b, "east", "test").is_empty());
        assert!(restored.list_bucket_keys(&a, "west", "test").is_empty());
        let backup = restored.export_encrypted_backup().unwrap();
        let raw = crate::crypto::decrypt_bytes(&restored.master_key(), &backup).unwrap();
        let data: crate::models::PersistedData = serde_json::from_slice(&raw).unwrap();
        assert_eq!(data.bucket_keys.len(), 1);
    }

    #[test]
    fn missing_or_empty_vault_never_reinitializes_existing_data() {
        let dir = Fixture::new();
        fs::create_dir(&dir.0).unwrap();
        let file = dir.0.join("store.enc.json");
        fs::write(&file, "existing").unwrap();
        assert!(AppStore::init(dir.0.clone()).is_err());
        assert!(!dir.0.join("master.key").exists());
        fs::remove_file(&file).unwrap();
        let state = dir.state();
        state.store.set_totp(None).unwrap();
        let backup = file.with_extension("json.bak");
        fs::rename(&file, &backup).unwrap();
        assert!(AppStore::init(dir.0.clone()).is_err());
        fs::write(&file, "").unwrap();
        assert!(AppStore::init(dir.0.clone()).is_err());
        assert!(!fs::read(backup).unwrap().is_empty());
        assert!(AuthConfig::from_env([0; 32], Some("invalid".into())).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn unix_vault_files_are_private_on_creation_and_reopen() {
        use std::os::unix::fs::PermissionsExt;
        let dir = Fixture::new();
        let store = dir.state().store;
        store.set_totp(None).unwrap();
        store.set_totp(None).unwrap();
        let files = ["master.key", "store.enc.json", "store.enc.json.bak"];
        for file in files {
            let path = dir.0.join(file);
            assert_eq!(
                fs::metadata(&path).unwrap().permissions().mode() & 0o777,
                0o600
            );
            fs::set_permissions(path, fs::Permissions::from_mode(0o644)).unwrap();
        }
        dir.state();
        for file in files {
            assert_eq!(
                fs::metadata(dir.0.join(file)).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
    }
}
