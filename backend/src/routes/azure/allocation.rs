//! Allocate a new Standard public address on an existing VM. Only IPv6 can
//! require changes to the address space or a new NIC configuration.
mod network;

use super::{
    addresses::primary_for_allocation,
    cleanup::{absent, resource_path, wait_deleted},
    client::*,
    machines::Target,
    *,
};
use reqwest::Method;
use serde::Serialize;

#[derive(Serialize, Deserialize, PartialEq)]
pub(super) struct Plan {
    nic: String,
    nic_etag: String,
    subnet: String,
    vnet_etag: Option<String>,
    subnet_etag: Option<String>,
    network_prefix: Option<String>,
    subnet_prefix: Option<String>,
    add_config: bool,
    zones: Value,
}

#[derive(Deserialize)]
pub(super) struct Request<P> {
    #[serde(flatten)]
    target: Target,
    plan: P,
}

#[derive(Serialize, Deserialize, PartialEq)]
pub(super) struct V4Plan {
    nic: String,
    nic_etag: String,
    private_ipv4: std::net::Ipv4Addr,
    subnet: String,
    zones: Value,
}

#[derive(Clone, Copy, PartialEq)]
enum Family {
    V4,
    V6,
}

impl Family {
    fn version(self) -> &'static str {
        match self {
            Self::V4 => "IPv4",
            Self::V6 => "IPv6",
        }
    }
}

fn changed() -> AppError {
    AppError::bad_request("虚拟机或网络配置已变化，请刷新列表后重新确认")
}

fn same(value: &Value, expected: &str) -> bool {
    value
        .as_str()
        .is_some_and(|v| !v.is_empty() && v.eq_ignore_ascii_case(expected))
}

fn etag(resource: &Value) -> Result<&str, AppError> {
    resource["etag"]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(changed)
}

fn check_resource(resource: &Value, id: &str) -> Result<(), AppError> {
    if !same(&resource["id"], id) || resource["properties"]["provisioningState"] != "Succeeded" {
        return Err(changed());
    }
    Ok(())
}

struct Interface {
    nic: Value,
    path: String,
    ipv4: usize,
    zones: Value,
}

impl Interface {
    fn configs(&self) -> &[Value] {
        // primary_for_allocation validated the array before constructing Interface.
        self.nic["properties"]["ipConfigurations"]
            .as_array()
            .unwrap()
    }
    fn v4(&self) -> &Value {
        &self.configs()[self.ipv4]
    }
    fn v6(&self) -> Option<&Value> {
        self.configs().get(1 - self.ipv4)
    }
    fn unchanged(&self, other: &Self) -> bool {
        self.path == other.path
            && self.zones == other.zones
            && self.nic["etag"] == other.nic["etag"]
            && self.configs() == other.configs()
    }
    fn bind(&mut self, family: Family, id: &str) {
        if family == Family::V4 {
            self.nic["properties"]["ipConfigurations"][self.ipv4]["properties"]
                ["publicIPAddress"] = json!({"id":id});
            return;
        }
        let subnet = self.v4()["properties"]["subnet"]["id"].clone();
        let configs = self.nic["properties"]["ipConfigurations"]
            .as_array_mut()
            .unwrap();
        if configs.len() == 2 {
            configs[1 - self.ipv4]["properties"]["publicIPAddress"] = json!({"id":id});
        } else {
            let name = if same(&configs[0]["name"], "ipconfig6") {
                "ipconfig-v6"
            } else {
                "ipconfig6"
            };
            configs.push(json!({"name":name,"properties":{
                "primary":false,"privateIPAddressVersion":"IPv6","privateIPAllocationMethod":"Dynamic",
                "subnet":{"id":subnet},"publicIPAddress":{"id":id}
            }}));
        }
    }
}

