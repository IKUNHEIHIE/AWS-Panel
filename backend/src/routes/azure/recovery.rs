use super::{
    cleanup::{absent, resource_path},
    client::*,
    *,
};
use std::collections::BTreeMap;

#[derive(Deserialize)]
pub(super) struct Check {
    #[serde(flatten)]
    scope: Scope,
    group: String,
    deployment: String,
}

fn track(ids: &mut BTreeMap<String, (String, String)>, group: &str, v: &Value) {
    let Some(id) = v.as_str() else { return };
    if !id
        .to_lowercase()
        .starts_with(&format!("{group}/providers/").to_lowercase())
    {
        return;
    }
    let kind = match id
        .split('/')
        .nth(7)
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "virtualmachines" => "vm",
        "disks" => "os",
        "publicipaddresses" => "ip",
        "networkinterfaces" => "nic",
        "networksecuritygroups" => "nsg",
        "virtualnetworks" => "vnet",
        _ => return,
    };
    ids.insert(id.to_lowercase(), (id.into(), kind.into()));
}

pub(super) async fn resources(State(state): State<AppState>, Json(input): Json<Check>) -> Response {
    let group = input.scope.group(&input.group)?;
    guid(
        input
            .deployment
            .strip_prefix("awspanel-")
            .unwrap_or_default(),
    )?;
    let client = input.scope.connect(&state).await?;
    inspect(&client, &input, &group).await
}

async fn inspect(client: &Azure, input: &Check, group: &str) -> Response {
    let base = format!(
        "{group}/providers/Microsoft.Resources/deployments/{}",
        segment(&input.deployment)?
    );
    let dpath = format!("{base}?api-version={RESOURCES}");
    let opath = format!("{base}/operations?api-version={RESOURCES}");
    let (deployment, operations) = tokio::join!(client.get(&dpath), client.list(&opath));
    let mut ids = BTreeMap::new();
    let mut incomplete = operations.is_err() || deployment.is_err();
    for op in operations.unwrap_or_default() {
        track(&mut ids, group, &op["properties"]["targetResource"]["id"]);
    }
    if let Ok(d) = deployment {
        for r in d["properties"]["outputResources"]
            .as_array()
            .into_iter()
            .flatten()
        {
            track(&mut ids, group, &r["id"]);
        }
    }
    if incomplete && ids.is_empty() {
        return Err(AppError::bad_request(
            "无法获取原部署的资源记录，请检查部署状态和权限",
        ));
    }
    let mut results = vec![];
    let mut seen = std::collections::HashSet::new();
    while let Some((key, (id, kind))) = ids.pop_first() {
        if !seen.insert(key) {
            continue;
        }
        let Ok(path) = resource_path(&id, &input.scope.subscription, &kind) else {
            incomplete = true;
            continue;
        };
        let status = match client.get(&path).await {
            Ok(v) => {
                if kind == "vm" {
                    track(
                        &mut ids,
                        group,
                        &v["properties"]["storageProfile"]["osDisk"]["managedDisk"]["id"],
                    );
                }
                "Present"
            }
            Err(e) if absent(&e) => "Absent",
            Err(_) => {
                incomplete = true;
                "Unknown"
            }
        };
        results.push(json!({"id":id,"state":status}));
    }
    Ok(Json(json!({"resources":results,"partial":incomplete})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn failed_deployment_distinguishes_remaining_absent_and_timeout() {
        let client = Azure::scripted(|method, url, _| {
            assert_eq!(method, reqwest::Method::GET);
            let root = "/subscriptions/s/resourceGroups/g/providers/Microsoft.Network";
            if url.contains("/operations?") {
                let operations = [
                    "networkInterfaces/a",
                    "publicIPAddresses/b",
                    "networkSecurityGroups/c",
                ]
                .map(
                    |name| json!({"properties":{"targetResource":{"id":format!("{root}/{name}")}}}),
                );
                return Ok(json!({"value":operations}));
            }
            if url.contains("deployments/") {
                return Ok(json!({"properties":{"provisioningState":"Failed"}}));
            }
            if url.contains("networkInterfaces/") {
                return Ok(json!({}));
            }
            if url.contains("publicIPAddresses/") {
                return Err(AppError {
                    code: "ResourceNotFound".into(),
                    ..AppError::not_found("absent")
                });
            }
            Err(unconfirmed("timeout"))
        });
        let check: Check = serde_json::from_value(
            json!({"account_id":"a","subscription":"s","group":"g","deployment":"demo"}),
        )
        .unwrap();
        let Json(v) = inspect(&client, &check, "/subscriptions/s/resourceGroups/g")
            .await
            .unwrap();
        assert_eq!(v["partial"], true);
        for (resource, expected) in [
            ("networkInterfaces", "Present"),
            ("publicIPAddresses", "Absent"),
            ("networkSecurityGroups", "Unknown"),
        ] {
            assert!(v["resources"].as_array().unwrap().iter().any(|r| r["id"]
                .as_str()
                .unwrap()
                .contains(resource)
                && r["state"] == expected));
        }
    }
    #[test]
    fn failed_deployment_deduplicates_and_limits_scope() {
        let mut ids = BTreeMap::new();
        let group = "/subscriptions/s/resourceGroups/sample";
        let id = format!("{group}/providers/Microsoft.Network/networkInterfaces/demo");
        for v in [
            id.clone(),
            id.to_uppercase(),
            id.replace("sample", "sample2"),
            id.replace("networkInterfaces", "other"),
        ] {
            track(&mut ids, group, &json!(v));
        }
        assert_eq!(ids.len(), 1);
        assert_eq!(ids.values().next().unwrap().1, "nic");
    }
}
