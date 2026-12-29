use super::{client::*, machines::Target, *};
use reqwest::{Method, StatusCode};
use serde::Serialize;

pub(super) const DISK: &str = "2023-10-02";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub(super) struct Item {
    id: String,
    kind: String,
    identity: String,
    parent: Option<String>,
    automatic: bool,
    selectable: bool,
}

pub(super) fn resource_path(id: &str, subscription: &str, kind: &str) -> Result<String, AppError> {
    let parts: Vec<_> = id.split('/').collect();
    let (provider, version) = match kind {
        "os" | "data" => ("Microsoft.Compute/disks", DISK),
        "nic" => ("Microsoft.Network/networkInterfaces", NETWORK),
        "ip" => ("Microsoft.Network/publicIPAddresses", NETWORK),
        "nsg" => ("Microsoft.Network/networkSecurityGroups", NETWORK),
        "vnet" => ("Microsoft.Network/virtualNetworks", NETWORK),
        "vm" => ("Microsoft.Compute/virtualMachines", COMPUTE),
        _ => return Err(AppError::bad_request("无效的资源类型")),
    };
    if parts.len() != 9
        || !id.eq_ignore_ascii_case(&format!(
            "/subscriptions/{subscription}/resourceGroups/{}/providers/{provider}/{}",
            segment(parts[4])?,
            segment(parts[8])?
        ))
    {
        return Err(AppError::bad_request("关联资源路径或订阅不匹配"));
    }
    Ok(format!("{id}?api-version={version}"))
}

fn same(value: &Value, id: &str) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.is_empty() && s.eq_ignore_ascii_case(id))
}

fn shared(resource: &Value) -> bool {
    resource["properties"]["maxShares"].as_u64().unwrap_or(1) > 1
        || resource["managedByExtended"]
            .as_array()
            .is_some_and(|v| !v.is_empty())
}

fn identity(resource: &Value, kind: &str) -> String {
    let field = if matches!(kind, "data" | "os") {
        "uniqueId"
    } else {
        "resourceGuid"
    };
    resource["properties"][field]
        .as_str()
        .unwrap_or_default()
        .to_owned()
}

fn option(v: &Value) -> Result<bool, AppError> {
    match v.as_str() {
        Some("Delete") => Ok(true),
        None if v.is_null() => Ok(false),
        Some("Detach") => Ok(false),
        _ => Err(AppError::bad_request("无法确认 Azure 联动删除设置")),
    }
}

async fn inspect(
    client: &Azure,
    sub: &str,
    id: &Value,
    kind: &str,
    owner: &str,
    automatic: bool,
) -> Result<(Item, Value), AppError> {
    let id = id
        .as_str()
        .ok_or_else(|| AppError::bad_request("无法识别关联资源，已阻止删除"))?;
    let path = resource_path(id, sub, kind)?;
    let resource = client.get(&path).await?;
    let props = &resource["properties"];
    let attached = match kind {
        "nic" => &props["virtualMachine"]["id"],
        "ip" => &props["ipConfiguration"]["id"],
        _ => &resource["managedBy"],
    };
    let identity = identity(&resource, kind);
    let selectable = !identity.is_empty()
        && same(&resource["id"], id)
        && same(attached, owner)
        && !shared(&resource);
    if automatic && !selectable {
        return Err(AppError::bad_request(
            "存在归属不明的自动删除资源，请先在 Azure 设置为分离",
        ));
    }
    Ok((
        Item {
            id: id.into(),
            identity,
            kind: kind.into(),
            selectable,
            automatic,
            parent: None,
        },
        resource,
    ))
}