async fn interface(client: &Azure, target: &Target, family: Family) -> Result<Interface, AppError> {
    if target.vm_id.is_none() {
        return Err(changed());
    }
    let vm = target.current(client).await?;
    let props = &vm["properties"];
    let power = machines::power(&props["instanceView"]);
    // A guest extension can leave Compute in Updating or Failed even while
    // the VM is running and Network reports a fully provisioned NIC. Binding
    // IPv4 uses only the existing primary configuration, never the VM API.
    let stable = match props["provisioningState"].as_str() {
        Some("Succeeded") => matches!(power, "running" | "stopped" | "deallocated"),
        Some("Updating" | "Failed") => family == Family::V4 && power == "running",
        _ => false,
    };
    if !stable {
        return Err(AppError::bad_request("虚拟机状态不稳定，请稍后重试"));
    }
    let links = &props["networkProfile"]["networkInterfaces"];
    if !links.as_array().is_some_and(|v| v.len() == 1) {
        return Err(AppError::bad_request("分配公网 IP 仅支持普通单网卡虚拟机"));
    }
    let id = links[0]["id"].as_str().ok_or_else(changed)?;
    let path = resource_path(id, &target.scope.subscription, "nic")?;
    let nic = client.get(&path).await?;
    check_resource(&nic, id)?;
    if !same(
        &nic["location"],
        vm["location"].as_str().ok_or_else(changed)?,
    ) {
        return Err(changed());
    }
    let ipv4 = primary_for_allocation(&nic, &target.path()?)?;
    if family == Family::V4
        && nic["properties"]["ipConfigurations"]
            .as_array()
            .ok_or_else(changed)?
            .iter()
            .any(|c| {
                !c["properties"]["provisioningState"].is_null()
                    && c["properties"]["provisioningState"] != "Succeeded"
            })
    {
        return Err(AppError::bad_request("网卡地址配置仍在更新，请稍后重试"));
    }
    Ok(Interface {
        nic,
        path,
        ipv4,
        zones: vm["zones"].clone(),
    })
}

async fn inspect_v4(client: &Azure, target: &Target) -> Result<(Interface, V4Plan), AppError> {
    let net = interface(client, target, Family::V4).await?;
    let config = &net.v4()["properties"];
    if !config["publicIPAddress"].is_null() {
        return Err(AppError::bad_request(
            "此虚拟机已有公网 IPv4，请刷新列表后使用「更换公网 IPv4」",
        ));
    }
    let subnet = config["subnet"]["id"].as_str().ok_or_else(changed)?;
    firewall::subnet_path(&target.scope.subscription, subnet)?;
    let plan = V4Plan {
        nic: net.nic["id"].as_str().ok_or_else(changed)?.into(),
        nic_etag: etag(&net.nic)?.into(),
        private_ipv4: config["privateIPAddress"]
            .as_str()
            .and_then(|ip| ip.parse().ok())
            .ok_or_else(|| AppError::bad_request("请先确认网卡的私网 IPv4 已就绪"))?,
        subnet: subnet.into(),
        zones: net.zones.clone(),
    };
    Ok((net, plan))
}

pub(super) async fn preview_v4(
    State(state): State<AppState>,
    Json(target): Json<Target>,
) -> Response {
    let client = target.scope.connect(&state).await?;
    let (_, plan) = inspect_v4(&client, &target).await?;
    Ok(Json(json!(plan)))
}

pub(super) async fn allocate_v4(
    State(state): State<AppState>,
    Json(req): Json<Request<V4Plan>>,
) -> Response {
    let target = req.target;
    let client = target.scope.connect(&state).await?;
    state.azure_jobs.run(
        &state,
        target.scope.clone(),
        target.path()?,
        "Azure.AllocateIPv4",
        async move { perform_v4(&client, &target, req.plan).await },
    )
}

async fn perform_v4(client: &Azure, target: &Target, expected: V4Plan) -> Result<Value, AppError> {
    let (net, plan) = inspect_v4(client, target).await?;
    if plan != expected {
        return Err(changed());
    }
    create_and_bind(client, target, net, Family::V4).await
}

async fn inspect(
    client: &Azure,
    target: &Target,
) -> Result<(Interface, Plan, Option<network::Update>), AppError> {
    let net = interface(client, target, Family::V6).await?;
    if net
        .v6()
        .is_some_and(|v| !v["properties"]["publicIPAddress"].is_null())
    {
        return Err(AppError::bad_request("此虚拟机已有公网 IPv6，请刷新列表"));
    }
    let sub = &target.scope.subscription;
    let subnet = net.v4()["properties"]["subnet"]["id"]
        .as_str()
        .ok_or_else(changed)?;
    firewall::subnet_path(sub, subnet)?;
    let mut plan = Plan {
        nic: net.nic["id"].as_str().ok_or_else(changed)?.into(),
        nic_etag: etag(&net.nic)?.into(),
        subnet: subnet.into(),
        vnet_etag: None,
        subnet_etag: None,
        network_prefix: None,
        subnet_prefix: None,
        add_config: net.v6().is_none(),
        zones: net.zones.clone(),
    };
    let update = if plan.add_config {
        let vnet_id = network::vnet_id(subnet)?;
        let vnet = client.get(&resource_path(vnet_id, sub, "vnet")?).await?;
        network::plan(vnet, subnet, sub, &mut plan)?
    } else {
        None
    };
    Ok((net, plan, update))
}

