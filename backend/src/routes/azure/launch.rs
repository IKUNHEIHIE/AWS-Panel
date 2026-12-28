use super::{client::*, *};
use std::net::{Ipv4Addr, Ipv6Addr};

#[derive(Deserialize)]
pub(super) struct Launch {
    #[serde(flatten)]
    scope: Scope,
    request_id: Option<String>,
    group: String,
    #[serde(default)]
    create_group: bool,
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
    // Older clients that requested a private VM must keep that behavior.
    #[serde(default)]
    public_ipv6: bool,
    ssh_source_ipv6: Option<String>,
    #[serde(default)]
    spot: bool,
}

fn valid_source(s: &str) -> bool {
    let (ip, prefix) = s.split_once('/').unwrap_or((s, "32"));
    ip.parse::<Ipv4Addr>().is_ok() && matches!(prefix.parse::<u8>(), Ok(1..=32))
}

fn valid_v6_source(s: &str) -> bool {
    let (ip, prefix) = s.split_once('/').unwrap_or((s, "128"));
    ip.parse::<Ipv6Addr>().is_ok()
        && prefix.bytes().all(|b| b.is_ascii_digit())
        && matches!(prefix.parse::<u8>(), Ok(1..=128))
}

fn deployment(input: &Launch, stamp: &str) -> Result<Value, AppError> {
    region(&input.region)?;
    if input.create_group && segment(&input.group)?.chars().count() > 90 {
        return Err(AppError::bad_request("新资源组名称最多 90 个字符"));
    }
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
    let location = &input.region;
    let resource =
        |kind: &str, name: &str| format!("[resourceId('Microsoft.Network/{kind}', '{name}')]");
    let (prefixes, subnet) = if input.public_ipv6 {
        (
            json!(["10.0.0.0/16", "fd00:10::/48"]),
            json!({"addressPrefixes":["10.0.0.0/24","fd00:10::/64"]}),
        )
    } else {
        (
            json!(["10.0.0.0/16"]),
            json!({"addressPrefix":"10.0.0.0/24"}),
        )
    };
    let mut resources = vec![json!({
        "type":"Microsoft.Network/virtualNetworks","apiVersion":NETWORK,"location":location,"name":vnet,
        "properties":{"addressSpace":{"addressPrefixes":prefixes},
        "subnets":[{"name":"default","properties":subnet}]}
    })];
    let mut depends = vec![
        resource("virtualNetworks", &vnet),
        resource("networkSecurityGroups", &nsg),
    ];
    let subnet_id =
        format!("[resourceId('Microsoft.Network/virtualNetworks/subnets', '{vnet}', 'default')]");
    let mut configs = vec![];
    let mut rules = vec![];
    if input.ssh_source_ipv6.is_some() && !input.public_ipv6 {
        return Err(AppError::bad_request(
            "未启用公网 IPv6，无法配置 IPv6 SSH 来源",
        ));
    }
    for (version, config, suffix, public, source) in [
        (
            "IPv4",
            "ipconfig1",
            "ip",
            input.ssh_source.is_some(),
            input.ssh_source.as_deref(),
        ),
        (
            "IPv6",
            "ipconfig6",
            "ip6",
            input.public_ipv6,
            input.ssh_source_ipv6.as_deref(),
        ),
    ] {
        let primary = version == "IPv4";
        if !primary && !public {
            continue;
        }
        let mut ip = json!({"privateIPAllocationMethod":"Dynamic","privateIPAddressVersion":version,
            "primary":primary,"subnet":{"id":subnet_id}});
        if public {
            let pip = format!("{stamp}-{suffix}");
            resources.push(json!({"type":"Microsoft.Network/publicIPAddresses","apiVersion":NETWORK,"location":location,
                "name":pip,"sku":{"name":"Standard","tier":"Regional"},
                "properties":{"publicIPAllocationMethod":"Static","publicIPAddressVersion":version}}));
            ip["publicIPAddress"] = json!({"id":resource("publicIPAddresses",&pip)});
            depends.push(resource("publicIPAddresses", &pip));
        }
        configs.push(json!({"name":config,"properties":ip}));
        if let Some(source) = source {
            if primary && !valid_source(source) {
                return Err(AppError::bad_request(
                    "请填写 SSH 来源 IPv4 或 CIDR，不允许 0.0.0.0/0",
                ));
            }
            if !primary && !valid_v6_source(source) {
                return Err(AppError::bad_request(
                    "请填写 SSH 来源 IPv6 或 CIDR，不允许 ::/0",
                ));
            }
            rules.push(
                json!({"name":if primary {"allow-ssh"} else {"allow-ssh-v6"},
                "properties":{"protocol":"Tcp","sourcePortRange":"*","destinationPortRange":"22",
                "sourceAddressPrefix":source,"destinationAddressPrefix":"*","access":"Allow",
                "priority":if primary {1000} else {1010},"direction":"Inbound"}}),
            );
        }
    }
    resources.push(
        json!({"type":"Microsoft.Network/networkSecurityGroups","name":nsg,"apiVersion":NETWORK,
        "location":location,"properties":{"securityRules":rules}}),
    );
    resources.push(json!({"type":"Microsoft.Network/networkInterfaces","name":nic,"apiVersion":NETWORK,"location":location,
        "dependsOn":depends,"properties":{"networkSecurityGroup":{"id":resource("networkSecurityGroups",&nsg)},
        "ipConfigurations":configs}}));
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

async fn create_group(client: &Azure, group: &str, region: &str) -> Result<(), AppError> {
    // ARM's PUT is an upsert. Never send it when the name is taken or the read failed.
    let path = format!("{group}?api-version=2021-04-01");
    match client.get(&path).await {
        Ok(_) => {
            return Err(AppError::bad_request(
                "资源组已存在，请重新生成名称或明确选择已有资源组",
            ))
        }
        Err(e)
            if e.status == reqwest::StatusCode::NOT_FOUND && e.code == "ResourceGroupNotFound" =>
        {
            ()
        }
        Err(e) => return Err(e),
    }
    let created = client
        .submit(
            reqwest::Method::PUT,
            &path,
            Some(&json!({"location":region})),
        )
        .await?;
    if !created["id"]
        .as_str()
        .is_some_and(|id| id.eq_ignore_ascii_case(group))
        || !created["location"]
            .as_str()
            .is_some_and(|r| r.eq_ignore_ascii_case(region))
    {
        return Err(AppError::bad_request(
            "资源组创建结果未确认，尚未提交虚拟机部署，请在 Azure 核对",
        ));
    }
    Ok(())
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
                    && (matches!(e.code.as_str(), "DeploymentNotFound" | "ResourceNotFound")
                        || (input.create_group && e.code == "ResourceGroupNotFound")) => {}
            Err(e) => return Err(e),
        }
    }
    if input.create_group {
        let result = create_group(&client, &group, &input.region).await;
        state.store.record_audit(
            "Azure.CreateResourceGroup",
            &input.region,
            &group,
            &input.scope.account_id,
            result.is_ok(),
        );
        result.map_err(|e| {
            if e.status.is_server_error() || e.status == reqwest::StatusCode::REQUEST_TIMEOUT {
                AppError::bad_request(
                    "无法确认资源组创建结果，尚未提交虚拟机部署。请在 Azure 核对资源组",
                )
            } else if e.status == reqwest::StatusCode::FORBIDDEN {
                AppError::bad_request("无权新建资源组，请选择已有资源组或检查订阅权限")
            } else {
                e
            }
        })?;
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
    #[tokio::test]
    async fn new_group_only_on_confirmed_absence() {
        use reqwest::Method;
        let path = "/subscriptions/sub/resourceGroups/rg-demo";
        let missing = Azure::scripted(move |method, url, body| {
            assert_eq!(url, format!("{ARM}{path}?api-version=2021-04-01"));
            if method == Method::GET {
                return Err(AppError {
                    code: "ResourceGroupNotFound".into(),
                    ..AppError::not_found("absent")
                });
            }
            assert_eq!(method, Method::PUT);
            assert_eq!(body, Some(&json!({"location":"eastus"})));
            Ok(json!({"id":path,"location":"eastus"}))
        });
        create_group(&missing, path, "eastus").await.unwrap();
        for exists in [true, false] {
            let protected = Azure::scripted(move |method, _, _| {
                assert_eq!(method, Method::GET);
                if exists {
                    Ok(json!({}))
                } else {
                    Err(AppError::not_found("unknown"))
                }
            });
            assert!(create_group(&protected, path, "eastus").await.is_err());
        }
        let mut input = sample();
        assert!(!input.create_group);
        input.create_group = true;
        for invalid in ["../rogue", "ends.", &"a".repeat(91)] {
            input.group = invalid.into();
            assert!(deployment(&input, "demo").is_err());
        }
    }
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
    fn public_v6_keeps_private_v4_and_opens_no_ssh_by_default() {
        let mut input = sample();
        input.public_ipv6 = true;
        input.zone = Some("2".into());
        let body = deployment(&input, "demo").unwrap();
        let r = body["properties"]["template"]["resources"]
            .as_array()
            .unwrap();
        assert_eq!(r.len(), 5);
        let net = &r[0]["properties"];
        assert_eq!(
            net["addressSpace"]["addressPrefixes"],
            json!(["10.0.0.0/16", "fd00:10::/48"])
        );
        assert_eq!(
            net["subnets"][0]["properties"],
            json!({"addressPrefixes":["10.0.0.0/24","fd00:10::/64"]})
        );
        assert_eq!(r[1]["sku"]["name"], "Standard");
        assert_eq!(r[1]["properties"]["publicIPAddressVersion"], "IPv6");
        assert_eq!(r[1]["properties"]["publicIPAllocationMethod"], "Static");
        assert_eq!(r[1]["zones"], r[4]["zones"]);
        assert_eq!(r[2]["properties"]["securityRules"], json!([]));
        let ips = &r[3]["properties"]["ipConfigurations"];
        assert_eq!(ips[0]["properties"]["primary"], true);
        assert_eq!(ips[0]["properties"]["privateIPAddressVersion"], "IPv4");
        assert!(ips[0]["properties"]["publicIPAddress"].is_null());
        assert_eq!(ips[1]["properties"]["primary"], false);
        assert_eq!(ips[1]["properties"]["privateIPAddressVersion"], "IPv6");
        assert_eq!(
            ips[1]["properties"]["publicIPAddress"]["id"],
            r[3]["dependsOn"][2]
        );
        assert!(r[3]["dependsOn"][2].as_str().unwrap().contains("demo-ip6"));
    }
    #[test]
    fn dual_stack_has_distinct_ssh_sources_and_public_ip_links() {
        let mut input = sample();
        input.ssh_source_ipv6 = Some("2001:db8::1".into());
        assert!(deployment(&input, "demo").is_err());
        input.public_ipv6 = true;
        for bad in [
            "*",
            "::/0",
            "2001:db8::/129",
            "203.0.113.1",
            "2001:db8::/64/1",
        ] {
            input.ssh_source_ipv6 = Some(bad.into());
            assert!(deployment(&input, "demo").is_err());
        }
        input.ssh_source_ipv6 = Some("2001:db8::/64".into());
        input.ssh_source = Some("203.0.113.7/32".into());
        let body = deployment(&input, "demo").unwrap();
        let r = &body["properties"]["template"]["resources"];
        let rules = &r[3]["properties"]["securityRules"];
        assert_eq!(
            rules[0]["properties"]["sourceAddressPrefix"],
            "203.0.113.7/32"
        );
        assert_eq!(
            rules[1]["properties"]["sourceAddressPrefix"],
            "2001:db8::/64"
        );
        assert_ne!(
            rules[0]["properties"]["priority"],
            rules[1]["properties"]["priority"]
        );
        for (i, version) in ["IPv4", "IPv6"].iter().enumerate() {
            assert_eq!(r[i + 1]["properties"]["publicIPAddressVersion"], *version);
            assert_eq!(
                r[4]["properties"]["ipConfigurations"][i]["properties"]["publicIPAddress"]["id"],
                r[4]["dependsOn"][i + 2]
            );
        }
        assert_ne!(r[4]["dependsOn"][2], r[4]["dependsOn"][3]);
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
