use super::{cleanup::resource_path, client::*, machines::Target, *};
use serde::Serialize;

#[derive(Deserialize, Serialize, PartialEq)]
pub(super) struct Address {
    id: String,
    address: String,
    identity: String,
}

pub(super) fn public_ip(data: &Value) -> Option<Address> {
    let p = &data["properties"];
    if data["sku"]["name"] != "Standard"
        || p["publicIPAllocationMethod"] != "Static"
        || p["provisioningState"] != "Succeeded"
        || !p["natGateway"].is_null()
        || !p["linkedPublicIPAddress"].is_null()
        || !p["servicePublicIPAddress"].is_null()
        || !p["publicIPPrefix"].is_null()
    {
        return None;
    }
    let address = p["ipAddress"].as_str()?.parse::<std::net::IpAddr>().ok()?;
    let version = if address.is_ipv4() { "IPv4" } else { "IPv6" };
    if p["publicIPAddressVersion"] != version {
        return None;
    }
    Some(Address {
        id: data["id"].as_str()?.to_owned(),
        address: address.to_string(),
        identity: p["resourceGuid"]
            .as_str()
            .filter(|v| !v.is_empty())?
            .to_owned(),
    })
}

fn candidate(old: &Value, new: &Value) -> Option<Address> {
    if old["properties"]["publicIPAddressVersion"] != "IPv4"
        || new["properties"]["publicIPAddressVersion"] != "IPv4"
        || old["location"] != new["location"]
        || old["zones"] != new["zones"]
        || old["sku"] != new["sku"]
        || !new["properties"]["ipConfiguration"].is_null()
    {
        return None;
    }
    let a = public_ip(new)?;
    let b = public_ip(old)?;
    (a.identity != b.identity && a.address != b.address).then_some(a)
}

fn verify_link(data: &Value, expected: &str) -> Result<(), AppError> {
    if data
        .as_str()
        .is_some_and(|v| !v.is_empty() && v.eq_ignore_ascii_case(expected))
    {
        Ok(())
    } else {
        Err(AppError::bad_request("IP 或网卡已变化，请重新查询"))
    }
}

// Only mutate a single ordinary IPv4 configuration or one member of a dual-stack pair.
// Azure may return the secondary configuration first.
pub(super) fn config_index(nic: &Value, vm: &str, version: &str) -> Result<usize, AppError> {
    config_index_inner(nic, vm, version, false)
}

// Allocation only writes an empty slot. The other family keeps its entire
// configuration, including any public IP deletion policy.
pub(super) fn primary_for_allocation(nic: &Value, vm: &str) -> Result<usize, AppError> {
    config_index_inner(nic, vm, "IPv4", true)
}