pub(super) async fn preview(State(state): State<AppState>, Json(target): Json<Target>) -> Response {
    let client = target.scope.connect(&state).await?;
    let (_, plan, _) = inspect(&client, &target).await?;
    Ok(Json(json!(plan)))
}

pub(super) async fn allocate(
    State(state): State<AppState>,
    Json(req): Json<Request<Plan>>,
) -> Response {
    let target = req.target;
    let client = target.scope.connect(&state).await?;
    state.azure_jobs.run(
        &state,
        target.scope.clone(),
        target.path()?,
        "Azure.AllocateIPv6",
        async move { perform(&client, &target, req.plan).await },
    )
}

async fn perform(client: &Azure, target: &Target, expected: Plan) -> Result<Value, AppError> {
    let guard = if expected.subnet_prefix.is_some() {
        firewall::subnet_path(&target.scope.subscription, &expected.subnet)?;
        Some(network::writer(&expected.subnet)?.lock_owned().await)
    } else {
        None
    };
    let (net, plan, update) = inspect(client, target).await?;
    if plan != expected {
        return Err(changed());
    }
    if let Some(update) = update {
        client
            .complete(Method::PUT, &update.path, Some(&update.body))
            .await?;
        let path = firewall::subnet_path(&target.scope.subscription, &plan.subnet)?;
        let subnet = client
            .get(&path)
            .await
            .map_err(|_| unconfirmed("请核对 Azure 子网更新状态，未申请公网 IPv6"))?;
        if check_resource(&subnet, &plan.subnet).is_err() || !update.applied(&subnet) {
            return Err(unconfirmed(
                "无法确认子网保留原有地址段并新增 IPv6，未申请公网 IPv6，请在 Azure 核查",
            ));
        }
    }
    drop(guard);
    create_and_bind(client, target, net, Family::V6)
        .await
        .map_err(|mut e| {
            if plan.subnet_prefix.is_some() {
                e.message.push_str("。已添加的 IPv6 网段将保留");
            }
            e
        })
}

