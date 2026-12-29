use crate::error::AppError;
use crate::models::{AwsCredentials, ProxyConfig};
use chrono::Utc;
use hmac::{Hmac, Mac};
use percent_encoding::{AsciiSet, CONTROLS};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::{Client, Method, Proxy};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashMap};
use std::sync::{OnceLock, RwLock};
use std::time::Duration;

type HmacSha256 = Hmac<Sha256>;

/// RFC 3986 unreserved characters (AWS SigV4 encoding)
const AWS_ENCODE_SET: &AsciiSet = &CONTROLS
    .add(b' ')
    .add(b'!')
    .add(b'"')
    .add(b'#')
    .add(b'$')
    .add(b'%')
    .add(b'&')
    .add(b'\'')
    .add(b'(')
    .add(b')')
    .add(b'*')
    .add(b'+')
    .add(b',')
    .add(b'/')
    .add(b':')
    .add(b';')
    .add(b'<')
    .add(b'=')
    .add(b'>')
    .add(b'?')
    .add(b'@')
    .add(b'[')
    .add(b'\\')
    .add(b']')
    .add(b'^')
    .add(b'`')
    .add(b'{')
    .add(b'|')
    .add(b'}');

const AWS_PATH_SET: &AsciiSet = &AWS_ENCODE_SET.remove(b'/');

fn aws_encode(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, AWS_ENCODE_SET).to_string()
}

fn aws_encode_path(s: &str) -> String {
    percent_encoding::utf8_percent_encode(s, AWS_PATH_SET).to_string()
}

fn sha256_hex(data: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(data);
    hex::encode(hasher.finalize())
}

fn hmac_sha256(key: &[u8], msg: &[u8]) -> Vec<u8> {
    let mut mac = HmacSha256::new_from_slice(key).expect("HMAC can take key of any size");
    mac.update(msg);
    mac.finalize().into_bytes().to_vec()
}

fn signing_key(secret: &str, date_stamp: &str, region: &str, service: &str) -> Vec<u8> {
    let k_date = hmac_sha256(format!("AWS4{secret}").as_bytes(), date_stamp.as_bytes());
    let k_region = hmac_sha256(&k_date, region.as_bytes());
    let k_service = hmac_sha256(&k_region, service.as_bytes());
    hmac_sha256(&k_service, b"aws4_request")
}

static HTTP_CLIENT_POOL: OnceLock<RwLock<HashMap<(Option<String>, u64), Client>>> = OnceLock::new();

/// Returns a pooled `reqwest::Client` strictly isolated by `(proxy_url, timeout_secs)` so
/// repeated AWS API calls through the same direct or SOCKS5/HTTP exit reuse TLS/HTTP2 connections
/// without ever sharing sockets across different proxy identities.
pub fn build_http_client(proxy: &ProxyConfig, timeout_secs: u64) -> Result<Client, AppError> {
    let proxy_url = proxy.effective_proxy_url();
    let cache_key = (proxy_url.clone(), timeout_secs);
    let pool = HTTP_CLIENT_POOL.get_or_init(|| RwLock::new(HashMap::new()));

    if let Ok(guard) = pool.read() {
        if let Some(existing) = guard.get(&cache_key) {
            return Ok(existing.clone());
        }
    }

    let mut builder = Client::builder()
        .user_agent("aws-sdk-rust/1.0 awspanel/0.1")
        .timeout(Duration::from_secs(timeout_secs))
        .connect_timeout(Duration::from_secs(15))
        .pool_idle_timeout(Duration::from_secs(90))
        .pool_max_idle_per_host(8)
        .tcp_keepalive(Duration::from_secs(60));

    if let Some(ref url) = proxy_url {
        let p = Proxy::all(url)
            .map_err(|_| AppError::bad_request("无效代理配置"))?;
        builder = builder.proxy(p);
    } else {
        builder = builder.no_proxy();
    }

    let client = builder
        .build()
        .map_err(|e| AppError::internal(format!("创建 HTTP 客户端失败: {e}")))?;

    if let Ok(mut guard) = pool.write() {
        if guard.len() >= 64 {
            guard.clear();
        }
        guard.insert(cache_key, client.clone());
    }

    Ok(client)
}

