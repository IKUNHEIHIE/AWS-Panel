use super::*;
use std::{
    collections::HashMap,
    future::Future,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Clone, Default)]
pub struct Jobs(Arc<Mutex<HashMap<String, Job>>>);

struct Job {
    scope: Scope,
    path: String,
    created: Instant,
    result: Option<Value>,
}

#[derive(Deserialize)]
pub(super) struct Query {
    #[serde(flatten)]
    scope: Scope,
    operation: String,
}

impl Jobs {
    fn reserve(&self, scope: Scope, path: &str) -> Result<String, AppError> {
        let mut jobs = self.0.lock().unwrap();
        jobs.retain(|_, job| job.created.elapsed() < Duration::from_secs(3600));
        if jobs
            .values()
            .any(|job| job.result.is_none() && job.path.eq_ignore_ascii_case(path))
        {
            return Err(AppError::bad_request("此资源已有进行中的操作，请等待完成"));
        }
        let id = match &scope.operation_id {
            Some(value) => guid(value)?,
            None => Uuid::new_v4().to_string(),
        };
        if jobs.contains_key(&id) {
            return Err(AppError::bad_request("操作编号已受理，请查询原任务"));
        }
        jobs.insert(
            id.clone(),
            Job {
                scope,
                path: path.into(),
                created: Instant::now(),
                result: None,
            },
        );
        Ok(id)
    }

    pub(super) fn run(
        &self,
        state: &AppState,
        scope: Scope,
        path: String,
        action: &'static str,
        task: impl Future<Output = Result<Value, AppError>> + Send + 'static,
    ) -> Response {
        let id = self.reserve(scope.clone(), &path)?;
        let store = state.store.clone();
        let jobs = self.clone();
        let accepted = json!({"accepted":true,"operation":id});
        tokio::spawn(async move {
            let outcome = tokio::time::timeout(Duration::from_secs(900), task).await;
            let result = match outcome {
                Ok(Ok(value)) => value,
                Ok(Err(e)) => {
                    let uncertain = e.code == "AzureUnconfirmed"
                        || e.status == reqwest::StatusCode::REQUEST_TIMEOUT
                        || e.status == reqwest::StatusCode::BAD_GATEWAY;
                    json!({"state":if uncertain {"Unknown"} else {"Failed"},"error":e.message})
                }
                Err(_) => {
                    json!({"state":"Unknown","error":"等待 Azure 超时，请在门户检查实际状态和残留资源，勿重复提交"})
                }
            };
            store.record_audit(
                action,
                "",
                &path,
                format!("{} / {} / {}", scope.account_id, id, result["state"]),
                result["state"] == "Succeeded",
            );
            if let Some(job) = jobs.0.lock().unwrap().get_mut(&id) {
                job.result = Some(result);
            }
        });
        Ok(Json(accepted))
    }
    pub(super) fn lookup(
        &self,
        scope: &Scope,
        operation: &str,
    ) -> Result<(String, Value), AppError> {
        let jobs = self.0.lock().unwrap();
        let job = jobs
            .get(operation)
            .filter(|j| {
                j.scope.account_id == scope.account_id
                    && j.scope.subscription == scope.subscription
                    && j.created.elapsed() < Duration::from_secs(3600)
            })
            .ok_or_else(|| {
                AppError::not_found("操作记录已失效，请刷新列表并在 Azure 门户核查结果")
            })?;
        Ok((
            job.path.clone(),
            job.result
                .clone()
                .unwrap_or_else(|| json!({"state":"InProgress"})),
        ))
    }
}

pub(super) async fn status(State(state): State<AppState>, Json(input): Json<Query>) -> Response {
    input.scope.resolve(&state)?;
    let (_, mut result) = state.azure_jobs.lookup(&input.scope, &input.operation)?;
    if let Some(map) = result.as_object_mut() {
        if map.remove("_cleanup").is_some() {
            map.insert("can_retry_cleanup".into(), json!(true));
        }
    }
    Ok(Json(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lost_submit_response_is_recovered_by_original_id_within_scope() {
        let id = Uuid::new_v4().to_string();
        let scope = Scope {
            account_id: "a".into(),
            subscription: "s".into(),
            operation_id: Some(id.clone()),
        };
        let jobs = Jobs::default();
        jobs.reserve(scope.clone(), "/a").unwrap();
        assert_eq!(jobs.lookup(&scope, &id).unwrap().1["state"], "InProgress");
        assert!(jobs
            .lookup(
                &Scope {
                    subscription: "other".into(),
                    ..scope.clone()
                },
                &id
            )
            .is_err());
        jobs.0.lock().unwrap().get_mut(&id).unwrap().result = Some(json!({"state":"Succeeded"}));
        assert!(jobs.reserve(scope.clone(), "/b").is_err());
        assert_eq!(jobs.lookup(&scope, &id).unwrap().1["state"], "Succeeded");
    }
    #[test]
    fn lock_spans_aliases_and_releases_after_completion() {
        let jobs = Jobs::default();
        let scope = Scope {
            account_id: "a".into(),
            subscription: "s".into(),
            operation_id: None,
        };
        let id = jobs.reserve(scope.clone(), "/group/VM").unwrap();
        assert!(jobs
            .reserve(
                Scope {
                    account_id: "b".into(),
                    ..scope.clone()
                },
                "/Group/vm"
            )
            .is_err());
        jobs.0.lock().unwrap().get_mut(&id).unwrap().result = Some(json!({"state":"Failed"}));
        assert!(jobs.reserve(scope, "/GROUP/vm").is_ok());
    }
}
