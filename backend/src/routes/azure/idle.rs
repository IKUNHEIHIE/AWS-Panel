use super::{
    cleanup::{resource_path, wait_deleted, DISK},
    client::{Azure, COMPUTE, NETWORK},
    machines::{self, Power, Target},
    public_ips, *,
};
use reqwest::Method;
use std::collections::HashMap;

fn disk(v: &Value) -> Option<Value> {
    let p = &v["properties"];
    if p["diskState"] != "Unattached"
        || !v["managedBy"].is_null()
        || !(v["managedByExtended"].is_null()
            || v["managedByExtended"].as_array().is_some_and(Vec::is_empty))
        || !(p["maxShares"].is_null() || p["maxShares"] == 1)
        || p["provisioningState"] != "Succeeded"
    {
        return None;
    }
    let id = v["id"].as_str()?;
    Some(
        json!({"id":id,"name":v["name"],"group":id.split('/').nth(4)?,
        "region":v["location"],"sku":v["sku"]["name"],"gb":p["diskSizeGB"],
        "tier":p["tier"],"identity":p["uniqueId"],"created":p["timeCreated"]}),
    )
}

async fn collect(client: &Azure, sub: &str) -> Value {
    let prefix = format!("/subscriptions/{sub}/providers");
    let vm = format!("{prefix}/Microsoft.Compute/virtualMachines?api-version={COMPUTE}");
    let states = format!("{vm}&statusOnly=true");
    let ip = format!("{prefix}/Microsoft.Network/publicIPAddresses?api-version={NETWORK}");
    let (list, status, addresses, volumes) = tokio::join!(
        client.list(&vm),
        client.list(&states),
        client.list(&ip),
        disks(client, sub)
    );
    report(list.as_deref(), &status, &addresses, &volumes)
}

type Records = Result<Vec<Value>, AppError>;

pub(super) async fn disks(client: &Azure, sub: &str) -> Records {
    client
        .list(&format!(
            "/subscriptions/{sub}/providers/Microsoft.Compute/disks?api-version={DISK}"
        ))
        .await
}

// The overview can reuse all three lists already fetched for VM inventory.
pub(super) fn report(
    list: Result<&[Value], &AppError>,
    status: &Records,
    addresses: &Records,
    volumes: &Records,
) -> Value {
    fn read<'a>(errors: &mut Value, kind: &str, data: Result<&'a [Value], &AppError>) -> &'a [Value] {
        data.unwrap_or_else(|e| {
            errors[kind] = json!(e.code);
            &[]
        })
    }
    let mut errors = json!({});
    let vms = read(&mut errors, "vm", list);
    let status = read(&mut errors, "power", status.as_deref());
    let ips = read(&mut errors, "ip", addresses.as_deref());
    let disks = read(&mut errors, "disk", volumes.as_deref());
    let powers: HashMap<_, _> = status
        .iter()
        .filter_map(|v| Some((v["id"].as_str()?.to_lowercase(), v)))
        .collect();
    let mut unknown = 0;
    let machines: Vec<_> = vms
        .iter()
        .filter_map(|v| {
            let id = v["id"].as_str()?;
            let p = &v["properties"];
            let state = powers
                .get(&id.to_lowercase())
                .filter(|view| {
                    view["properties"]["vmId"].is_null() || view["properties"]["vmId"] == p["vmId"]
                })
                .map(|view| machines::power(&view["properties"]["instanceView"]))
                .unwrap_or("unknown");
            if state == "unknown" {
                unknown += 1;
            }
            Some(
                json!({"id":id,"name":v["name"],"group":id.split('/').nth(4),"region":v["location"],
            "vm_id":p["vmId"],"size":p["hardwareProfile"]["vmSize"],"state":state,
            "spot":p["priority"]=="Spot","os":p["storageProfile"]["osDisk"]["osType"]}),
            )
        })
        .collect();
    if unknown > 0 || machines.len() != vms.len() {
        errors["unknown"] = json!(unknown + vms.len() - machines.len());
    }
    let ips: Vec<_> = ips
        .iter()
        .map(public_ips::summary)
        .filter(|v| v["idle"] == true && v["version"] == "IPv4" && v["state"] == "Succeeded")
        .collect();
    let disks: Vec<_> = disks.iter().filter_map(disk).collect();
    json!({"machines":machines,"ips":ips,"disks":disks,"errors":errors})
}

pub(super) async fn scan(State(state): State<AppState>, Json(scope): Json<Scope>) -> Response {
    let client = scope.connect(&state).await?;
    Ok(Json(collect(&client, &scope.subscription).await))
}

#[derive(Deserialize)]
pub(super) struct Cleanup {
    #[serde(flatten)]
    scope: Scope,
    kind: String,
    item: Value,
    confirm: String,
}

async fn delete_disk(client: &Azure, path: &str, expected: &Value) -> Result<Value, AppError> {
    let current = client.get(path).await?;
    if disk(&current).as_ref() != Some(expected)
        || !expected["identity"]
            .as_str()
            .is_some_and(|id| !id.is_empty())
    {
        return Err(AppError::bad_request(
            "磁盘已挂载、处于共享状态或标识发生变化，请重新扫描",
        ));
    }
    client.complete(Method::DELETE, path, None).await?;
    wait_deleted(client, path).await?;
    Ok(json!({"state":"Succeeded"}))
}

