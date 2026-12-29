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
    #[cfg(test)]
    pub(super) fixture: Option<Fixture>,
}

#[cfg(test)]
pub(super) type Fixture =
    Box<dyn Fn(Method, &str, Option<&Value>) -> Result<Value, AppError> + Send + Sync>;

fn transport(_: reqwest::Error) -> AppError {
    unconfirmed("Azure 网络请求失败，请检查代理或网络。若已提交操作，请先检查云端状态")
}

pub(super) fn unconfirmed(msg: impl Into<String>) -> AppError {
    AppError {
        code: "AzureUnconfirmed".into(),
        ..AppError::internal(msg)
    }
}

pub fn error_code(body: &Value) -> String {
    let mut error = &body["error"];
    for _ in 0..6 {
        let Some(detail) = error
            .pointer("/details/0")
            .filter(|d| d["code"].is_string())
        else {
            break;
        };
        error = detail;
    }
    let code = error
        .get("code")
        .or(Some(error))
        .and_then(Value::as_str)
        .unwrap_or("Unknown");
    code.chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_')
        .take(80)
        .collect()
}

pub fn error_summary(code: &str) -> String {
    let hint = match code {
        "AuthorizationFailed" | "LinkedAuthorizationFailed" | "Forbidden" => {
            "请检查服务主体在目标资源组和关联资源上的角色权限"
        }
        "QuotaExceeded" | "ResourceQuotaExceeded" | "VcpuQuotaExceeded" | "OperationNotAllowed" => {
            "请核对当前区域与实例系列的可用配额以及订阅限制"
        }
        "SkuNotAvailable" | "AllocationFailed" | "ZonalAllocationFailed" => {
            "请检查区域、可用区及当前规格的容量"
        }
        "RequestDisallowedByPolicy" | "RequestDisallowedByAzure" => {
            "请核对订阅允许的区域与资源策略"
        }
        _ => return code.to_owned(),
    };
    format!("{code} · {hint}")
}

fn check_url(url: &str) -> Result<(), AppError> {
    // Never forward a bearer token to a host from an untrusted continuation link.
    if url.starts_with("https://management.azure.com/") {
        Ok(())
    } else {
        Err(AppError::internal("Azure 返回的请求地址无效"))
    }
}

