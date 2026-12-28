use super::{
    addresses::{public_ip, simple_nic},
    cleanup::{absent, resource_path, wait_deleted},
    client::*,
    machines::Target,
    *,
};
use reqwest::Method;

fn idle(v: &Value) -> bool {
    let p = &v["properties"];
    [
        "ipConfiguration",
        "natGateway",
        "linkedPublicIPAddress",
        "servicePublicIPAddress",
    ]
    .iter()
    .all(|key| p[*key].is_null())
}
pub(super) fn summary(v: &Value) -> Value {
    let p = &v["properties"];
    json!({"id":v["id"],"name":v["name"],"group":v["id"].as_str().and_then(|s|s.split('/').nth(4)),
        "region":v["location"],"address":p["ipAddress"],"version":p["publicIPAddressVersion"],"sku":v["sku"]["name"],
        "meter":super::retail::ip_meter(v),
        "zones":v["zones"],"allocation":p["publicIPAllocationMethod"],"state":p["provisioningState"],"etag":v["etag"],"identity":p["resourceGuid"],
        "idle":idle(v),"manageable":public_ip(v).is_some() && v["sku"]["tier"]!="Global" && v["etag"].is_string(),
        "binding":p["ipConfiguration"]["id"].as_str().or_else(||p["natGateway"]["id"].as_str()).or_else(||p["linkedPublicIPAddress"]["id"].as_str())})
}
pub(super) async fn list(State(state): State<AppState>, Json(scope): Json<Scope>) -> Response {
    let client = scope.connect(&state).await?;
    let all = client
        .list(&format!(
            "/subscriptions/{}/providers/Microsoft.Network/publicIPAddresses?api-version={NETWORK}",
            scope.subscription
        ))
        .await?;
    Ok(Json(json!(all.iter().map(summary).collect::<Vec<_>>())))
}

#[derive(Deserialize)]
pub(super) struct Mutation {
    #[serde(flatten)]
    scope: Scope,
    action: String,
    group: String,
    name: String,
    region: String,
    zone: Option<String>,
    address: Option<Value>,
    confirm: Option<String>,
}
fn verify(current: &Value, expected: &Value) -> Result<(), AppError> {
    let info = summary(current);
    if info["manageable"] != true || &info != expected {
        return Err(AppError::bad_request(
            "地址状态、标识或关联关系已变化，请刷新后再操作",
        ));
    }
    Ok(())
}
pub(super) async fn change(State(state): State<AppState>, Json(input): Json<Mutation>) -> Response {
    let client = input.scope.connect(&state).await?;
    region(&input.region)?;
    let id = format!(
        "{}/providers/Microsoft.Network/publicIPAddresses/{}",
        input.scope.group(&input.group)?,
        segment(&input.name)?
    );
    let path = resource_path(&id, &input.scope.subscription, "ip")?;
    let create = match input.action.as_str() {
        "create" => true,
        "release" => false,
        _ => return Err(AppError::bad_request("未知操作")),
    };
    let scope = input.scope.clone();
    let audit = if create {
        "Azure.CreateIP"
    } else {
        "Azure.ReleaseIP"
    };
    let task = async move {
        if create {
            match client.get(&path).await {
                Err(e) if absent(&e) => (),
                Err(e) => return Err(e),
                Ok(_) => return Err(AppError::bad_request("同名公网 IP 已存在，已取消创建")),
            };
            let mut body = json!({"location":input.region,"sku":{"name":"Standard","tier":"Regional"},"properties":{"publicIPAllocationMethod":"Static","publicIPAddressVersion":"IPv4"}});
            if let Some(zone) = input.zone {
                if !matches!(zone.as_str(), "1" | "2" | "3") {
                    return Err(AppError::bad_request("无效可用区"));
                }
                body["zones"] = json!([zone]);
            }
            client.complete(Method::PUT, &path, Some(&body)).await?;
            if public_ip(&client.get(&path).await?).is_none() {
                return Err(unconfirmed("请刷新列表核查新地址"));
            }
        } else {
            let ip = client.get(&path).await?;
            verify(
                &ip,
                &input
                    .address
                    .ok_or_else(|| AppError::bad_request("缺少地址预览"))?,
            )?;
            if !idle(&ip)
                || input.confirm.is_none()
                || input.confirm.as_deref() != ip["properties"]["ipAddress"].as_str()
            {
                return Err(AppError::bad_request(
                    "仅可释放已输入地址确认的空闲标准公网 IPv4",
                ));
            }
            client.complete(Method::DELETE, &path, None).await?;
            wait_deleted(&client, &path).await?;
        }
        Ok(json!({"state":"Succeeded"}))
    };
    state.azure_jobs.run(&state, scope, id, audit, task)
}