pub(super) async fn clean(State(state): State<AppState>, Json(input): Json<Cleanup>) -> Response {
    let Cleanup {
        scope,
        item,
        kind,
        confirm,
    } = input;
    let name = item["name"].as_str().unwrap_or_default();
    let group = item["group"].as_str().unwrap_or_default();
    let id = item["id"].as_str().unwrap_or_default();
    if name.is_empty() || confirm != name {
        return Err(AppError::bad_request("请输入完整资源名确认"));
    }
    let base = scope.group(group)?;
    let name = segment(name)?;
    if kind == "vm" && item["state"] == "stopped" {
        let vm_id = item["vm_id"]
            .as_str()
            .filter(|v| !v.is_empty())
            .ok_or_else(|| AppError::bad_request("缺少虚拟机标识"))?;
        let target = Target {
            scope,
            group: group.to_string(),
            name: name.to_string(),
            vm_id: Some(vm_id.into()),
        };
        if !id.eq_ignore_ascii_case(&target.path()?) {
            return Err(AppError::bad_request("虚拟机范围不匹配"));
        }
        return machines::change(state, target, Power::Deallocate, true).await;
    }
    if kind != "disk"
        || !id.eq_ignore_ascii_case(&format!("{base}/providers/Microsoft.Compute/disks/{name}"))
    {
        return Err(AppError::bad_request("磁盘范围不匹配"));
    }
    let path = resource_path(id, &scope.subscription, "data")?;
    let client = scope.connect(&state).await?;
    state.azure_jobs.run(
        &state,
        scope,
        id.to_owned(),
        "Azure.DeleteIdleDisk",
        async move { delete_disk(&client, &path, &item).await },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    fn volume() -> Value {
        json!({"id":"/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Compute/disks/data",
            "name":"data","location":"eastus","properties":{"diskState":"Unattached","provisioningState":"Succeeded","uniqueId":"old","diskSizeGB":64}})
    }
    #[tokio::test]
    async fn partial_scan_distinguishes_stopped_from_deallocated() {
        let client = Azure::scripted(|method, path, _| {
            assert_eq!(method, Method::GET);
            if path.contains("/disks?") {
                return Err(AppError::bad_request("denied"));
            }
            if path.contains("/publicIPAddresses?") {
                return Ok(json!({"value":[
                {"properties":{"provisioningState":"Succeeded","publicIPAddressVersion":"IPv4","natGateway":{"id":"used"}}},
                {"properties":{"provisioningState":"Succeeded","publicIPAddressVersion":"IPv6"}},
                {"properties":{"provisioningState":"Succeeded","publicIPAddressVersion":"IPv4"}}]}));
            }
            if path.contains("statusOnly") {
                return Ok(json!({"value":[
                {"id":"A","properties":{"instanceView":{"statuses":[{"code":"PowerState/stopped"}]}}},
                {"id":"B","properties":{"instanceView":{"statuses":[{"code":"PowerState/deallocated"}]}}}]}));
            }
            Ok(json!({"value":[{"id":"a"},{"id":"b"},{"id":"c"}]}))
        });
        let scan = collect(&client, "sub").await;
        assert_eq!(scan["errors"]["disk"], "BAD_REQUEST");
        assert_eq!(scan["errors"]["unknown"], 1);
        assert_eq!(scan["ips"].as_array().unwrap().len(), 1);
        assert_eq!(scan["machines"][0]["state"], "stopped");
        assert_eq!(scan["machines"][1]["state"], "deallocated");
    }
    #[tokio::test]
    async fn deletes_verified_disk_once_and_confirms_absence() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let step = AtomicUsize::new(0);
        let c = Azure::scripted(move |method, url, _| {
            assert!(url.ends_with("/disk"));
            match (step.fetch_add(1, Ordering::SeqCst), method) {
                (0, Method::GET) => Ok(volume()),
                (1, Method::DELETE) => Ok(json!({})),
                (2, Method::GET) => Err(AppError {
                    code: "ResourceNotFound".into(),
                    ..AppError::not_found("gone")
                }),
                other => panic!("unexpected request: {other:?}"),
            }
        });
        let result = delete_disk(&c, "/disk", &disk(&volume()).unwrap())
            .await
            .unwrap();
        assert_eq!(result["state"], "Succeeded");
    }
    #[tokio::test]
    async fn never_delete_changed_shared_attached_or_unidentified_disk() {
        let original = disk(&volume()).unwrap();
        for key in [
            "/managedBy",
            "/managedByExtended",
            "/properties/diskState",
            "/properties/maxShares",
            "/properties/uniqueId",
            "/properties/provisioningState",
        ] {
            let mut v = volume();
            if key == "/managedBy" {
                v["managedBy"] = json!("vm");
            } else if key == "/managedByExtended" {
                v["managedByExtended"] = json!(["vm"]);
            } else {
                v["properties"][key.rsplit('/').next().unwrap()] = json!("changed");
            }
            let c = Azure::scripted(move |method, _, _| {
                assert_eq!(method, Method::GET);
                Ok(v.clone())
            });
            assert!(delete_disk(&c, "/disk", &original).await.is_err());
        }
    }
}
