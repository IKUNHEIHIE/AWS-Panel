use crate::{error::AppError, store::AppStore};
use reqwest::{Client, Method, StatusCode};
use serde_json::Value;
use std::time::Duration;

pub const ARM: &str = "https://management.azure.com";
pub const COMPUTE: &str = "2024-07-01";
pub const NETWORK: &str = "2023-09-01";
pub const RESOURCES: &str = "2022-09-01";

pub struct Azure {
    http: Client,
    token: String,
}

fn transport(_: reqwest::Error) -> AppError {
    AppError::internal("Azure 网络请求失败，请检查代理或网络。若已提交操作，请先检查云端状态")
}

pub fn error_code(body: &Value) -> String {
    let error = &body["error"];
    let code = error
        .pointer("/details/0/code")
        .or_else(|| error.get("code"))
        .or(Some(error))
        .and_then(Value::as_str)
        .unwrap_or("Unknown");
    code.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .take(80)
        .collect()
}

fn check_url(url: &str) -> Result<(), AppError> {
    // Never forward a bearer token to a host from an untrusted continuation link.
    if url.starts_with("https://management.azure.com/") {
        Ok(())
    } else {
        Err(AppError::internal("Azure 分页地址无效"))
    }
}

impl Azure {
    fn http_client(store: &AppStore, proxy: Option<&str>) -> Result<Client, AppError> {
        let mut builder = Client::builder()
            .timeout(Duration::from_secs(45))
            .connect_timeout(Duration::from_secs(12))
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy();
        if let Some(pid) = proxy {
            let url = store
                .get_proxy_by_id(pid)
                .and_then(|p| p.to_proxy_config().effective_proxy_url())
                .ok_or_else(|| AppError::bad_request("Azure 代理不存在或配置无效"))?;
            builder = builder.proxy(
                reqwest::Proxy::all(url).map_err(|_| AppError::bad_request("Azure 代理无效"))?,
            );
        }
        builder.build().map_err(transport)
    }

    pub async fn prices(
        store: &AppStore,
        proxy: Option<&str>,
        region: &str,
        size: &str,
    ) -> Result<Value, AppError> {
        let filter=format!("serviceName eq 'Virtual Machines' and priceType eq 'Consumption' and armRegionName eq '{region}' and armSkuName eq '{size}'");
        Self::http_client(store, proxy)?
            .get("https://prices.azure.com/api/retail/prices")
            .query(&[("$filter", filter)])
            .send()
            .await
            .map_err(transport)?
            .error_for_status()
            .map_err(transport)?
            .json()
            .await
            .map_err(transport)
    }

    pub async fn login(
        store: &AppStore,
        tenant: &str,
        app: &str,
        secret: &str,
        proxy: Option<&str>,
    ) -> Result<Self, AppError> {
        let http = Self::http_client(store, proxy)?;
        let response = http
            .post(format!(
                "https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token"
            ))
            .form(&[
                ("client_id", app),
                ("client_secret", secret),
                ("grant_type", "client_credentials"),
                ("scope", "https://management.azure.com/.default"),
            ])
            .send()
            .await
            .map_err(transport)?;
        let data = response.json::<Value>().await.map_err(transport)?;
        let token = data["access_token"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| {
                AppError::bad_request(format!(
                    "Azure 登录失败 ({})，请检查租户、应用和密钥",
                    error_code(&data)
                ))
            })?;
        Ok(Self {
            http,
            token: token.to_string(),
        })
    }

    async fn request(
        &self,
        method: Method,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        check_url(url)?;
        let mut request = self.http.request(method, url).bearer_auth(&self.token);
        if let Some(data) = body {
            request = request.json(data);
        }
        let response = request.send().await.map_err(transport)?;
        let status = response.status();
        let bytes = response.bytes().await.map_err(transport)?;
        let data = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .map_err(|_| AppError::internal(format!("Azure 响应格式异常 ({status})")))?
        };
        if !status.is_success() {
            // Do not echo submitted credentials, deployment parameters or tokens in errors.
            let code = error_code(&data);
            return Err(AppError {
                status: if status == StatusCode::UNAUTHORIZED {
                    StatusCode::BAD_GATEWAY
                } else {
                    status
                },
                message: format!("Azure HTTP {status} ({code})"),
                code,
            });
        }
        Ok(data)
    }

    pub async fn get(&self, path: &str) -> Result<Value, AppError> {
        self.request(Method::GET, &format!("{ARM}{path}"), None)
            .await
    }

    pub async fn submit(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        self.request(method, &format!("{ARM}{path}"), body).await
    }

    pub async fn list(&self, path: &str) -> Result<Vec<Value>, AppError> {
        let mut url = format!("{ARM}{path}");
        let mut items = Vec::new();
        for _ in 0..200 {
            let mut page = self.request(Method::GET, &url, None).await?;
            let values = page["value"]
                .as_array_mut()
                .ok_or_else(|| AppError::internal("Azure 列表格式异常"))?;
            items.append(values);
            match page["nextLink"].as_str().filter(|s| !s.is_empty()) {
                Some(next) => url = next.to_owned(),
                None => return Ok(items),
            }
        }
        Err(AppError::internal("Azure 分页超出限制"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restrict_continuation_host() {
        assert!(check_url("https://management.azure.com/subscriptions").is_ok());
        for url in [
            "https://management.azure.com.evil.test/",
            "https://management.azure.com@evil.test/",
            "http://management.azure.com/",
        ] {
            assert!(check_url(url).is_err());
        }
    }
}
