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
            return Err(AppError::bad_request(
                "此虚拟机已有进行中的操作，请等待完成",
            ));
        }
        let id = Uuid::new_v4().to_string();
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
                Ok(Err(e)) => json!({"state":"Failed","error":e.message}),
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
}

pub(super) async fn status(State(state): State<AppState>, Json(input): Json<Query>) -> Response {
    input.scope.resolve(&state)?;
    let jobs = state.azure_jobs.0.lock().unwrap();
    let job = jobs
        .get(&input.operation)
        .filter(|j| {
            j.scope.account_id == input.scope.account_id
                && j.scope.subscription == input.scope.subscription
        })
        .ok_or_else(|| AppError::not_found("操作记录已失效，请刷新列表并在 Azure 门户核查结果"))?;
    Ok(Json(
        job.result
            .clone()
            .unwrap_or_else(|| json!({"state":"InProgress"})),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lock_spans_aliases_and_releases_after_completion() {
        let jobs = Jobs::default();
        let scope = Scope {
            account_id: "a".into(),
            subscription: "s".into(),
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