async fn inventory(client: &Azure, target: &Target) -> Result<Vec<Item>, AppError> {
    if target.vm_id.is_none() {
        return Err(AppError::bad_request("请刷新虚拟机标识"));
    }
    let vm = target.current(client).await?;
    let props = &vm["properties"];
    if props["provisioningState"] != "Succeeded"
        || !matches!(
            machines::power(&props["instanceView"]),
            "running" | "stopped" | "deallocated"
        )
    {
        return Err(AppError::bad_request("虚拟机状态不稳定，暂不可删除"));
    }
    let owner = target.path()?;
    let sub = &target.scope.subscription;
    let mut items = Vec::new();
    let storage = &props["storageProfile"];
    for (i, disk) in std::iter::once(&storage["osDisk"])
        .chain(storage["dataDisks"].as_array().into_iter().flatten())
        .enumerate()
    {
        let kind = if i == 0 { "os" } else { "data" };
        let (item, _) = inspect(
            client,
            sub,
            &disk["managedDisk"]["id"],
            kind,
            &owner,
            option(&disk["deleteOption"])?,
        )
        .await?;
        items.push(item);
    }
    for link in props["networkProfile"]["networkInterfaces"]
        .as_array()
        .ok_or_else(|| AppError::bad_request("无法确认网卡列表"))?
    {
        let automatic =
            option(&link["properties"]["deleteOption"])? || option(&link["deleteOption"])?;
        let (item, nic) = inspect(client, sub, &link["id"], "nic", &owner, automatic).await?;
        let nic_id = item.id.clone();
        items.push(item);
        for config in nic["properties"]["ipConfigurations"]
            .as_array()
            .ok_or_else(|| AppError::bad_request("无法确认公网 IP 设置"))?
        {
            let pip = &config["properties"]["publicIPAddress"];
            if pip.is_null() {
                continue;
            }
            let config_id = config["id"].as_str().unwrap_or_default();
            let cascade =
                option(&pip["properties"]["deleteOption"])? || option(&pip["deleteOption"])?;
            if cascade {
                return Err(AppError::bad_request(
                    "网卡启用了公网 IP 自动删除，请先在 Azure 改为分离",
                ));
            }
            let (mut ip, _) = inspect(client, sub, &pip["id"], "ip", config_id, false).await?;
            ip.parent = Some(nic_id.clone());
            items.push(ip);
        }
    }
    Ok(items)
}

#[derive(Deserialize)]
pub(super) struct Delete {
    #[serde(flatten)]
    target: Target,
    confirm: String,
    resources: Vec<Item>,
    selected: Vec<String>,
}

pub(super) async fn preview(State(state): State<AppState>, Json(target): Json<Target>) -> Response {
    let client = target.scope.connect(&state).await?;
    Ok(Json(json!({"resources":inventory(&client,&target).await?})))
}

fn validate(current: &[Item], previous: &[Item], selected: &[String]) -> Result<(), AppError> {
    if current != previous {
        return Err(AppError::bad_request("关联资源已变化，请重新预览"));
    }
    if current
        .iter()
        .any(|i| i.automatic && !selected.contains(&i.id))
    {
        return Err(AppError::bad_request(
            "请确认 Azure 将自动删除的关联资源，或先在门户改为分离",
        ));
    }
    for id in selected {
        let item = current
            .iter()
            .find(|i| i.id == *id && i.selectable)
            .ok_or_else(|| AppError::bad_request("只能清理已确认归属的资源"))?;
        if item
            .parent
            .as_ref()
            .is_some_and(|nic| !selected.contains(nic))
        {
            return Err(AppError::bad_request("删除公网 IP 前需选择其网卡"));
        }
    }
    Ok(())
}

fn detached(resource: &Value, item: &Item) -> bool {
    if shared(resource)
        || !same(&resource["id"], &item.id)
        || identity(resource, &item.kind) != item.identity
        || item.identity.is_empty()
    {
        return false;
    }
    let props = &resource["properties"];
    match item.kind.as_str() {
        "os" | "data" => resource["managedBy"].is_null() && props["diskState"] == "Unattached",
        "nic" => {
            props["virtualMachine"].is_null()
                && props["privateEndpoint"].is_null()
                && props["ipConfigurations"].as_array().is_some_and(|ips| {
                    ips.iter().all(|ip| {
                        let pip = &ip["properties"]["publicIPAddress"];
                        matches!(option(&pip["properties"]["deleteOption"]), Ok(false))
                            && matches!(option(&pip["deleteOption"]), Ok(false))
                    })
                })
        }
        "ip" => {
            props["ipConfiguration"].is_null()
                && props["natGateway"].is_null()
                && props["linkedPublicIPAddress"].is_null()
        }
        _ => false,
    }
}

