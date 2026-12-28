use super::{client::*, *};
use std::net::Ipv4Addr;

#[derive(Deserialize)]
pub(super) struct Launch {
    #[serde(flatten)]
    scope: Scope,
    request_id: Option<String>,
    group: String,
    name: String,
    region: String,
    size: String,
    image: String,
    username: String,
    ssh_key: Option<String>,
    password: Option<String>,
    disk: String,
    disk_gb: Option<u32>,
    zone: Option<String>,
    init_script: Option<String>,
    ssh_source: Option<String>,
    #[serde(default)]
    spot: bool,
}

fn valid_source(s: &str) -> bool {
    let (ip, prefix) = s.split_once('/').unwrap_or((s, "32"));
    ip.parse::<Ipv4Addr>().is_ok() && matches!(prefix.parse::<u8>(), Ok(1..=32))
}

fn deployment(input: &Launch, stamp: &str) -> Result<Value, AppError> {
    region(&input.region)?;
    let name = &input.name;
    let user = &input.username;
    if name.is_empty()
        || name.len() > 63
        || name.starts_with('-')
        || name.ends_with('-')
        || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        || user.is_empty()
        || user.len() > 32
        || !user.starts_with(|c: char| c.is_ascii_lowercase())
        || !user
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '-')
        || matches!(
            user.as_str(),
            "root" | "admin" | "administrator" | "user" | "test" | "ubuntu" | "debian"
        )
    {
        return Err(AppError::bad_request("虚拟机名称或用户名无效"));
    }
    segment(&input.size)?;
    if !matches!(
        input.disk.as_str(),
        "Standard_LRS" | "StandardSSD_LRS" | "Premium_LRS"
    ) {
        return Err(AppError::bad_request("不支持的磁盘类型"));
    }
    let (publisher, offer, sku) = match input.image.as_str() {
        "ubuntu24" => ("Canonical", "ubuntu-24_04-lts", "server"),
        "ubuntu24-arm" => ("Canonical", "ubuntu-24_04-lts", "server-arm64"),
        "ubuntu22-arm" => ("Canonical", "ubuntu-22_04-lts", "server-arm64"),
        "ubuntu22" => (
            "Canonical",
            "0001-com-ubuntu-server-jammy",
            "22_04-lts-gen2",
        ),
        "debian12" => ("Debian", "debian-12", "12-gen2"),
        _ => return Err(AppError::bad_request("不支持的系统镜像")),
    };
    let mut os = json!({"computerName":name,"adminUsername":user});
    let credential = match (&input.ssh_key, &input.password) {
        (Some(key), None)
            if key.len() < 8192
                && !key.contains(['\r', '\n'])
                && (key.starts_with("ssh-rsa ") || key.starts_with("ssh-ed25519 ")) =>
        {
            os["linuxConfiguration"] = json!({"disablePasswordAuthentication":true,"ssh":{"publicKeys":[
                {"path":format!("/home/{user}/.ssh/authorized_keys"),"keyData":"[parameters('credential')]"}]}});
            key
        }
        (None, Some(password)) if (12..=72).contains(&password.len()) => {
            os["adminPassword"] = json!("[parameters('credential')]");
            os["linuxConfiguration"] = json!({"disablePasswordAuthentication":false});
            password
        }
        _ => return Err(AppError::bad_request("请提供 SSH 公钥或 12–72 位密码")),
    };
    let mut params = json!({"credential":{"value":credential}});
    let mut types = json!({"credential":{"type":"secureString"}});
    if let Some(script) = input.init_script.as_ref().filter(|s| !s.trim().is_empty()) {
        if script.len() > 65535
            || !(script.starts_with("#!") || script.starts_with("#cloud-config"))
        {
            return Err(AppError::bad_request(
                "初始化脚本须以 #! 或 #cloud-config 开头，最多 65535 字节",
            ));
        }
        params["init"] = json!({"value":script});
        types["init"] = json!({"type":"secureString"});
        os["customData"] = json!("[base64(parameters('init'))]");
    }
    // Unique network resource names prevent edits to pre-existing networks.
    let vnet = format!("{stamp}-vnet");
    let nic = format!("{stamp}-nic");
    let nsg = format!("{stamp}-nsg");
    let pip = format!("{stamp}-ip");
    let location = &input.region;
    let resource =
        |kind: &str, name: &str| format!("[resourceId('Microsoft.Network/{kind}', '{name}')]");
    let mut resources = vec![json!({
        "type":"Microsoft.Network/virtualNetworks","apiVersion":NETWORK,"location":location,"name":vnet,
        "properties":{"addressSpace":{"addressPrefixes":["10.0.0.0/16"]},
        "subnets":[{"name":"default","properties":{"addressPrefix":"10.0.0.0/24"}}]}
    })];
    let mut depends = vec![
        resource("virtualNetworks", &vnet),
        resource("networkSecurityGroups", &nsg),
    ];
    let mut ip = json!({"privateIPAllocationMethod":"Dynamic",
        "subnet":{"id":format!("[resourceId('Microsoft.Network/virtualNetworks/subnets', '{vnet}', 'default')]")}});
    let mut rules = vec![];
    if let Some(source) = &input.ssh_source {
        if !valid_source(source) {
            return Err(AppError::bad_request(
                "请填写 SSH 来源 IPv4 或 CIDR，不允许 0.0.0.0/0",
            ));
        }
        resources.push(json!({"type":"Microsoft.Network/publicIPAddresses","apiVersion":NETWORK,"location":location,
            "name":pip,"sku":{"name":"Standard"},"properties":{"publicIPAllocationMethod":"Static"}}));
        ip["publicIPAddress"] = json!({"id":resource("publicIPAddresses",&pip)});
        depends.push(resource("publicIPAddresses", &pip));
        rules.push(json!({"name":"allow-ssh","properties":{"protocol":"Tcp","sourcePortRange":"*","destinationPortRange":"22",
            "sourceAddressPrefix":source,"destinationAddressPrefix":"*","access":"Allow","priority":1000,"direction":"Inbound"}}));
    }
    resources.push(
        json!({"type":"Microsoft.Network/networkSecurityGroups","name":nsg,"apiVersion":NETWORK,
        "location":location,"properties":{"securityRules":rules}}),
    );
    resources.push(json!({"type":"Microsoft.Network/networkInterfaces","name":nic,"apiVersion":NETWORK,"location":location,
        "dependsOn":depends,"properties":{"networkSecurityGroup":{"id":resource("networkSecurityGroups",&nsg)},
        "ipConfigurations":[{"name":"ipconfig1","properties":ip}]}}));
    let mut props = json!({"hardwareProfile":{"vmSize":input.size},"osProfile":os,
        "storageProfile":{"imageReference":{"publisher":publisher,"offer":offer,"sku":sku,"version":"latest"},
        "osDisk":{"createOption":"FromImage","deleteOption":"Detach","managedDisk":{"storageAccountType":input.disk}}},
        "networkProfile":{"networkInterfaces":[{"id":resource("networkInterfaces",&nic),"properties":{"deleteOption":"Detach"}}]}});
    if let Some(gb) = input.disk_gb {
        if !(32..=4095).contains(&gb) {
            return Err(AppError::bad_request("系统盘容量应在 32–4095 GiB 之间"));
        }
        props["storageProfile"]["osDisk"]["diskSizeGB"] = json!(gb);
    }
    if input.spot {
        props["priority"] = json!("Spot");
        props["evictionPolicy"] = json!("Deallocate");
        props["billingProfile"] = json!({"maxPrice":-1});
    }
    resources.push(json!({"type":"Microsoft.Compute/virtualMachines","apiVersion":COMPUTE,"name":name,"location":location,
        "dependsOn":[resource("networkInterfaces",&nic)],"properties":props}));
    if let Some(zone) = &input.zone {
        if !matches!(zone.as_str(), "1" | "2" | "3") {
            return Err(AppError::bad_request("可用区无效"));
        }
        for r in &mut resources {
            if r["type"] == "Microsoft.Compute/virtualMachines"
                || r["type"] == "Microsoft.Network/publicIPAddresses"
            {
                r["zones"] = json!([zone]);
            }
        }
    }
    let body = json!({"properties":{"mode":"Incremental","parameters":params,
        "template":{"$schema":"https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
        "contentVersion":"1.0.0.0","parameters":types,"resources":resources}}});
    Ok(body)
}