#[derive(Deserialize)]
pub(super) struct Associate {
    #[serde(flatten)]
    target: Target,
    address: Value,
    attach: bool,
    confirm: String,
}
fn set_link(nic: &mut Value, ip: &Value, attach: bool) -> Result<(), AppError> {
    let config = &mut nic["properties"]["ipConfigurations"][0];
    let same = |a: &Value, b: &Value| {
        a.as_str()
            .zip(b.as_str())
            .is_some_and(|(x, y)| !x.is_empty() && x.eq_ignore_ascii_case(y))
    };
    if attach {
        if !idle(ip) || !config["properties"]["publicIPAddress"].is_null() {
            return Err(AppError::bad_request(
                "地址或网卡已被占用。如需更换，请在实例中选择更换公网 IPv4",
            ));
        }
        config["properties"]["publicIPAddress"] = json!({"id":ip["id"]});
    } else {
        if !same(&config["properties"]["publicIPAddress"]["id"], &ip["id"])
            || !same(&ip["properties"]["ipConfiguration"]["id"], &config["id"])
        {
            return Err(AppError::bad_request("此地址与虚拟机不匹配"));
        }
        config["properties"]
            .as_object_mut()
            .unwrap()
            .remove("publicIPAddress");
    }
    Ok(())
}
pub(super) async fn associate(
    State(state): State<AppState>,
    Json(input): Json<Associate>,
) -> Response {
    let target = input.target;
    if target.vm_id.is_none() || target.name != input.confirm {
        return Err(AppError::bad_request("请确认虚拟机名称"));
    }
    let client = target.scope.connect(&state).await?;
    let path = target.path()?;
    state.azure_jobs.run(
        &state,
        target.scope.clone(),
        path.clone(),
        if input.attach {
            "Azure.AttachIP"
        } else {
            "Azure.DetachIP"
        },
        async move {
            let vm = target.current(&client).await?;
            let nics = &vm["properties"]["networkProfile"]["networkInterfaces"];
            if !nics.as_array().is_some_and(|v| v.len() == 1) {
                return Err(AppError::bad_request("只支持普通单网卡虚拟机"));
            }
            let sub = &target.scope.subscription;
            let nic_path = resource_path(nics[0]["id"].as_str().unwrap_or_default(), sub, "nic")?;
            let ip_path =
                resource_path(input.address["id"].as_str().unwrap_or_default(), sub, "ip")?;
            let (nic, ip) = tokio::try_join!(client.get(&nic_path), client.get(&ip_path))?;
            verify(&ip, &input.address)?;
            let mut nic = nic;
            simple_nic(&nic, &path)?;
            if nic["location"] != ip["location"] {
                return Err(AppError::bad_request("地址和网卡不在同一区域"));
            }
            set_link(&mut nic, &ip, input.attach)?;
            client.complete(Method::PUT, &nic_path, Some(&nic)).await?;
            let (updated, current) = tokio::try_join!(client.get(&nic_path), client.get(&ip_path))?;
            let config = &updated["properties"]["ipConfigurations"][0];
            let linked = &config["properties"]["publicIPAddress"]["id"];
            let same = |a: &Value, b: &Value| {
                a.as_str()
                    .zip(b.as_str())
                    .is_some_and(|(a, b)| !a.is_empty() && a.eq_ignore_ascii_case(b))
            };
            if current["properties"]["resourceGuid"] != ip["properties"]["resourceGuid"]
                || (input.attach
                    && (!same(linked, &ip["id"])
                        || !same(
                            &current["properties"]["ipConfiguration"]["id"],
                            &config["id"],
                        )))
                || (!input.attach && (!linked.is_null() || !idle(&current)))
            {
                return Err(unconfirmed("请核查网卡与公网 IP 的实际绑定状态"));
            }
            Ok(json!({"state":"Succeeded"}))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_attach_unused_and_only_detach_the_observed_pair() {
        let mut nic = json!({"properties":{"ipConfigurations":[{"id":"config","properties":{"privateIPAddress":"10.0.0.5"}}]}});
        let mut ip = json!({"id":"address","properties":{}});
        set_link(&mut nic, &ip, true).unwrap();
        assert!(set_link(&mut nic, &ip, true).is_err());
        ip["properties"]["ipConfiguration"] = json!({"id":"other"});
        assert!(set_link(&mut nic, &ip, false).is_err());
        assert!(!idle(&ip));
        ip["properties"]["ipConfiguration"]["id"] = json!("CONFIG");
        set_link(&mut nic, &ip, false).unwrap();
        let props = &nic["properties"]["ipConfigurations"][0]["properties"];
        assert!(props["publicIPAddress"].is_null());
        assert_eq!(props["privateIPAddress"], "10.0.0.5");
        assert!(!idle(&json!({"properties":{"natGateway":{"id":"busy"}}})));
    }
}
