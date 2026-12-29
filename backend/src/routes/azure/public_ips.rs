use super::{
    addresses::{config_index, public_ip},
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
    version: Option<String>,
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
fn allocation(input: &Mutation) -> Result<Value, AppError> {
    // Existing callers of the IPv4-only endpoint did not send a version.
    allocation_body(
        &input.region,
        input.zone.as_deref(),
        input.version.as_deref().unwrap_or("IPv4"),
    )
}
pub(super) fn allocation_body(
    region: &str,
    zone: Option<&str>,
    version: &str,
) -> Result<Value, AppError> {
    if !matches!(version, "IPv4" | "IPv6") {
        return Err(AppError::bad_request("无效的公网 IP 版本"));
    }
    let mut body = json!({"location":region,"sku":{"name":"Standard","tier":"Regional"},
        "properties":{"publicIPAllocationMethod":"Static","publicIPAddressVersion":version}});
    if let Some(zone) = zone {
        if !matches!(zone, "1" | "2" | "3") {
            return Err(AppError::bad_request("无效可用区"));
        }
        body["zones"] = json!([zone]);
    }
    Ok(body)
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
            let body = allocation(&input)?;
            client.complete(Method::PUT, &path, Some(&body)).await?;
            let created = client.get(&path).await?;
            if public_ip(&created).is_none()
                || created["properties"]["publicIPAddressVersion"]
                    != body["properties"]["publicIPAddressVersion"]
            {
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
                    "仅可释放地址未变化的空闲标准公网 IP，请刷新后重试",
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
fn set_link(nic: &mut Value, vm: &str, ip: &Value, attach: bool) -> Result<(), AppError> {
    let index = config_index(
        nic,
        vm,
        ip["properties"]["publicIPAddressVersion"]
            .as_str()
            .unwrap_or_default(),
    )?;
    let config = &mut nic["properties"]["ipConfigurations"][index];
    let same = |a: &Value, b: &Value| {
        a.as_str()
            .zip(b.as_str())
            .is_some_and(|(x, y)| !x.is_empty() && x.eq_ignore_ascii_case(y))
    };
    if attach {
        if !idle(ip) || !config["properties"]["publicIPAddress"].is_null() {
            return Err(AppError::bad_request("地址或网卡的对应 IP 配置已被占用"));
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
        return Err(AppError::bad_request(
            "虚拟机标识缺失或名称不一致，请刷新后重试",
        ));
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
            if nic["location"] != ip["location"] {
                return Err(AppError::bad_request("地址和网卡不在同一区域"));
            }
            set_link(&mut nic, &path, &ip, input.attach)?;
            client.complete(Method::PUT, &nic_path, Some(&nic)).await?;
            let (updated, current) = tokio::try_join!(client.get(&nic_path), client.get(&ip_path))?;
            let index = config_index(
                &updated,
                &path,
                ip["properties"]["publicIPAddressVersion"]
                    .as_str()
                    .unwrap_or_default(),
            )
            .map_err(|_| unconfirmed("请核查网卡与公网 IP 的实际绑定状态"))?;
            let config = &updated["properties"]["ipConfigurations"][index];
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
    fn static_v6_addresses_are_free_and_can_only_link_to_v6_configs() {
        let mut input: Mutation =
            serde_json::from_value(json!({"account_id":"account","subscription":"sub",
            "action":"create","group":"group","name":"name","region":"eastus","zone":"1"}))
            .unwrap();
        assert_eq!(
            allocation(&input).unwrap()["properties"]["publicIPAddressVersion"],
            "IPv4"
        );
        input.version = Some("invalid".into());
        assert!(allocation(&input).is_err());
        input.version = Some("IPv6".into());
        let mut ip = allocation(&input).unwrap();
        assert_eq!(ip["properties"]["publicIPAddressVersion"], "IPv6");
        assert_eq!(ip["zones"], json!(["1"]));
        ip["id"] = json!("address");
        ip["etag"] = json!("etag");
        ip["properties"]["provisioningState"] = json!("Succeeded");
        ip["properties"]["resourceGuid"] = json!("guid");
        ip["properties"]["ipAddress"] = json!("192.0.2.1");
        assert!(!summary(&ip)["manageable"].as_bool().unwrap());
        ip["properties"]["ipAddress"] = json!("2001:db8::42");
        assert_eq!(summary(&ip)["manageable"], true);
        assert_eq!(summary(&ip)["meter"], "IPv6");
        let v4 = json!({"id":"cfg4","properties":{"privateIPAddressVersion":"IPv4",
            "primary":true,"subnet":{"id":"sub"},"publicIPAddress":{"id":"keep"}}});
        let v6 = json!({"id":"cfg6","properties":{"privateIPAddressVersion":"IPv6",
            "primary":false,"subnet":{"id":"sub"}}});
        let mut nic = json!({"properties":{"virtualMachine":{"id":"vm"},"provisioningState":"Succeeded","ipConfigurations":[v4]}});
        assert!(set_link(&mut nic, "vm", &ip, true).is_err());
        nic["properties"]["ipConfigurations"] = json!([v4, v6]);
        let original = nic.clone();
        set_link(&mut nic, "vm", &ip, true).unwrap();
        assert_eq!(nic["properties"]["ipConfigurations"][0], v4);
        assert_eq!(
            nic["properties"]["ipConfigurations"][1]["properties"]["publicIPAddress"]["id"],
            "address"
        );
        ip["properties"]["ipConfiguration"] = json!({"id":"cfg6"});
        set_link(&mut nic, "vm", &ip, false).unwrap();
        assert_eq!(nic, original);
    }
    #[test]
    fn only_attach_unused_and_only_detach_the_observed_pair() {
        let mut nic = json!({"properties":{"virtualMachine":{"id":"vm"},"provisioningState":"Succeeded","ipConfigurations":[{"id":"config","properties":{"subnet":{"id":"sub"},"privateIPAddress":"10.0.0.5"}}]}});
        let mut ip = json!({"id":"address","properties":{"publicIPAddressVersion":"IPv4"}});
        set_link(&mut nic, "vm", &ip, true).unwrap();
        assert!(set_link(&mut nic, "vm", &ip, true).is_err());
        ip["properties"]["ipConfiguration"] = json!({"id":"other"});
        assert!(set_link(&mut nic, "vm", &ip, false).is_err());
        assert!(!idle(&ip));
        ip["properties"]["ipConfiguration"]["id"] = json!("CONFIG");
        set_link(&mut nic, "vm", &ip, false).unwrap();
        let props = &nic["properties"]["ipConfigurations"][0]["properties"];
        assert!(props["publicIPAddress"].is_null());
        assert_eq!(props["privateIPAddress"], "10.0.0.5");
        assert!(!idle(&json!({"properties":{"natGateway":{"id":"busy"}}})));
    }
}