fn deployment_path(group: &str, name: &str) -> Result<String, AppError> {
    Ok(format!(
        "{group}/providers/Microsoft.Resources/deployments/{}?api-version={RESOURCES}",
        segment(name)?
    ))
}

fn progress(name: &str, data: &Value) -> Json<Value> {
    let props = &data["properties"];
    Json(
        json!({"deployment":name,"state":props["provisioningState"].as_str().unwrap_or("Accepted"),
        "error":if props["error"].is_null(){None}else{Some(error_summary(&error_code(props)))}}),
    )
}

pub(super) async fn create(State(state): State<AppState>, Json(input): Json<Launch>) -> Response {
    let request_id = match &input.request_id {
        Some(id) => Uuid::parse_str(id).map_err(|_| AppError::bad_request("无效的部署标识"))?,
        None => Uuid::new_v4(),
    };
    let name = format!("awspanel-{}", request_id.simple());
    // A client retry can refer to the same deployment, but cannot choose network resource names.
    let body = deployment(&input, &format!("awspanel-{}", Uuid::new_v4().simple()))?;
    let group = input.scope.group(&input.group)?;
    let client = input.scope.connect(&state).await?;
    let path = deployment_path(&group, &name)?;
    if input.request_id.is_some() {
        match client.get(&path).await {
            Ok(existing) => return Ok(progress(&name, &existing)),
            Err(e)
                if e.status == reqwest::StatusCode::NOT_FOUND
                    && matches!(e.code.as_str(), "DeploymentNotFound" | "ResourceNotFound") => {}
            Err(e) => return Err(e),
        }
    }
    let vm = format!(
        "{group}/providers/Microsoft.Compute/virtualMachines/{}",
        input.name
    );
    match client.get(&format!("{vm}?api-version={COMPUTE}")).await {
        Ok(_) => return Err(AppError::bad_request("同名虚拟机已存在，不会覆盖")),
        Err(e) if e.status == reqwest::StatusCode::NOT_FOUND && e.code == "ResourceNotFound" => {}
        Err(e) => return Err(e),
    }
    let result = client
        .submit(reqwest::Method::PUT, &path, Some(&body))
        .await;
    state.store.record_audit(
        "Azure.CreateVM",
        &input.region,
        &vm,
        format!("{} / {name}", input.scope.account_id),
        result.is_ok(),
    );
    match result {
        Ok(data) => Ok(progress(&name, &data)),
        Err(e)
            if e.status.is_server_error() || e.status == reqwest::StatusCode::REQUEST_TIMEOUT =>
        {
            match client.get(&path).await {
                Ok(data) => Ok(progress(&name, &data)),
                Err(_) => Ok(Json(
                    json!({"deployment":name,"state":"Unknown","error":e.code}),
                )),
            }
        }
        Err(e) => Err(e),
    }
}

