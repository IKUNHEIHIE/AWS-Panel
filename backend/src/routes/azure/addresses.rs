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
        || p["publicIPAddressVersion"] != "IPv4"
        || p["publicIPAllocationMethod"] != "Static"
        || p["provisioningState"] != "Succeeded"
        || !p["natGateway"].is_null()
        || !p["linkedPublicIPAddress"].is_null()
        || !p["servicePublicIPAddress"].is_null()
        || !p["publicIPPrefix"].is_null()
    {
        return None;
    }
    Some(Address {
        id: data["id"].as_str()?.to_owned(),
        address: p["ipAddress"]
            .as_str()?
            .parse::<std::net::Ipv4Addr>()
            .ok()?
            .to_string(),
        identity: p["resourceGuid"]
            .as_str()
            .filter(|v| !v.is_empty())?
            .to_owned(),
    })
}

fn candidate(old: &Value, new: &Value) -> Option<Address> {
    if old["location"] != new["location"]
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

pub(super) fn simple_nic(nic: &Value, vm: &str) -> Result<(), AppError> {
    let p = &nic["properties"];
    let config = &p["ipConfigurations"][0]["properties"];
    verify_link(&p["virtualMachine"]["id"], vm)?;
    if p["provisioningState"] != "Succeeded"
        || !p["ipConfigurations"]
            .as_array()
            .is_some_and(|v| v.len() == 1)
        || !p["privateEndpoint"].is_null()
        || !config["subnet"]["id"].is_string()
        || (!config["publicIPAddress"].is_null() && !config["publicIPAddress"]["id"].is_string())
        || config["publicIPAddress"]["deleteOption"] == "Delete"
        || config["privateIPAddressVersion"] == "IPv6"
        || config["publicIPAddress"]["properties"]["deleteOption"] == "Delete"
        || [
            "loadBalancerBackendAddressPools",
            "loadBalancerInboundNatRules",
            "applicationGatewayBackendAddressPools",
        ]
        .iter()
        .any(|field| config[*field].as_array().is_some_and(|v| !v.is_empty()))
    {
        return Err(AppError::bad_request(
            "仅支持单 IP 配置的普通网卡，无法安全替换此地址",
        ));
    }
    Ok(())
}

struct Network {
    nic: Value,
    nic_path: String,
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
    simple_nic(&nic, &target.path()?)?;
    let config = &nic["properties"]["ipConfigurations"][0];
    let ip_id = config["properties"]["publicIPAddress"]["id"]
        .as_str()
        .unwrap_or_default();
    let old = client.get(&resource_path(ip_id, sub, "ip")?).await?;
    verify_link(&old["id"], ip_id)?;
    verify_link(
        &old["properties"]["ipConfiguration"]["id"],
        config["id"].as_str().unwrap_or_default(),
    )?;
    let current =
        public_ip(&old).ok_or_else(|| AppError::bad_request("仅支持标准静态公网 IPv4"))?;
    Ok(Network {
        nic,
        nic_path,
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

fn bind(nic: &mut Value, address: &str) {
    nic["properties"]["ipConfigurations"][0]["properties"]["publicIPAddress"]["id"] =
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
            bind(&mut net.nic, &input.new.id);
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
        assert!(simple_nic(&nic, "VM").is_ok());
        assert!(simple_nic(&nic, "other").is_err());
        let before = nic.clone();
        bind(&mut nic, "new");
        assert_eq!(
            nic["properties"]["ipConfigurations"][0]["properties"]["publicIPAddress"]["id"],
            "new"
        );
        bind(&mut nic, "old");
        assert_eq!(nic, before);
    }
}
