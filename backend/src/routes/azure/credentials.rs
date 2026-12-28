use super::{machines::Target, *};
use crate::models::AzureLogin;

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Action {
    Read,
    Save,
    Remove,
}

#[derive(Deserialize)]
pub(super) struct Credentials {
    #[serde(flatten)]
    target: Target,
    action: Action,
    username: Option<String>,
    kind: Option<String>,
    secret: Option<String>,
}

pub(super) async fn manage(
    State(state): State<AppState>,
    Json(input): Json<Credentials>,
) -> Response {
    let target = input.target;
    let scope = &target.scope;
    let id = target
        .vm_id
        .as_deref()
        .ok_or_else(|| AppError::bad_request("缺少虚拟机标识"))?;
    let client = scope.connect(&state).await?;
    target.current(&client).await?;
    let store = &state.store;
    let (action, result) = match input.action {
        Action::Read => (
            "Azure.ReadLogin",
            Ok(json!({"login":store.azure_login(&scope.account_id,&scope.subscription,id)})),
        ),
        Action::Remove => (
            "Azure.RemoveLogin",
            store
                .save_azure_login(&scope.account_id, &scope.subscription, id, None)
                .map(|_| json!({"ok":true})),
        ),
        Action::Save => {
            let username = input.username.unwrap_or_default().trim().to_owned();
            let kind = input.kind.unwrap_or_default();
            let secret = input.secret.unwrap_or_default();
            if username.is_empty()
                || username.len() > 128
                || username.chars().any(char::is_control)
                || secret.trim().is_empty()
                || secret.len() > 32768
                || !matches!(kind.as_str(), "password" | "key")
                || (kind == "key" && !secret.trim().starts_with("-----BEGIN "))
            {
                return Err(AppError::bad_request("请检查用户名及密码或 SSH 私钥格式"));
            }
            let login = AzureLogin {
                account_id: scope.account_id.clone(),
                subscription: scope.subscription.clone(),
                vm_id: id.into(),
                username,
                kind,
                secret,
            };
            (
                "Azure.SaveLogin",
                store
                    .save_azure_login(&scope.account_id, &scope.subscription, id, Some(login))
                    .map(|_| json!({"ok":true})),
            )
        }
    };
    store.record_audit(
        action,
        "",
        target.path()?,
        &scope.account_id,
        result.is_ok(),
    );
    Ok(Json(result.map_err(AppError::internal)?))
}