fn config_index_inner(
    nic: &Value,
    vm: &str,
    version: &str,
    allocating: bool,
) -> Result<usize, AppError> {
    let p = &nic["properties"];
    verify_link(&p["virtualMachine"]["id"], vm)?;
    let unsupported =
        || AppError::bad_request("仅支持普通单网卡的 IPv4 或双栈配置，请核对地址版本");
    let configs = p["ipConfigurations"].as_array().ok_or_else(unsupported)?;
    if p["provisioningState"] != "Succeeded"
        || !(1..=2).contains(&configs.len())
        || !p["privateEndpoint"].is_null()
    {
        return Err(unsupported());
    }
    let mut v4 = None;
    let mut v6 = None;
    for (i, c) in configs.iter().enumerate() {
        let config = &c["properties"];
        let subnet = config["subnet"]["id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(unsupported)?;
        verify_link(&configs[0]["properties"]["subnet"]["id"], subnet)?;
        let pip = &config["publicIPAddress"];
        if (!pip.is_null() && !pip["id"].is_string())
            || (!allocating
                && (pip["deleteOption"] == "Delete"
                    || pip["properties"]["deleteOption"] == "Delete"))
            || [
                "loadBalancerBackendAddressPools",
                "loadBalancerInboundNatRules",
                "applicationGatewayBackendAddressPools",
            ]
            .iter()
            .any(|field| config[*field].as_array().is_some_and(|v| !v.is_empty()))
        {
            return Err(unsupported());
        }
        match config["privateIPAddressVersion"].as_str() {
            Some("IPv4") if configs.len() == 1 || config["primary"] == true => v4 = Some(i),
            None if configs.len() == 1 && config["privateIPAddressVersion"].is_null() => {
                v4 = Some(i)
            }
            // Azure can omit primary=false on the secondary config. A dual-stack
            // pair still requires an explicit primary IPv4, regardless of order.
            Some("IPv6") if matches!(config["primary"], Value::Null | Value::Bool(false)) => {
                v6 = Some(i)
            }
            _ => return Err(unsupported()),
        }
    }
    if v4.is_none() || (configs.len() == 2 && v6.is_none()) {
        return Err(unsupported());
    }
    match version {
        "IPv4" => v4.ok_or_else(unsupported),
        "IPv6" => {
            v6.ok_or_else(|| AppError::bad_request("此网卡缺少 IPv6 配置，请先在 Azure 启用双栈"))
        }
        _ => Err(unsupported()),
    }
}

struct Network {
    nic: Value,
    nic_path: String,
    index: usize,
    old: Value,
    current: Address,
}
async fn network(client: &Azure, target: &Target) -> Result<Network, AppError> {
    if target.vm_id.is_none() {
        return Err(AppError::bad_request("请刷新虚拟机标识"));
    }
    let vm = target.current(client).await?;
    let nics = &vm["properties"]["networkProfile"]["networkInterfaces"];
    if !nics.as_array().is_some_and(|v| v.len() == 1) {
        return Err(AppError::bad_request("仅支持单网卡虚拟机"));
    }
    let sub = &target.scope.subscription;
    let nic_id = nics[0]["id"].as_str().unwrap_or_default();
    let nic_path = resource_path(nic_id, sub, "nic")?;
    let nic = client.get(&nic_path).await?;
    verify_link(&nic["id"], nic_id)?;
    let index = config_index(&nic, &target.path()?, "IPv4")?;
    let config = &nic["properties"]["ipConfigurations"][index];
    let ip_id = config["properties"]["publicIPAddress"]["id"]
        .as_str()
        .unwrap_or_default();
    let old = client.get(&resource_path(ip_id, sub, "ip")?).await?;
    verify_link(&old["id"], ip_id)?;
    verify_link(
        &old["properties"]["ipConfiguration"]["id"],
        config["id"].as_str().unwrap_or_default(),
    )?;
    let current = public_ip(&old)
        .filter(|_| old["properties"]["publicIPAddressVersion"] == "IPv4")
        .ok_or_else(|| AppError::bad_request("仅支持标准静态公网 IPv4"))?;
    Ok(Network {
        nic,
        nic_path,
        index,
        old,
        current,
    })
}

pub(super) async fn options(State(state): State<AppState>, Json(target): Json<Target>) -> Response {
    let client = target.scope.connect(&state).await?;
    let net = network(&client, &target).await?;
    let ips = client
        .list(&format!(
            "/subscriptions/{}/providers/Microsoft.Network/publicIPAddresses?api-version={NETWORK}",
            target.scope.subscription
        ))
        .await?;
    let available: Vec<_> = ips
        .iter()
        .filter_map(|ip| candidate(&net.old, ip))
        .collect();
    Ok(Json(
        json!({"nic":net.nic["id"],"etag":net.nic["etag"],"old":net.current,"available":available}),
    ))
}

#[derive(Deserialize)]
pub(super) struct Swap {
    #[serde(flatten)]
    target: Target,
    nic: String,
    etag: String,
    old: Address,
    new: Address,
}

fn bind(nic: &mut Value, index: usize, address: &str) {
    nic["properties"]["ipConfigurations"][index]["properties"]["publicIPAddress"]["id"] =
        json!(address);
}

pub(super) async fn swap(State(state): State<AppState>, Json(input): Json<Swap>) -> Response {
    let target = input.target;
    let client = target.scope.connect(&state).await?;
    let path = target.path()?;
    state.azure_jobs.run(
        &state,
        target.scope.clone(),
        path,
        "Azure.ChangeIP",
        async move {
            let new_path = resource_path(&input.new.id, &target.scope.subscription, "ip")?;
            let new = client.get(&new_path).await?;
            let mut net = network(&client, &target).await?;
            if input.old != net.current
                || net.nic["id"] != input.nic
                || input.etag.is_empty()
                || net.nic["etag"] != input.etag
                || candidate(&net.old, &new).as_ref() != Some(&input.new)
            {
                return Err(AppError::bad_request("公网 IP 或关联关系已变化，取消更换"));
            }
            bind(&mut net.nic, net.index, &input.new.id);
            client
                .complete(reqwest::Method::PUT, &net.nic_path, Some(&net.nic))
                .await?;
            let updated = network(&client, &target).await?;
            if updated.current != input.new {
                return Err(unconfirmed("未能确认新 IP 已绑定，请在 Azure 核实网卡"));
            }
            Ok(json!({"state":"Succeeded"}))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secondary_ipv6_may_omit_primary_only_with_a_confirmed_primary_ipv4() {
        let mut nic = json!({
            "properties": {
                "virtualMachine": {"id":"vm"},
                "provisioningState": "Succeeded",
                "ipConfigurations": [
                    {"properties":{"privateIPAddressVersion":"IPv6","subnet":{"id":"s"}}},
                    {"properties":{"privateIPAddressVersion":"IPv4","primary":true,"subnet":{"id":"s"}}}
                ]
            }
        });
        assert_eq!(config_index(&nic, "vm", "IPv6").unwrap(), 0);
        assert_eq!(primary_for_allocation(&nic, "vm").unwrap(), 1);
        nic["properties"]["ipConfigurations"][0]["properties"]["primary"] = Value::Null;
        assert_eq!(config_index(&nic, "vm", "IPv4").unwrap(), 1);
        for invalid in [json!(false), Value::Null, json!("true")] {
            nic["properties"]["ipConfigurations"][1]["properties"]["primary"] = invalid;
            assert!(primary_for_allocation(&nic, "vm").is_err());
        }
        nic["properties"]["ipConfigurations"][1]["properties"]["primary"] = json!(true);
        for invalid in [json!(true), json!("false"), json!(0)] {
            nic["properties"]["ipConfigurations"][0]["properties"]["primary"] = invalid;
            assert!(config_index(&nic, "vm", "IPv6").is_err());
        }
    }

    #[test]
    fn swap_ipv4_preserves_ipv6_and_rejects_ambiguous_nics() {
        let v6 = json!({"properties":{"subnet":{"id":"subnet"},"primary":false,
            "privateIPAddressVersion":"IPv6","publicIPAddress":{"id":"keep"}}});
        let v4 = json!({"properties":{"subnet":{"id":"subnet"},"primary":true,
            "privateIPAddressVersion":"IPv4","publicIPAddress":{"id":"old"}}});
        let mut nic = json!({"properties":{"virtualMachine":{"id":"vm"},"provisioningState":"Succeeded",
            "ipConfigurations":[v6,v4]}});
        let index = config_index(&nic, "vm", "IPv4").unwrap();
        assert_eq!(index, 1);
        bind(&mut nic, index, "new");
        assert_eq!(nic["properties"]["ipConfigurations"][0], v6);
        for (key, value) in [
            ("privateIPAddressVersion", json!("IPv4")),
            ("primary", json!(true)),
            ("subnet", json!({"id":"other"})),
            ("loadBalancerBackendAddressPools", json!([{}])),
            ("publicIPAddress", json!({"id":"a","deleteOption":"Delete"})),
        ] {
            let mut changed = nic.clone();
            changed["properties"]["ipConfigurations"][0]["properties"][key] = value;
            assert!(config_index(&changed, "vm", "IPv4").is_err());
        }
    }
    #[test]
    fn only_free_compatible_ips_and_preserve_nic_settings() {
        let old = json!({"location":"eastus","id":"old","sku":{"name":"Standard"},"properties":{"publicIPAddressVersion":"IPv4","publicIPAllocationMethod":"Static","provisioningState":"Succeeded","ipAddress":"192.0.2.1","resourceGuid":"a","ipConfiguration":{"id":"cfg"}}});
        let mut new = old.clone();
        new["id"] = json!("new");
        new["properties"]["resourceGuid"] = json!("b");
        new["properties"]["ipAddress"] = json!("192.0.2.2");
        assert!(candidate(&old, &new).is_none());
        new["properties"]["ipConfiguration"] = Value::Null;
        assert!(candidate(&old, &new).is_some());
        new["zones"] = json!(["1"]);
        assert!(candidate(&old, &new).is_none());
        let mut nic = json!({"properties":{"virtualMachine":{"id":"vm"},"provisioningState":"Succeeded","ipConfigurations":[{"properties":{"subnet":{"id":"subnet"},"publicIPAddress":{"id":"old"}}}]}});
        assert!(config_index(&nic, "VM", "IPv4").is_ok());
        assert!(config_index(&nic, "other", "IPv4").is_err());
        let before = nic.clone();
        bind(&mut nic, 0, "new");
        assert_eq!(
            nic["properties"]["ipConfigurations"][0]["properties"]["publicIPAddress"]["id"],
            "new"
        );
        bind(&mut nic, 0, "old");
        assert_eq!(nic, before);
    }
}