pub(super) fn absent(e: &AppError) -> bool {
    e.status == StatusCode::NOT_FOUND
        && matches!(
            e.code.as_str(),
            "ResourceNotFound" | "ResourceGroupNotFound" | "NotFound"
        )
}

pub(super) async fn wait_deleted(client: &Azure, path: &str) -> Result<(), AppError> {
    for _ in 0..10 {
        match client.get(path).await {
            Err(e) if absent(&e) => return Ok(()),
            Err(e) => return Err(e),
            Ok(_) => tokio::time::sleep(std::time::Duration::from_secs(3)).await,
        }
    }
    Err(unconfirmed("未确认资源删除，请在 Azure 中核查"))
}

async fn remove_item(client: &Azure, sub: &str, item: &Item) -> Result<(), AppError> {
    let path = resource_path(&item.id, sub, &item.kind)?;
    if !item.automatic {
        let resource = match client.get(&path).await {
            Ok(v) => v,
            Err(e) if absent(&e) => return Ok(()),
            Err(e) => return Err(e),
        };
        if !detached(&resource, item) {
            return Err(AppError::bad_request("资源仍在使用或标识已变化，已跳过"));
        }
        client.complete(Method::DELETE, &path, None).await?;
    }
    wait_deleted(client, &path).await
}

pub(super) async fn delete(State(state): State<AppState>, Json(input): Json<Delete>) -> Response {
    let target = input.target;
    if input.confirm != target.name {
        return Err(AppError::bad_request("虚拟机名称不匹配"));
    }
    let client = target.scope.connect(&state).await?;
    let path = target.path()?;
    let store = state.store.clone();
    let scope = target.scope.clone();
    let task = async move {
        let items = inventory(&client, &target).await?;
        validate(&items, &input.resources, &input.selected)?;
        let vm_path = format!("{}?api-version={COMPUTE}", target.path()?);
        client.complete(Method::DELETE, &vm_path, None).await?;
        wait_deleted(&client, &vm_path).await?;
        let login_error = store
            .save_azure_login(
                &target.scope.account_id,
                &target.scope.subscription,
                target.vm_id.as_deref().unwrap_or_default(),
                &target.path()?,
                None,
            )
            .err()
            .map(|_| "本地登录凭证清理失败");
        clean(
            &client,
            &target.scope.subscription,
            items,
            &input.selected,
            login_error,
        )
        .await
    };
    state
        .azure_jobs
        .run(&state, scope, path, "Azure.DeleteVM", task)
}

async fn clean(
    client: &Azure,
    sub: &str,
    items: Vec<Item>,
    selected: &[String],
    login_error: Option<&str>,
) -> Result<Value, AppError> {
    let mut results = vec![];
    let mut pending = vec![];
    for item in items {
        let (status, error) = if selected.contains(&item.id) {
            match remove_item(client, sub, &item).await {
                Ok(()) => ("Deleted", None),
                Err(e) => {
                    pending.push(item.clone());
                    ("Check", Some(e.message))
                }
            }
        } else {
            ("Retained", None)
        };
        results.push(json!({"id":item.id,"state":status,"error":error}));
    }
    let state = if !pending.is_empty() || login_error.is_some() {
        "Partial"
    } else {
        "Succeeded"
    };
    let mut result = json!({"state":state,"resources":results,"error":login_error});
    if !pending.is_empty() {
        result["_cleanup"] = json!(pending);
    }
    Ok(result)
}

#[derive(Deserialize)]
pub(super) struct Retry {
    #[serde(flatten)]
    scope: Scope,
    operation: String,
}