#[derive(Clone)]
pub struct AwsClient {
    pub creds: AwsCredentials,
    pub proxy: ProxyConfig,
}

impl AwsClient {
    pub fn new(creds: AwsCredentials, proxy: ProxyConfig) -> Self {
        Self { creds, proxy }
    }

    pub async fn request(
        &self,
        service: &str,
        region: &str,
        host: &str,
        method: Method,
        path: &str,
        query: &[(String, String)],
        body: Vec<u8>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(u16, HeaderMap, String), AppError> {
        let client = build_http_client(&self.proxy, 35)?;
        let now = Utc::now();
        let amz_date = now.format("%Y%m%dT%H%M%SZ").to_string();
        let date_stamp = now.format("%Y%m%d").to_string();
        let payload_hash = sha256_hex(&body);

        let mut canonical_headers_map: BTreeMap<String, String> = BTreeMap::new();
        canonical_headers_map.insert("host".into(), host.to_string());
        canonical_headers_map.insert("x-amz-date".into(), amz_date.clone());
        // Permanent IAM user keys (AKIA...) never accept X-Amz-Security-Token; only STS temporary keys (ASIA...) do.
        if !self.creds.access_key_id.starts_with("AKIA") {
            if let Some(token) = &self.creds.session_token {
                if !token.is_empty() {
                    canonical_headers_map.insert("x-amz-security-token".into(), token.clone());
                }
            }
        }
        for (k, v) in extra_headers {
            canonical_headers_map.insert(k.to_lowercase(), v.trim().to_string());
        }

        let canonical_uri = if path.is_empty() {
            "/".to_string()
        } else {
            aws_encode_path(path)
        };

        let mut sorted_q: Vec<(String, String)> = query
            .iter()
            .map(|(k, v)| (aws_encode(k), aws_encode(v)))
            .collect();
        sorted_q.sort();
        let canonical_querystring = sorted_q
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect::<Vec<_>>()
            .join("&");

        let canonical_headers = canonical_headers_map
            .iter()
            .map(|(k, v)| format!("{k}:{v}\n"))
            .collect::<String>();
        let signed_headers = canonical_headers_map
            .keys()
            .cloned()
            .collect::<Vec<_>>()
            .join(";");

        let canonical_request = format!(
            "{}\n{}\n{}\n{}\n{}\n{}",
            method.as_str(),
            canonical_uri,
            canonical_querystring,
            canonical_headers,
            signed_headers,
            payload_hash
        );

        let algorithm = "AWS4-HMAC-SHA256";
        let credential_scope = format!("{date_stamp}/{region}/{service}/aws4_request");
        let string_to_sign = format!(
            "{algorithm}\n{amz_date}\n{credential_scope}\n{}",
            sha256_hex(canonical_request.as_bytes())
        );

        let s_key = signing_key(&self.creds.secret_access_key, &date_stamp, region, service);
        let signature = hex::encode(hmac_sha256(&s_key, string_to_sign.as_bytes()));
        let auth_header = format!(
            "{algorithm} Credential={}/{credential_scope}, SignedHeaders={signed_headers}, Signature={signature}",
            self.creds.access_key_id
        );

        let mut req_headers = HeaderMap::new();
        for (k, v) in &canonical_headers_map {
            if k == "host" {
                continue;
            }
            if let (Ok(hn), Ok(hv)) = (
                HeaderName::from_bytes(k.as_bytes()),
                HeaderValue::from_str(v),
            ) {
                req_headers.insert(hn, hv);
            }
        }
        req_headers.insert(
            HeaderName::from_static("authorization"),
            HeaderValue::from_str(&auth_header)
                .map_err(|e| AppError::internal(format!("auth header error: {e}")))?,
        );

        let mut url = format!("https://{host}{canonical_uri}");
        if !canonical_querystring.is_empty() {
            url.push('?');
            url.push_str(&canonical_querystring);
        }

        let mut req_builder = client.request(method, &url).headers(req_headers);
        if !body.is_empty() {
            req_builder = req_builder.body(body);
        }

        let resp = req_builder
            .send()
            .await
            .map_err(|e| AppError::aws(502, "NETWORK_ERROR", format!("请求 AWS 失败: {}", e.without_url())))?;
        let status = resp.status().as_u16();
        let headers = resp.headers().clone();
        let text = resp
            .text()
            .await
            .map_err(|e| AppError::aws(502, "READ_ERROR", format!("读取 AWS 响应失败: {}", e.without_url())))?;

        Ok((status, headers, text))
    }

    /// Standard AWS Query Protocol (STS, EC2, CloudWatch)
    pub async fn query_xml(
        &self,
        service: &str,
        region: &str,
        host: &str,
        version: &str,
        action: &str,
        params: &[(String, String)],
    ) -> Result<String, AppError> {
        let mut form: Vec<(String, String)> = Vec::with_capacity(params.len() + 2);
        form.push(("Action".into(), action.into()));
        form.push(("Version".into(), version.into()));
        form.extend_from_slice(params);

        let body_str = form
            .iter()
            .map(|(k, v)| format!("{}={}", aws_encode(k), aws_encode(v)))
            .collect::<Vec<_>>()
            .join("&");

        let (status, _, text) = self
            .request(
                service,
                region,
                host,
                Method::POST,
                "/",
                &[],
                body_str.into_bytes(),
                &[("content-type", "application/x-www-form-urlencoded; charset=utf-8")],
            )
            .await?;

        if (200..300).contains(&status) {
            return Ok(text);
        }

        let (code, msg) = parse_xml_error(&text);
        Err(AppError::aws(status, code, msg))
    }

    /// Standard AWS JSON-RPC Protocol (Lightsail, ServiceQuotas, CostExplorer, GlobalAccelerator)
    pub async fn json_rpc(
        &self,
        service: &str,
        region: &str,
        host: &str,
        target: &str,
        payload: Value,
        content_type: &str,
    ) -> Result<Value, AppError> {
        let body = serde_json::to_vec(&payload)
            .map_err(|e| AppError::internal(format!("json encode: {e}")))?;
        let (status, _, text) = self
            .request(
                service,
                region,
                host,
                Method::POST,
                "/",
                &[],
                body,
                &[("content-type", content_type), ("x-amz-target", target)],
            )
            .await?;

        if (200..300).contains(&status) {
            if text.trim().is_empty() {
                return Ok(Value::Object(Default::default()));
            }
            return serde_json::from_str(&text)
                .map_err(|e| AppError::internal(format!("解析 AWS JSON 响应失败: {e}")));
        }

        let (code, msg) = parse_json_error(&text);
        Err(AppError::aws(status, code, msg))
    }

    /// REST-XML Protocol (CloudFront)
    pub async fn rest_xml(
        &self,
        service: &str,
        region: &str,
        host: &str,
        method: Method,
        path: &str,
        query: &[(String, String)],
        body: Vec<u8>,
        extra_headers: &[(&str, &str)],
    ) -> Result<(HeaderMap, String), AppError> {
        let (status, headers, text) = self
            .request(service, region, host, method, path, query, body, extra_headers)
            .await?;

        if (200..300).contains(&status) {
            return Ok((headers, text));
        }

        let (code, msg) = parse_xml_error(&text);
        Err(AppError::aws(status, code, msg))
    }

    /// REST-JSON Protocol (AWS Account Management, etc.)
    pub async fn rest_json(
        &self,
        service: &str,
        region: &str,
        host: &str,
        method: Method,
        path: &str,
        payload: Value,
    ) -> Result<Value, AppError> {
        let body = serde_json::to_vec(&payload)
            .map_err(|e| AppError::internal(format!("json encode: {e}")))?;
        let (status, _, text) = self
            .request(
                service,
                region,
                host,
                method,
                path,
                &[],
                body,
                &[("content-type", "application/json")],
            )
            .await?;

        if (200..300).contains(&status) {
            if text.trim().is_empty() {
                return Ok(Value::Object(Default::default()));
            }
            return serde_json::from_str(&text)
                .map_err(|e| AppError::internal(format!("解析 AWS JSON 响应失败: {e}")));
        }

        let (code, msg) = parse_json_error(&text);
        Err(AppError::aws(status, code, msg))
    }
}

// A gateway response may contain HTML or a copy of the request. Only expose
// structured error fields, and suppress credential-bearing diagnostic messages.
fn aws_error_fields(code: Option<&str>, message: Option<&str>) -> (String, String) {
    let code = code.filter(|s| !s.is_empty() && s.len() <= 128
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b".-_".contains(&b)))
        .unwrap_or("AWS_ERROR");
    let safe = message.filter(|msg| {
        if msg.len() > 2048 || msg.contains(['\r', '\n']) { return false; }
        let lower = msg.to_ascii_lowercase();
        !["authorization:", "credential=", "signature=", "x-amz-", "accesskey",
          "access_key", "akia", "asia", "token=", "password=", "private key",
          "userdata=", "secret=", "bearer "].iter().any(|term| lower.contains(term))
    });
    (code.to_owned(), safe.unwrap_or("AWS 请求失败，请根据错误代码核对操作").to_owned())
}