#[derive(Deserialize)]
pub(super) struct Deployment {
    #[serde(flatten)]
    scope: Scope,
    group: String,
    deployment: String,
}

pub(super) async fn status(
    State(state): State<AppState>,
    Json(input): Json<Deployment>,
) -> Response {
    let client = input.scope.connect(&state).await?;
    let path = deployment_path(&input.scope.group(&input.group)?, &input.deployment)?;
    let data = client.get(&path).await?;
    Ok(progress(&input.deployment, &data))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn report_the_nested_deployment_failure_without_echoing_inputs() {
        for (code, hint) in [("AuthorizationFailed", "权限"), ("QuotaExceeded", "配额")] {
            let body = json!({"properties":{"provisioningState":"Failed",
                "error":{"code":"DeploymentFailed","details":[{"code":"ResourceDeploymentFailure",
                    "details":[{"code":code,"message":"private parameters"}]}]}}});
            let Json(result) = progress("original", &body);
            assert_eq!(result["state"], "Failed");
            assert!(result["error"].as_str().unwrap().contains(hint));
            assert!(!result.to_string().contains("private parameters"));
        }
    }
    fn sample() -> Launch {
        serde_json::from_value(json!({"account_id":"account","subscription":"subscription",
         "group":"group","name":"web","region":"eastus","size":"Standard_B2s","username":"azureuser",
         "image":"ubuntu24","disk":"StandardSSD_LRS","password":"testing-only-123"})).unwrap()
    }
    #[test]
    fn incremental_private_by_default() {
        let body = deployment(&sample(), "demo").unwrap();
        let p = &body["properties"];
        assert_eq!(p["mode"], "Incremental");
        assert_eq!(
            p["template"]["parameters"]["credential"]["type"],
            "secureString"
        );
        assert!(!p["template"].to_string().contains("testing-only"));
        let resources = &p["template"]["resources"];
        assert_eq!(resources.as_array().unwrap().len(), 4);
        assert_eq!(resources[1]["properties"]["securityRules"], json!([]));
        assert_eq!(
            resources[3]["properties"]["osProfile"]["adminPassword"],
            "[parameters('credential')]"
        );
    }
    #[test]
    fn arm_and_initialization() {
        let mut input = sample();
        input.image = "ubuntu24-arm".into();
        input.zone = Some("1".into());
        input.disk_gb = Some(64);
        input.init_script = Some("#!/bin/sh\necho demo".into());
        let body = deployment(&input, "arm").unwrap();
        let template = &body["properties"]["template"];
        assert!(!template.to_string().contains("echo demo"));
        let vm = &template["resources"][3];
        assert_eq!(vm["zones"][0], "1");
        assert_eq!(
            vm["properties"]["storageProfile"]["imageReference"]["sku"],
            "server-arm64"
        );
        assert_eq!(
            vm["properties"]["osProfile"]["customData"],
            "[base64(parameters('init'))]"
        );
        assert_eq!(
            vm["properties"]["storageProfile"]["osDisk"]["diskSizeGB"],
            64
        );
    }
    #[test]
    fn validate_network_and_inputs() {
        let mut input = sample();
        input.ssh_source = Some("0.0.0.0/0".into());
        assert!(deployment(&input, "demo").is_err());
        input.ssh_source = Some("203.0.113.9/32".into());
        input.password = None;
        input.ssh_key = Some("ssh-rsa example".into());
        input.spot = true;
        let body = deployment(&input, "demo").unwrap();
        let resources = &body["properties"]["template"]["resources"];
        assert_eq!(
            resources[2]["properties"]["securityRules"][0]["properties"]["sourceAddressPrefix"],
            "203.0.113.9/32"
        );
        assert_eq!(resources[4]["properties"]["priority"], "Spot");
        assert!(resources[4]["properties"]["osProfile"]["adminPassword"].is_null());
        input.name = "[parameters('credential')]".into();
        assert!(deployment(&input, "demo").is_err());
        assert!(segment("../group").is_err());
    }
}