pub(super) async fn retry(State(state): State<AppState>, Json(input): Json<Retry>) -> Response {
    let (path, prior) = state.azure_jobs.lookup(&input.scope, &input.operation)?;
    // Only retry previously confirmed selections from the server's own result.
    let items: Vec<Item> = serde_json::from_value(prior["_cleanup"].clone())
        .map_err(|_| AppError::bad_request("没有可重试的清理项"))?;
    let client = input.scope.connect(&state).await?;
    state.azure_jobs.run(
        &state,
        input.scope.clone(),
        path,
        "Azure.RetryCleanup",
        async move {
            let ids = items.iter().map(|v| v.id.clone()).collect::<Vec<_>>();
            clean(
                &client,
                &input.scope.subscription,
                items,
                &ids,
                prior["error"].as_str(),
            )
            .await
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn retry_after_partial_cleanup_never_deletes_reattached_disks() {
        let first = disk();
        let retained = Item {
            id: format!("{}2", first.id),
            ..first.clone()
        };
        let failed = Azure::scripted(|method, _, _| {
            assert_eq!(method, Method::GET);
            Err(unconfirmed("timeout"))
        });
        let selected = vec![first.id.clone()];
        let result = clean(&failed, "s", vec![first.clone(), retained], &selected, None)
            .await
            .unwrap();
        assert_eq!(result["state"], "Partial");
        assert_eq!(result["resources"][1]["state"], "Retained");
        let pending: Vec<Item> = serde_json::from_value(result["_cleanup"].clone()).unwrap();
        assert_eq!(pending, vec![first.clone()]);
        let busy = Azure::scripted(move |method, _, _| {
            assert_eq!(method, Method::GET);
            Ok(
                json!({"id":first.id,"properties":{"uniqueId":first.identity,"diskState":"Attached"},"managedBy":"another-vm"}),
            )
        });
        assert_eq!(
            clean(&busy, "s", pending.clone(), &selected, None)
                .await
                .unwrap()["state"],
            "Partial"
        );
        let absent = Azure::scripted(|method, _, _| {
            assert_eq!(method, Method::GET);
            Err(AppError {
                code: "ResourceNotFound".into(),
                ..AppError::not_found("gone")
            })
        });
        assert_eq!(
            clean(&absent, "s", pending, &selected, None).await.unwrap()["state"],
            "Succeeded"
        );
    }
    fn disk() -> Item {
        Item {
            kind: "os".into(),
            id: "/subscriptions/s/resourceGroups/g/providers/Microsoft.Compute/disks/d".into(),
            identity: "old".into(),
            selectable: true,
            automatic: false,
            parent: None,
        }
    }
    #[test]
    fn reject_outside_scope_changed_or_mandatory_resources() {
        let mut item = disk();
        assert!(resource_path(&item.id, "s", "os").is_ok());
        assert!(resource_path(&item.id, "other", "os").is_err());
        assert!(resource_path(&item.id, "s", "ip").is_err());
        assert!(resource_path(&item.id.replace("/d", "/../d"), "s", "os").is_err());
        let before = [item.clone()];
        assert!(validate(&before, &before, &["unknown".into()]).is_err());
        item.automatic = true;
        assert!(validate(&[item.clone()], &before, &[]).is_err());
        let auto = [item.clone()];
        assert!(validate(&auto, &auto, &[]).is_err());
        assert!(validate(&auto, &auto, &[item.id]).is_ok());
    }
    #[test]
    fn never_delete_shared_reattached_or_recreated_disk() {
        let item = disk();
        let mut data =
            json!({"id":item.id,"properties":{"uniqueId":"old","diskState":"Unattached"}});
        assert!(detached(&data, &item));
        data["managedBy"] = json!("otherVM");
        assert!(!detached(&data, &item));
        data["managedBy"] = Value::Null;
        data["properties"]["maxShares"] = json!(2);
        assert!(!detached(&data, &item));
        data["properties"]["maxShares"] = json!(1);
        data["properties"]["uniqueId"] = json!("replacement");
        assert!(!detached(&data, &item));
    }
}