pub fn parse_xml_error(text: &str) -> (String, String) {
    let Ok(doc) = roxmltree::Document::parse(text) else {
        return aws_error_fields(None, None);
    };
    let field = |tag: &str| doc.descendants().find(|n| n.has_tag_name(tag)).and_then(|n| n.text());
    aws_error_fields(field("Code"), field("Message"))
}

pub fn parse_json_error(text: &str) -> (String, String) {
    let Ok(v) = serde_json::from_str::<Value>(text) else {
        return aws_error_fields(None, None);
    };
    let field = |key: &str| v.get(key).and_then(Value::as_str);
    let code = field("__type").or_else(|| field("code")).or_else(|| field("Code"))
        .and_then(|s| s.rsplit('#').next());
    let message = field("message").or_else(|| field("Message")).or_else(|| field("errorMessage"));
    aws_error_fields(code, message)
}

pub fn xml_child_text<'a>(node: roxmltree::Node<'a, 'a>, tag: &str) -> Option<String> {
    node.children()
        .find(|n| n.is_element() && n.tag_name().name() == tag)
        .and_then(|n| n.text())
        .map(|s| s.to_string())
}

pub fn xml_descendant_text<'a>(node: roxmltree::Node<'a, 'a>, tag: &str) -> Option<String> {
    node.descendants()
        .find(|n| n.is_element() && n.tag_name().name() == tag)
        .and_then(|n| n.text())
        .map(|s| s.to_string())
}

#[cfg(test)]
mod error_tests {
    use super::*;

    #[test]
    fn proxy_bodies_and_signing_details_stay_out_of_errors() {
        for (code, msg) in [
            parse_xml_error("<html>private-marker</html>"),
            parse_xml_error("<Error><Code>Denied</Code><Message>Credential=private-marker</Message></Error>"),
            parse_json_error(r#"{"debug":"private-marker"}"#),
            parse_json_error(r#"{"code":"wrong private-marker","Message":"X-Amz-Security-Token: private-marker"}"#),
        ] {
            assert!(!code.contains("private-marker") && !msg.contains("private-marker"));
        }
        assert_eq!(parse_json_error(r#"{"__type":"service#Limit","message":"Check quota"}"#),
            ("Limit".into(), "Check quota".into()));
    }
}