impl Azure {
    #[cfg(test)]
    pub(super) fn scripted(
        f: impl Fn(Method, &str, Option<&Value>) -> Result<Value, AppError> + Send + Sync + 'static,
    ) -> Self {
        Self {
            http: Client::new(),
            token: String::new(),
            fixture: Some(Box::new(f)),
        }
    }
    pub(super) fn http_client(store: &AppStore, proxy: Option<&str>) -> Result<Client, AppError> {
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
            #[cfg(test)]
            fixture: None,
        })
    }

    async fn request(
        &self,
        method: Method,
        url: &str,
        body: Option<&Value>,
    ) -> Result<Value, AppError> {
        Ok(self.send(method, url, body).await?.0)
    }

    async fn send(
        &self,
        method: Method,
        url: &str,
        body: Option<&Value>,
    ) -> Result<(Value, StatusCode, reqwest::header::HeaderMap), AppError> {
        check_url(url)?;
        #[cfg(test)]
        if let Some(fixture) = &self.fixture {
            return fixture(method, url, body).map(|v| (v, StatusCode::OK, Default::default()));
        }
        let empty_post = method == Method::POST && body.is_none();
        let mut request = self.http.request(method, url).bearer_auth(&self.token);
        if let Some(data) = body {
            request = request.json(data);
        } else if empty_post {
            // ARM rejects bodyless power operations without an explicit length (HTTP 411).
            request = request.header(reqwest::header::CONTENT_LENGTH, "0");
        }
        let response = request.send().await.map_err(transport)?;
        let status = response.status();
        let headers = response.headers().clone();
        if status == StatusCode::TOO_MANY_REQUESTS
            && url.contains("/providers/Microsoft.CostManagement/query?")
        {
            return Err(super::costs::throttled(url, &headers));
        }
        let bytes = response.bytes().await.map_err(transport)?;
        let data = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .map_err(|_| unconfirmed(format!("Azure 响应格式异常 ({status})")))?
        };
        if !status.is_success() {
            // Do not echo submitted credentials, deployment parameters or tokens in errors.
            let code = error_code(&data);
            return Err(AppError {
                // Upstream 5xx responses leave the result of a mutation uncertain.
                // Keep these distinct from an explicit Failed state returned by ARM.
                status: if status == StatusCode::UNAUTHORIZED || status.is_server_error() {
                    StatusCode::BAD_GATEWAY
                } else {
                    status
                },
                message: format!("Azure HTTP {status} ({})", error_summary(&code)),
                code,
            });
        }
        Ok((data, status, headers))
    }

    // ARM can accept a request and fail it later. Poll only the URL returned by ARM.
    pub async fn complete(
        &self,
        method: Method,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(), AppError> {
        let (data, status, mut headers) = self.send(method, &format!("{ARM}{path}"), body).await?;
        let async_op = headers.contains_key("azure-asyncoperation");
        let Some(url) = headers
            .get("azure-asyncoperation")
            .or_else(|| {
                headers
                    .get("location")
                    .filter(|_| status == StatusCode::ACCEPTED)
            })
            .and_then(|v| v.to_str().ok())
            .map(str::to_owned)
        else {
            if status == StatusCode::ACCEPTED || !operation_done(&data, status, false)? {
                return Err(unconfirmed(
                    "Azure 已受理但未返回进度，请在门户核查操作结果",
                ));
            }
            return Ok(());
        };
        check_url(&url)?;
        loop {
            let seconds = headers
                .get("retry-after")
                .and_then(|v| v.to_str().ok())
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(4)
                .max(2);
            tokio::time::sleep(Duration::from_secs(seconds.min(900))).await;
            let (data, status, next) = match self.send(Method::GET, &url, None).await {
                Ok(response) => response,
                Err(e)
                    if e.code == "AzureUnconfirmed"
                        || e.status == StatusCode::TOO_MANY_REQUESTS
                        || e.status.is_server_error() =>
                {
                    continue
                }
                Err(e) => {
                    return Err(unconfirmed(format!(
                        "操作已受理，查询结果失败：{}",
                        e.message
                    )))
                }
            };
            if operation_done(&data, status, async_op)? {
                return Ok(());
            }
            headers = next;
        }
    }

    pub async fn get(&self, path: &str) -> Result<Value, AppError> {
        self.request(Method::GET, &format!("{ARM}{path}"), None)
            .await
    }

    pub(super) async fn cost_page(
        &self,
        path: &str,
        body: &Value,
    ) -> Result<Option<Value>, AppError> {
        let (data, status, _) = self
            .send(Method::POST, &format!("{ARM}{path}"), Some(body))
            .await?;
        Ok((status != StatusCode::NO_CONTENT).then_some(data))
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

fn operation_done(data: &Value, status: StatusCode, async_op: bool) -> Result<bool, AppError> {
    match data["status"]
        .as_str()
        .or_else(|| data["properties"]["provisioningState"].as_str())
    {
        Some("Succeeded") => Ok(true),
        Some("Failed" | "Canceled" | "Cancelled") => {
            let source = if data["error"].is_null() {
                &data["properties"]
            } else {
                data
            };
            Err(AppError::internal(format!(
                "Azure 操作未完成 ({})",
                error_summary(&error_code(source))
            )))
        }
        None if !async_op => Ok(status != StatusCode::ACCEPTED),
        _ => Ok(false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepted_is_not_completed() {
        use serde_json::json;
        assert!(!operation_done(&Value::Null, StatusCode::ACCEPTED, false).unwrap());
        assert!(!operation_done(&json!({"status":"InProgress"}), StatusCode::OK, true).unwrap());
        let failure = json!({"status":"Failed","error":{"code":"OperationFailed","details":[{"code":"QuotaExceeded","message":"sensitive"}]}});
        let err = operation_done(&failure, StatusCode::OK, true).unwrap_err();
        assert!(err.message.contains("QuotaExceeded") && !err.message.contains("sensitive"));
        assert!(operation_done(&Value::Null, StatusCode::NO_CONTENT, false).unwrap());
    }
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
