mod auth;
mod aws_sigv4;
mod catalog;
mod crypto;
mod error;
mod models;
mod pricing;
mod routes;
mod store;
mod totp;

use axum::body::Body;
use axum::http::{HeaderValue, Request};
use axum::middleware::{self, Next};
use axum::response::Response;
use axum::routing::{delete, get, post};
use axum::Router;
use routes::AppState;
use std::net::SocketAddr;
use std::path::PathBuf;
use store::AppStore;
use tower_http::services::{ServeDir, ServeFile};
use tower_http::trace::TraceLayer;

async fn security_headers(req: Request<Body>, next: Next) -> Response {
    let is_api = req.uri().path().starts_with("/api/");
    let mut resp = next.run(req).await;
    let h = resp.headers_mut();
    if is_api {
        h.insert("cache-control", HeaderValue::from_static("no-store"));
    }
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    h.insert("x-frame-options", HeaderValue::from_static("DENY"));
    h.insert(
        "referrer-policy",
        HeaderValue::from_static("same-origin"),
    );
    resp
}

#[tokio::main]
async fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "awspanel_backend=info,tower_http=info".into()),
        )
        .init();

    // Load .env from workspace root or current dir (never prints secrets)
    let _ = dotenvy::from_filename(".env");
    let _ = dotenvy::from_filename("../.env");

    let data_dir = if let Ok(explicit) = std::env::var("DATA_DIR") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            PathBuf::from(trimmed)
        } else {
            PathBuf::from("data")
        }
    } else if PathBuf::from("data").exists()
        || PathBuf::from("backend").exists()
        || PathBuf::from("frontend/dist").exists()
    {
        PathBuf::from("data")
    } else {
        PathBuf::from("../data")
    };

    let bind_addr_str = std::env::var("BIND_ADDR").unwrap_or_else(|_| "127.0.0.1:3001".into());
    let store = AppStore::init(data_dir).expect("Failed to initialize local encrypted store");
    let auth = auth::AuthConfig::from_env(
        store.master_key(),
        store.get_admin_password_hash_hex(),
    )
    .expect("Failed to initialize admin authentication");
    if auth.enabled {
        tracing::info!("Admin authentication ENABLED");
    } else {
        tracing::warn!("Admin authentication DISABLED (set ADMIN_PASSWORD in .env to enable)");
    }
    let state = AppState {
        azure_jobs: Default::default(),
        store,
        auth,
        started_at: chrono::Utc::now(),
        bind_addr: bind_addr_str.clone(),
    };

    routes::azure::resume_logins(&state);

    let public_api = Router::new()
        .route("/health", get(|| async { axum::Json(serde_json::json!({ "ok": true })) }))
        .route("/auth/status", get(auth::auth_status))
        .route("/auth/login", post(auth::login))
        .route("/auth/logout", post(auth::logout));

    let protected_api = Router::new()
        .nest("/azure", routes::azure::router())
        .route("/auth/change-password", post(auth::change_password))
        .route("/auth/revoke-sessions", post(auth::revoke_other_sessions))
        .route("/auth/2fa/status", get(auth::totp_status))
        .route("/auth/2fa/setup", post(auth::totp_setup))
        .route("/auth/2fa/enable", post(auth::totp_enable))
        .route("/auth/2fa/disable", post(auth::totp_disable))
        .route(
            "/auth/2fa/recovery-codes",
            post(auth::totp_regenerate_recovery),
        )
        .route(
            "/audit-logs",
            get(routes::settings::list_audit_logs).delete(routes::settings::clear_audit_logs),
        )
        .route("/settings/system-info", get(routes::settings::get_system_info))
        .route("/settings/backup", get(routes::settings::export_backup))
        .route("/catalog", get(routes::get_catalog))
        // Accounts
        .route(
            "/accounts",
            get(routes::accounts::list_accounts).post(routes::accounts::add_account),
        )
        .route(
            "/accounts/active-services",
            post(routes::accounts::check_active_services),
        )
        .route("/accounts/temp", post(routes::accounts::set_temp_account))
        .route("/accounts/{id}/verify", post(routes::accounts::verify_account))
        .route(
            "/accounts/{id}/capabilities",
            post(routes::accounts::probe_capabilities),
        )
        .route(
            "/accounts/{id}/check-ip",
            post(routes::accounts::check_account_ip),
        )
        .route(
            "/accounts/{id}",
            axum::routing::put(routes::accounts::update_account)
                .delete(routes::accounts::delete_account),
        )
        // Multi-proxy pool (per-account egress isolation)
        .route(
            "/proxies",
            get(routes::settings::list_proxies).post(routes::settings::add_proxy),
        )
        .route(
            "/proxies/{id}",
            axum::routing::put(routes::settings::update_proxy)
                .delete(routes::settings::delete_proxy),
        )
        .route("/proxies/{id}/test", post(routes::settings::test_proxy))
        // Settings / Network
        .route("/settings/check-ip", post(routes::settings::check_ip))
        .route(
            "/settings/favorite-regions",
            get(routes::settings::get_favorite_regions)
                .put(routes::settings::set_favorite_regions),
        )
        .route(
            "/settings/favorites",
            get(routes::settings::get_favorites).put(routes::settings::set_favorites),
        )
        // EC2
        .route("/ec2/quota", post(routes::ec2::check_quota))
        .route("/ec2/ondemand-prices", post(routes::ec2::ondemand_prices))
        .route("/ec2/spot-prices", post(routes::ec2::spot_prices))
        .route("/ec2/regions/status", get(routes::ec2::list_region_statuses))
        .route("/ec2/regions/enable", post(routes::ec2::enable_region))
        .route("/ec2/regions/disable", post(routes::ec2::disable_region))
        .route("/ec2/instance-types", get(routes::ec2::list_instance_types))
        .route(
            "/ec2/key-pairs",
            get(routes::ec2::list_key_pairs).post(routes::ec2::create_key_pair),
        )
        .route("/ec2/managed-keys", get(routes::ec2::list_managed_keys))
        .route("/ec2/managed-keys/{id}", delete(routes::ec2::delete_managed_key))
        .route(
            "/ec2/managed-keys/{id}/download",
            get(routes::ec2::download_managed_key),
        )
        .route("/ec2/scan-all", post(routes::ec2::scan_all_regions))
        .route("/ec2/eips", post(routes::ec2::list_eips))
        .route("/ec2/eip/allocate", post(routes::ec2::allocate_standalone_eip))
        .route("/ec2/eip/associate", post(routes::ec2::associate_eip))
        .route("/ec2/eip/disassociate", post(routes::ec2::disassociate_eip))
        .route("/ec2/eip/release", post(routes::ec2::release_eip))
        .route("/ec2/probe", post(routes::ec2::probe_connectivity))
        .route(
            "/ec2/instances/protection",
            post(routes::ec2::termination_protection),
        )
        .route(
            "/ec2/templates",
            get(routes::ec2::list_templates).post(routes::ec2::save_template),
        )
        .route("/ec2/templates/{id}", delete(routes::ec2::delete_template))
        .route("/ec2/launch", post(routes::ec2::launch_instance))
        .route("/ec2/launch/review", post(routes::ec2::review_launch))
        .route("/ec2/instances", post(routes::ec2::check_instances))
        .route("/ec2/instances/action", post(routes::ec2::instance_action))
        .route("/ec2/instances/rename", post(routes::ec2::rename_instances))
        .route(
            "/ec2/instances/windows-password",
            post(routes::ec2::get_windows_password),
        )
        .route(
            "/ec2/instances/credential",
            post(routes::ec2::get_instance_credential),
        )
        .route(
            "/ec2/instances/reset-password",
            post(routes::ec2::reset_instance_password),
        )
        .route("/ec2/instances/userdata/get", post(routes::ec2::get_userdata))
        .route("/ec2/instances/userdata/set", post(routes::ec2::update_userdata))
        .route("/ec2/instances/reinstall", post(routes::ec2::reinstall_instance))
        .route("/ec2/instances/rotate-ip", post(routes::ec2::rotate_ip))
        .route("/ec2/instances/allocate-eip", post(routes::ec2::allocate_eip))
        .route("/ec2/instances/ips", post(routes::ec2::manage_ips))
        .route("/ec2/instances/firewall", post(routes::ec2::manage_firewall))
        .route("/ec2/instances/create-aga", post(routes::ec2::create_aga))
        // VPC
        .route("/vpc/list", post(routes::vpc::list_vpcs))
        .route("/vpc/create-default", post(routes::vpc::create_default_vpc))
        .route("/vpc/create", post(routes::vpc::create_vpc))
        .route("/vpc/enable-ipv6", post(routes::vpc::enable_ipv6))
        .route("/vpc/open-sg", post(routes::vpc::open_security_group))
        .route("/vpc/delete", post(routes::vpc::delete_vpc))
        // Lightsail
        .route("/lightsail/instances", post(routes::lightsail::list_instances))
        .route("/lightsail/catalog", post(routes::lightsail::get_catalog))
        .route("/lightsail/launch", post(routes::lightsail::launch_instance))
        .route("/lightsail/action", post(routes::lightsail::instance_action))
        .route("/lightsail/static-ip", post(routes::lightsail::manage_static_ip))
        .route("/lightsail/open-ports", post(routes::lightsail::open_ports))
        .route("/lightsail/ports", post(routes::lightsail::manage_ports))
        .route("/lightsail/access", post(routes::lightsail::get_access_details))
        .route("/lightsail/buckets", post(routes::lightsail::list_buckets))
        .route("/lightsail/buckets/bundles", post(routes::lightsail::get_bucket_bundles))
        .route("/lightsail/buckets/create", post(routes::lightsail::create_bucket))
        .route("/lightsail/buckets/update", post(routes::lightsail::update_bucket))
        .route("/lightsail/buckets/delete", post(routes::lightsail::delete_bucket))
        .route("/lightsail/buckets/keys", post(routes::lightsail::manage_bucket_keys))
        // CloudFront & ACM (us-east-1)
        .route("/cloudfront/list", post(routes::cloudfront::list_distributions))
        .route("/cloudfront/create", post(routes::cloudfront::create_distribution))
        .route("/cloudfront/config", post(routes::cloudfront::get_distribution_config))
        .route("/cloudfront/update", post(routes::cloudfront::update_distribution))
        .route("/cloudfront/toggle", post(routes::cloudfront::toggle_distribution))
        .route("/cloudfront/invalidate", post(routes::cloudfront::create_invalidation))
        .route("/cloudfront/delete", post(routes::cloudfront::delete_distribution))
        .route("/cloudfront/certs", post(routes::cloudfront::list_certificates))
        .route("/cloudfront/certs/request", post(routes::cloudfront::request_certificate))
        .route("/cloudfront/certs/delete", post(routes::cloudfront::delete_certificate))
        // Overview Dashboard
        .route("/overview/summary", post(routes::overview::get_overview_summary))
        // Cost Explorer & Free Credits
        .route("/cost-explorer/query", post(routes::cost_explorer::query_cost))
        .route("/cost-explorer/credits", post(routes::cost_explorer::get_credits))
        .layer(middleware::from_fn(routes::account_scope_middleware))
        .layer(middleware::from_fn_with_state(
            state.clone(),
            auth::require_auth,
        ));

    let api = public_api.merge(protected_api);

    let dist_dir = if PathBuf::from("frontend/dist").exists() {
        PathBuf::from("frontend/dist")
    } else {
        PathBuf::from("../frontend/dist")
    };

    let mut app = Router::new()
        .nest("/api", api)
        .with_state(state);

    if dist_dir.exists() {
        let index = dist_dir.join("index.html");
        app = app.fallback_service(ServeDir::new(dist_dir).fallback(ServeFile::new(index)));
    }

    // Cover the static fallback too. Log route templates, never query strings.
    let app = app
        .layer(middleware::from_fn(security_headers))
        .layer(TraceLayer::new_for_http().make_span_with(|req: &Request<Body>| {
            let route = req.extensions().get::<axum::extract::MatchedPath>()
                .map(|p| p.as_str()).unwrap_or("static");
            tracing::debug_span!("request", method = %req.method(), route)
        }));

    let bind_addr: SocketAddr = bind_addr_str
        .parse()
        .expect("Invalid BIND_ADDR");

    tracing::info!("AWS Panel Rust Axum backend listening on http://{bind_addr}");
    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .expect("Failed to bind TCP listener");
    axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>())
        .await
        .expect("Server failed");
}

#[cfg(test)]
mod header_tests {
    use super::*;
    use tower::ServiceExt;

    #[tokio::test]
    async fn api_success_and_errors_are_not_http_cacheable() {
        let app = Router::new()
            .route("/api/ok", get(|| async { "ok" }))
            .route("/api/error", get(|| async { axum::http::StatusCode::UNAUTHORIZED }))
            .fallback(|| async { "html" })
            .layer(middleware::from_fn(security_headers));
        for path in ["/api/ok", "/api/error", "/api/missing", "/overview"] {
            let res = app.clone().oneshot(Request::get(path).body(Body::empty()).unwrap()).await.unwrap();
            let h = res.headers();
            assert_eq!(h["x-frame-options"], "DENY");
            assert_eq!(h.get("cache-control").map(|v| v.to_str().unwrap()),
                path.starts_with("/api/").then_some("no-store"));
        }
    }
}
