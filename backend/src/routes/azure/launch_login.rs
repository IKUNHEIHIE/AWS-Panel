use super::{launch::deployment_path, *};
use crate::{models::AzureLaunch, store::AppStore};
use chrono::Utc;
use std::time::Duration;

// Only the original, successful ARM deployment may turn a staged password into a login.
// Reading the VM by resource name after a delay could instead find a replacement VM.
pub(super) fn settle(
    store: &AppStore,
    scope: &Scope,
    group: &str,
    deployment: &str,
    data: &Value,
) -> Option<bool> {
    let props = &data["properties"];
    let state = props["provisioningState"].as_str()?;
    let pending = store.pending_azure_launches().into_iter().find(|p| {
        p.account_id == scope.account_id
            && p.subscription == scope.subscription
            && p.group.eq_ignore_ascii_case(group)
            && p.deployment == deployment
    });
    if matches!(state, "Failed" | "Canceled" | "Cancelled") {
        if let Some(target) = pending {
            let _ = store.finish_azure_login(&target, None);
        }
        return None;
    }
    if state != "Succeeded" {
        return None;
    }
    let outputs = &props["outputs"];
    let stamp = outputs["panelLaunch"]["value"].as_str();
    if pending.is_none() && stamp.is_none() {
        return None; // SSH-only or pre-upgrade deployment
    }
    let Some(vm_id) = outputs["vmId"]["value"]
        .as_str()
        .filter(|v| Uuid::parse_str(v).is_ok())
    else {
        return Some(false);
    };
    if let Some(target) = pending {
        if stamp != Some(target.stamp.as_str()) {
            return Some(false);
        }
        match store.finish_azure_login(&target, Some(vm_id)) {
            Ok(false) => {} // Another caller may already have finalized it.
            result => {
                let saved = result.is_ok();
                store.record_audit(
                    "Azure.AutoSaveLogin",
                    "",
                    &target.vm_path,
                    &target.account_id,
                    saved,
                );
                return Some(saved);
            }
        }
    }
    Some(
        store
            .azure_login(&scope.account_id, &scope.subscription, vm_id)
            .is_some_and(|login| login.kind == "password"),
    )
}

async fn reconcile(
    client: &Azure,
    store: &AppStore,
    scope: &Scope,
    target: &AzureLaunch,
) -> Result<(), AppError> {
    let path = deployment_path(&scope.group(&target.group)?, &target.deployment)?;
    let data = client.get(&path).await?;
    settle(store, scope, &target.group, &target.deployment, &data);
    Ok(())
}

// If the user opens Connect before the next status check, finish the original deployment first.
pub(super) async fn on_connect(
    client: &Azure,
    store: &AppStore,
    scope: &Scope,
    path: &str,
) -> bool {
    let matches = |p: &AzureLaunch| {
        p.account_id == scope.account_id
            && p.subscription == scope.subscription
            && p.vm_path.eq_ignore_ascii_case(path)
    };
    for target in store.pending_azure_launches().into_iter().filter(matches) {
        let _ = reconcile(client, store, scope, &target).await;
    }
    store.pending_azure_launches().iter().any(matches)
}

// The normal UI already checks deployment progress. This is a bounded fallback for
// closed tabs and restarts, and never queries the subscription's resource lists.
pub(super) fn watch(state: AppState, target: AzureLaunch, resumed: bool) {
    tokio::spawn(async move {
        let scope = Scope {
            account_id: target.account_id.clone(),
            subscription: target.subscription.clone(),
            operation_id: None,
        };
        let mut delay = if resumed { 0 } else { 90 };
        loop {
            let remaining = (target.expires_at - Utc::now().timestamp()).max(0) as u64;
            tokio::time::sleep(Duration::from_secs(delay.min(remaining))).await;
            if !state.store.pending_azure_launches().contains(&target) {
                break;
            }
            if target.expires_at <= Utc::now().timestamp() {
                if state.store.finish_azure_login(&target, None).is_ok() {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(600)).await;
                continue;
            }
            if let Ok(client) = scope.connect(&state).await {
                let _ = reconcile(&client, &state.store, &scope, &target).await;
            }
            delay = (delay * 2).clamp(90, 600);
        }
    });
}

pub fn resume_logins(state: &AppState) {
    for target in state.store.pending_azure_launches() {
        watch(state.clone(), target, true);
    }
}