async fn create_and_bind(
    client: &Azure,
    target: &Target,
    net: Interface,
    family: Family,
) -> Result<Value, AppError> {
    let version = family.version();
    let key = version.to_ascii_lowercase();
    let token = Uuid::new_v4().simple().to_string();
    let name = format!("awspanel-{key}-{token}");
    let id = format!(
        "{}/providers/Microsoft.Network/publicIPAddresses/{name}",
        target.scope.group(&target.group)?
    );
    let path = resource_path(&id, &target.scope.subscription, "ip")?;
    let mut body = public_ips::allocation_body(
        net.nic["location"].as_str().ok_or_else(changed)?,
        net.zones[0].as_str(),
        version,
    )?;
    body["tags"] = json!({"awspanel-allocation":token});
    match client.get(&path).await {
        Err(e) if absent(&e) => (),
        Err(e) => return Err(e),
        Ok(_) => return Err(AppError::bad_request("同名公网 IP 已存在，取消分配")),
    }
    let uncertain = |message: &str| {
        unconfirmed(format!(
            "{message}，请在 Azure 核查公网 IP {name} 及网卡绑定"
        ))
    };
    client
        .complete(Method::PUT, &path, Some(&body))
        .await
        .map_err(|e| {
            if ambiguous(&e) {
                uncertain(&e.message)
            } else {
                e
            }
        })?;
    let pip = client.get(&path).await.map_err(|e| uncertain(&e.message))?;
    let info = public_ips::summary(&pip);
    if !same(&info["id"], &id)
        || info["version"] != version
        || info["manageable"] != true
        || info["idle"] != true
        || pip["tags"]["awspanel-allocation"] != token
    {
        return Err(uncertain("无法确认新地址归属或空闲状态"));
    }

    // Read again after the potentially slow allocation. Never write a stale
    // NIC over a different address, changed firewall or replacement VM.
    let result = async {
        let mut current = interface(client, target, family).await?;
        if !net.unchanged(&current) {
            return Err(changed());
        }
        current.bind(family, &id);
        client
            .complete(Method::PUT, &current.path, Some(&current.nic))
            .await
    }
    .await;
    if let Err(mut err) = result {
        if ambiguous(&err) || !release_idle(client, &net.path, &path, &pip).await {
            return Err(uncertain(&err.message));
        }
        err.message
            .push_str(&format!("。已释放本次新建的空闲 {version}"));
        return Err(err);
    }

    let updated = interface(client, target, family)
        .await
        .map_err(|e| uncertain(&e.message))?;
    let bound = client.get(&path).await.map_err(|e| uncertain(&e.message))?;
    let before = &net.v4()["properties"];
    let after = &updated.v4()["properties"];
    let config = match family {
        Family::V4 => {
            if !same_peer(net.v6(), updated.v6()) {
                return Err(uncertain("无法确认原 IPv6 配置"));
            }
            updated.v4()
        }
        Family::V6 => {
            let v6 = updated.v6().ok_or_else(|| uncertain("缺少 IPv6 配置"))?;
            if before["publicIPAddress"]["id"] != after["publicIPAddress"]["id"]
                || v6["properties"]["privateIPAddress"]
                    .as_str()
                    .and_then(|ip| ip.parse::<std::net::Ipv6Addr>().ok())
                    .is_none()
            {
                return Err(uncertain("无法确认私网 IPv6 或原 IPv4 配置"));
            }
            v6
        }
    };
    if updated.path != net.path
        || before["privateIPAddress"] != after["privateIPAddress"]
        || before["subnet"]["id"] != after["subnet"]["id"]
        || net.nic["properties"]["networkSecurityGroup"]["id"]
            != updated.nic["properties"]["networkSecurityGroup"]["id"]
        || !same(&config["properties"]["publicIPAddress"]["id"], &id)
        || !same(
            &bound["properties"]["ipConfiguration"]["id"],
            config["id"].as_str().unwrap_or_default(),
        )
        || addresses::public_ip(&bound) != addresses::public_ip(&pip)
    {
        return Err(uncertain(&format!("无法确认 {version} 绑定或原网卡配置")));
    }
    Ok(json!({"state":"Succeeded",(key):info["address"]}))
}

// Azure may refresh the configuration etag and other computed fields on PUT.
fn same_peer(before: Option<&Value>, after: Option<&Value>) -> bool {
    match (before, after) {
        (None, None) => true,
        (Some(a), Some(b)) => {
            let (p, q) = (&a["properties"], &b["properties"]);
            a["name"] == b["name"]
                && p["privateIPAddress"] == q["privateIPAddress"]
                && p["publicIPAddress"]["id"] == q["publicIPAddress"]["id"]
                && p["subnet"]["id"] == q["subnet"]["id"]
        }
        _ => false,
    }
}

fn ambiguous(e: &AppError) -> bool {
    e.code == "AzureUnconfirmed"
        || e.status == reqwest::StatusCode::REQUEST_TIMEOUT
        || e.status.is_server_error()
}

// A rejected NIC update can leave a billable resource behind. Only remove our
// exact, still-idle allocation after checking both sides of the association.
async fn release_idle(client: &Azure, nic_path: &str, path: &str, created: &Value) -> bool {
    let Ok(nic) = client.get(nic_path).await else {
        return false;
    };
    let Some(configs) = nic["properties"]["ipConfigurations"].as_array() else {
        return false;
    };
    let id = created["id"].as_str().unwrap_or_default();
    if nic["properties"]["provisioningState"] != "Succeeded"
        || configs.is_empty()
        || configs
            .iter()
            .any(|c| same(&c["properties"]["publicIPAddress"]["id"], id))
    {
        return false;
    }
    let Ok(ip) = client.get(path).await else {
        return false;
    };
    let info = public_ips::summary(&ip);
    info["idle"] == true
        && info == public_ips::summary(created)
        && ip["tags"] == created["tags"]
        && client.complete(Method::DELETE, path, None).await.is_ok()
        && wait_deleted(client, path).await.is_ok()
}

#[cfg(test)]
mod tests;
