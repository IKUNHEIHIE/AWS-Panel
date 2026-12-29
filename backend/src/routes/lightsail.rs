use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

fn ls_host(region: &str) -> String {
    format!("lightsail.{region}.amazonaws.com")
}

#[derive(Deserialize)]
pub struct LightsailRegionReq {
    pub region: String,
}

pub async fn list_instances(
    State(state): State<AppState>,
    Json(req): Json<LightsailRegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ls_host(region);

    let (inst_res, sip_res) = tokio::join!(
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetInstances",
            json!({}),
            "application/x-amz-json-1.1",
        ),
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetStaticIps",
            json!({}),
            "application/x-amz-json-1.1",
        )
    );

    let inst_v = inst_res?;
    let sips = sip_res
        .ok()
        .and_then(|v| v.get("staticIps").cloned())
        .unwrap_or_else(|| json!([]));

    Ok(Json(json!({
        "region": region,
        "instances": inst_v.get("instances").cloned().unwrap_or_else(|| json!([])),
        "static_ips": sips,
    })))
}

pub async fn get_catalog(
    State(state): State<AppState>,
    Json(req): Json<LightsailRegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ls_host(region);

    let (bp_res, bd_res, rg_res) = tokio::join!(
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetBlueprints",
            json!({ "includeInactive": false }),
            "application/x-amz-json-1.1",
        ),
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetBundles",
            json!({ "includeInactive": false }),
            "application/x-amz-json-1.1",
        ),
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetRegions",
            json!({ "includeAvailabilityZones": true }),
            "application/x-amz-json-1.1",
        )
    );

    let blueprints = bp_res?.get("blueprints").cloned().unwrap_or_else(|| json!([]));
    let bundles = bd_res?.get("bundles").cloned().unwrap_or_else(|| json!([]));
    let mut availability_zones = Vec::new();
    if let Ok(rg) = rg_res {
        if let Some(arr) = rg.get("regions").and_then(|x| x.as_array()) {
            for r in arr {
                if r.get("name").and_then(|x| x.as_str()) == Some(region) {
                    if let Some(azs) = r.get("availabilityZones").and_then(|x| x.as_array()) {
                        for az in azs {
                            if let Some(zn) = az.get("zoneName").and_then(|x| x.as_str()) {
                                availability_zones.push(zn.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    Ok(Json(json!({
        "region": region,
        "blueprints": blueprints,
        "bundles": bundles,
        "availability_zones": availability_zones,
    })))
}

#[derive(Deserialize)]
pub struct LaunchLightsailReq {
    pub region: String,
    pub instance_name: String,
    pub availability_zone: String,
    pub blueprint_id: String,
    pub bundle_id: String,
    #[serde(default)]
    pub root_password: String,
    #[serde(default = "default_ls_count")]
    pub count: u32,
    #[serde(default)]
    pub user_data: String,
    #[serde(default = "default_dualstack")]
    pub ip_address_type: String,
}

fn default_ls_count() -> u32 {
    1
}
fn default_dualstack() -> String {
    "dualstack".into()
}

pub async fn launch_instance(
    State(state): State<AppState>,
    Json(req): Json<LaunchLightsailReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let base_name = req.instance_name.trim();
    if base_name.is_empty() {
        return Err(AppError::bad_request("实例名称不能为空"));
    }
    let count = req.count.clamp(1, 10);
    let instance_names: Vec<String> = if count == 1 {
        vec![base_name.to_string()]
    } else {
        (1..=count).map(|i| format!("{base_name}-{i}")).collect()
    };

    let mut payload = json!({
        "instanceNames": instance_names,
        "availabilityZone": req.availability_zone.trim(),
        "blueprintId": req.blueprint_id.trim(),
        "bundleId": req.bundle_id.trim(),
        "ipAddressType": req.ip_address_type,
    });

    let mut combined_ud = String::new();
    let is_windows = req.blueprint_id.to_lowercase().contains("windows");

    if !req.root_password.trim().is_empty() {
        if is_windows {
            let escaped = req.root_password.trim().replace('"', "`\"");
            combined_ud.push_str(&format!(
                "net user Administrator \"{escaped}\"\nWMIC USERACCOUNT WHERE Name='Administrator' SET PasswordExpires=FALSE\n"
            ));
        } else {
            let escaped = req.root_password.trim().replace('\'', "'\"'\"'");
            combined_ud.push_str(&format!(
                r#"#!/bin/bash
echo 'root:{escaped}' | chpasswd
sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
sed -i 's/^#\?KbdInteractiveAuthentication.*/KbdInteractiveAuthentication yes/' /etc/ssh/sshd_config
if [ -d /etc/ssh/sshd_config.d ]; then
  sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config.d/*.conf 2>/dev/null || true
  sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config.d/*.conf 2>/dev/null || true
  printf "PermitRootLogin yes\nPasswordAuthentication yes\nKbdInteractiveAuthentication yes\n" > /etc/ssh/sshd_config.d/00-awspanel.conf
fi
systemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || service ssh restart 2>/dev/null || service sshd restart 2>/dev/null || true
"#
            ));
        }
    }

    if !req.user_data.trim().is_empty() {
        if !combined_ud.is_empty() {
            combined_ud.push('\n');
        }
        combined_ud.push_str(req.user_data.trim());
        combined_ud.push('\n');
    }
    if !combined_ud.trim().is_empty() {
        payload["userData"] = json!(combined_ud);
    }

    let res = client
        .json_rpc(
            "lightsail",
            region,
            &ls_host(region),
            "Lightsail_20161128.CreateInstances",
            payload,
            "application/x-amz-json-1.1",
        )
        .await?;
    let mut unsaved = Vec::new();
    let trimmed_pw = req.root_password.trim();
    if !trimmed_pw.is_empty() {
        let login_user = if is_windows { "Administrator" } else { "root" };
        for name in &instance_names {
            if state.store.save_instance_password(
                "lightsail",
                &crate::store::vault_owner(&acc_id, &client.creds.access_key_id),
                region,
                name,
                login_user,
                trimmed_pw,
            ).is_err() {
                unsaved.push(name.clone());
            }
        }
    }
    state.store.record_audit(
        "lightsail:launch",
        region,
        instance_names.join(", "),
        format!("{} / {} ({}) · {} 台未托管密码", req.blueprint_id, req.bundle_id, req.ip_address_type, unsaved.len()),
        unsaved.is_empty(),
    );
    Ok(Json(json!({
        "ok": true,
        "region": region,
        "instance_names": instance_names,
        "unsaved_passwords": unsaved,
        "is_windows": is_windows,
        "operations": res.get("operations"),
    })))
}

#[derive(Deserialize)]
pub struct LightsailActionReq {
    pub region: String,
    #[serde(default)]
    pub instance_name: String,
    #[serde(default)]
    pub instance_names: Vec<String>,
    pub action: String, // "start" | "stop" | "reboot" | "delete"
    #[serde(default)]
    pub release_static_ips: bool,
    #[serde(default)]
    confirmed_ips: Vec<StaticIpTarget>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct StaticIpTarget {
    name: String,
    arn: String,
    attached_to: String,
    ip_address: String,
}

impl StaticIpTarget {
    fn matches(&self, ip: &Value, attached_to: &str) -> bool {
        !self.name.is_empty() && !self.arn.is_empty() && !self.ip_address.is_empty()
            && ip["name"] == self.name && ip["arn"] == self.arn && ip["ipAddress"] == self.ip_address
            && if attached_to.is_empty() {
                ip["isAttached"] == false && (ip["attachedTo"].is_null() || ip["attachedTo"] == "")
            } else {
                ip["isAttached"] == true && ip["attachedTo"] == attached_to
            }
    }

    async fn verify(&self, client: &crate::aws_sigv4::AwsClient, region: &str, target: &str) -> Result<(), AppError> {
        let current = client.json_rpc(
            "lightsail", region, &ls_host(region), "Lightsail_20161128.GetStaticIp",
            json!({"staticIpName":self.name}), "application/x-amz-json-1.1",
        ).await?;
        if !self.matches(&current["staticIp"], target) {
            return Err(AppError::bad_request("静态 IP 或绑定状态已变更，请刷新后重新核对"));
        }
        Ok(())
    }

    async fn release_idle(&self, client: &crate::aws_sigv4::AwsClient, region: &str) -> Result<(), AppError> {
        self.verify(client, region, "").await?;
        client.json_rpc(
            "lightsail", region, &ls_host(region), "Lightsail_20161128.ReleaseStaticIp",
            json!({"staticIpName":self.name}), "application/x-amz-json-1.1",
        ).await?;
        Ok(())
    }
}

#[cfg(test)]
#[test]
fn static_ip_requires_same_identity_and_binding() {
    let ip = StaticIpTarget { name:"test".into(), arn:"old".into(), attached_to:"vm".into(), ip_address:"192.0.2.1".into() };
    let mut item = json!({"name":"test","arn":"old","ipAddress":"192.0.2.1","isAttached":true,"attachedTo":"vm"});
    assert!(ip.matches(&item, "vm"));
    assert!(!ip.matches(&item, ""));
    assert!(!ip.matches(&item, "other"));
    item["isAttached"] = json!(false);
    assert!(!ip.matches(&item, ""));
    item["attachedTo"] = Value::Null;
    assert!(ip.matches(&item, ""));
    item["arn"] = json!("new");
    assert!(!ip.matches(&item, ""));
}

pub async fn instance_action(
    State(state): State<AppState>,
    Json(req): Json<LightsailActionReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let target = match req.action.as_str() {
        "start" => "Lightsail_20161128.StartInstance",
        "stop" => "Lightsail_20161128.StopInstance",
        "reboot" => "Lightsail_20161128.RebootInstance",
        "delete" => "Lightsail_20161128.DeleteInstance",
        _ => return Err(AppError::bad_request("不支持的 Lightsail 操作")),
    };

    let mut targets: Vec<String> = req
        .instance_names
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if targets.is_empty() && !req.instance_name.trim().is_empty() {
        targets.push(req.instance_name.trim().to_string());
    }
    if targets.is_empty() {
        return Err(AppError::bad_request("请至少选择一个 Lightsail 实例"));
    }

    let host = ls_host(region);

    let selected = if req.action == "delete" && req.release_static_ips {
        if req.confirmed_ips.is_empty() {
            return Err(AppError::bad_request("请刷新后确认要释放的静态 IP"));
        }
        for sip in &req.confirmed_ips {
            if !targets.contains(&sip.attached_to) {
                return Err(AppError::bad_request("静态 IP 不属于所选实例"));
            }
            sip.verify(&client, region, &sip.attached_to).await?;
        }
        req.confirmed_ips
    } else {
        Vec::new()
    };

    let futs = targets.into_iter().map(|name| {
        let c = client.clone();
        let h = host.clone();
        let reg = region.to_string();
        async move {
            let res = c
                .json_rpc(
                    "lightsail",
                    &reg,
                    &h,
                    target,
                    json!({ "instanceName": name }),
                    "application/x-amz-json-1.1",
                )
                .await;
            (name, res)
        }
    });
    let results = futures::future::join_all(futs).await;

    let mut succeeded: Vec<String> = Vec::new();
    let mut failed: Vec<Value> = Vec::new();
    let mut first_err: Option<AppError> = None;
    for (name, res) in results {
        match res {
            Ok(_) => {
                if req.action == "delete" {
                    state
                        .store
                        .delete_instance_password("lightsail", &crate::store::vault_owner(&acc_id, &client.creds.access_key_id), region, &name);
                }
                succeeded.push(name);
            }
            Err(e) => {
                failed.push(json!({ "name": name, "error": e.message }));
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
    }

    let mut released_static_ips: Vec<String> = Vec::new();
    let mut unconfirmed_static_ips = Vec::new();
    for sip in selected {
        if !succeeded.contains(&sip.attached_to) { continue; }
        let released = sip.release_idle(&client, region).await.is_ok();
        state.store.record_audit(
            "lightsail:static_ip_release", region, &sip.name,
            if released { "已确认解绑并释放静态 IP" } else { "未确认静态 IP 释放，请核查" },
            released,
        );
        if released {
            released_static_ips.push(sip.name);
        } else {
            unconfirmed_static_ips.push(sip.name);
        }
    }

    if succeeded.is_empty() {
        if let Some(e) = first_err {
            return Err(e);
        }
    }

    state.store.record_audit(
        format!("lightsail:{}", req.action),
        region,
        succeeded.join(", "),
        format!("批量执行 {} ({} 成功 / {} 失败)", req.action, succeeded.len(), failed.len()),
        failed.is_empty(),
    );

    Ok(Json(json!({
        "ok": true,
        "action": req.action,
        "succeeded": succeeded,
        "failed": failed,
        "released_static_ips": released_static_ips,
        "unconfirmed_static_ips": unconfirmed_static_ips,
    })))
}

#[derive(Deserialize)]
pub struct StaticIpReq {
    pub region: String,
    pub instance_name: String,
    pub op: String, // "attach_new" | "detach_release"
    pub static_ip_name: Option<String>,
    pub static_ip_arn: Option<String>,
    pub ip_address: Option<String>,
}

pub async fn manage_static_ip(
    State(state): State<AppState>,
    Json(req): Json<StaticIpReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ls_host(region);

    match req.op.as_str() {
        "attach_new" => {
            let sip_name = req
                .static_ip_name
                .filter(|s| !s.trim().is_empty())
                .unwrap_or_else(|| {
                    format!(
                        "sip-{}-{}",
                        req.instance_name,
                        &uuid::Uuid::new_v4().to_string()[..6]
                    )
                });
            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.AllocateStaticIp",
                    json!({ "staticIpName": sip_name }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.AttachStaticIp",
                    json!({
                        "staticIpName": sip_name,
                        "instanceName": req.instance_name,
                    }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            state.store.record_audit(
                "lightsail:static_ip_attach",
                region,
                &req.instance_name,
                format!("分配并绑定 Lightsail 静态 IP ({sip_name})"),
                true,
            );
            Ok(Json(json!({ "ok": true, "static_ip_name": sip_name })))
        }
        "detach_release" => {
            let sip = StaticIpTarget {
                name: req.static_ip_name.ok_or_else(|| AppError::bad_request("缺少静态 IP 名称"))?,
                arn: req.static_ip_arn.ok_or_else(|| AppError::bad_request("请刷新静态 IP 标识"))?,
                ip_address: req.ip_address.ok_or_else(|| AppError::bad_request("请刷新静态 IP 地址"))?,
                attached_to: req.instance_name,
            };
            if !sip.attached_to.is_empty() {
                sip.verify(&client, region, &sip.attached_to).await?;
                client.json_rpc(
                    "lightsail", region, &host, "Lightsail_20161128.DetachStaticIp",
                    json!({ "staticIpName": sip.name }), "application/x-amz-json-1.1",
                ).await?;
            }
            sip.release_idle(&client, region).await?;
            let sip_name = sip.name;
            state.store.record_audit(
                "lightsail:static_ip_release",
                region,
                &sip_name,
                "解绑并释放 Lightsail 静态 IP",
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        _ => Err(AppError::bad_request("不支持的静态 IP 操作")),
    }
}

#[derive(Deserialize)]
pub struct OpenPortsReq {
    pub region: String,
    pub instance_name: String,
    #[serde(default)]
    pub open_all: bool,
    #[serde(default)]
    pub from_port: u16,
    #[serde(default)]
    pub to_port: u16,
    #[serde(default = "default_all_proto")]
    pub protocol: String,
}

fn default_all_proto() -> String {
    "all".into()
}

pub async fn open_ports(
    State(state): State<AppState>,
    Json(req): Json<OpenPortsReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let port_infos = if req.open_all {
        json!([{
            "fromPort": 0,
            "toPort": 65535,
            "protocol": "all",
            "cidrs": ["0.0.0.0/0"],
            "ipv6Cidrs": ["::/0"]
        }])
    } else {
        json!([
            {
                "fromPort": 22,
                "toPort": 22,
                "protocol": "tcp",
                "cidrs": ["0.0.0.0/0"],
                "ipv6Cidrs": ["::/0"]
            },
            {
                "fromPort": req.from_port,
                "toPort": req.to_port,
                "protocol": req.protocol,
                "cidrs": ["0.0.0.0/0"],
                "ipv6Cidrs": ["::/0"]
            }
        ])
    };

    client
        .json_rpc(
            "lightsail",
            region,
            &ls_host(region),
            "Lightsail_20161128.PutInstancePublicPorts",
            json!({
                "instanceName": req.instance_name,
                "portInfos": port_infos,
            }),
            "application/x-amz-json-1.1",
        )
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct LightsailFirewallReq {
    pub region: String,
    pub instance_name: String,
    pub op: String, // "list" | "open_all" | "add_port" | "close_port"
    pub from_port: Option<u16>,
    pub to_port: Option<u16>,
    pub protocol: Option<String>, // "tcp" | "udp" | "all" | "icmp"
    pub cidr: Option<String>,     // "both" | specific IPv4/IPv6 CIDR
}

pub async fn manage_ports(
    State(state): State<AppState>,
    Json(req): Json<LightsailFirewallReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ls_host(region);

    match req.op.as_str() {
        "list" => {
            let res = client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.GetInstancePortStates",
                    json!({ "instanceName": req.instance_name }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            Ok(Json(json!({
                "port_states": res.get("portStates").cloned().unwrap_or_else(|| json!([]))
            })))
        }
        "open_all" => {
            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.PutInstancePublicPorts",
                    json!({
                        "instanceName": req.instance_name,
                        "portInfos": [{
                            "fromPort": 0,
                            "toPort": 65535,
                            "protocol": "all",
                            "cidrs": ["0.0.0.0/0"],
                            "ipv6Cidrs": ["::/0"]
                        }]
                    }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            state.store.record_audit(
                "lightsail:firewall_open_all",
                region,
                &req.instance_name,
                "一键放行 Lightsail 全部端口 (0-65535 ALL)",
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        "add_port" => {
            let fp = req.from_port.unwrap_or(80);
            let tp = req.to_port.unwrap_or(fp);
            let proto = req.protocol.unwrap_or_else(|| "tcp".into()).to_lowercase();
            let cidr_raw = req.cidr.as_deref().unwrap_or("both").trim();
            let (v4_cidrs, v6_cidrs) = if cidr_raw.is_empty() || cidr_raw.eq_ignore_ascii_case("both") {
                (vec!["0.0.0.0/0".to_string()], vec!["::/0".to_string()])
            } else if cidr_raw.contains(':') {
                let c = if cidr_raw.contains('/') { cidr_raw.to_string() } else { format!("{cidr_raw}/128") };
                (vec![], vec![c])
            } else {
                let c = if cidr_raw.contains('/') { cidr_raw.to_string() } else { format!("{cidr_raw}/32") };
                (vec![c], vec![])
            };

            let mut port_info = json!({
                "fromPort": fp,
                "toPort": tp,
                "protocol": proto,
            });
            if !v4_cidrs.is_empty() {
                port_info["cidrs"] = json!(v4_cidrs);
            }
            if !v6_cidrs.is_empty() {
                port_info["ipv6Cidrs"] = json!(v6_cidrs);
            }

            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.OpenInstancePublicPorts",
                    json!({
                        "instanceName": req.instance_name,
                        "portInfo": port_info,
                    }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            state.store.record_audit(
                "lightsail:firewall_add",
                region,
                &req.instance_name,
                format!("放行端口 {fp}-{tp}/{proto} ({cidr_raw})"),
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        "close_port" => {
            let fp = req
                .from_port
                .ok_or_else(|| AppError::bad_request("缺少起始端口"))?;
            let tp = req.to_port.unwrap_or(fp);
            let proto = req.protocol.unwrap_or_else(|| "tcp".into()).to_lowercase();
            let cidr_raw = req.cidr.as_deref().unwrap_or("").trim();

            let mut port_info = json!({
                "fromPort": fp,
                "toPort": tp,
                "protocol": proto,
            });
            if !cidr_raw.is_empty() && !cidr_raw.eq_ignore_ascii_case("both") {
                if cidr_raw.contains(':') {
                    port_info["ipv6Cidrs"] = json!([cidr_raw]);
                } else {
                    port_info["cidrs"] = json!([cidr_raw]);
                }
            }

            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.CloseInstancePublicPorts",
                    json!({
                        "instanceName": req.instance_name,
                        "portInfo": port_info,
                    }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            state.store.record_audit(
                "lightsail:firewall_close",
                region,
                &req.instance_name,
                format!("关闭端口 {fp}-{tp}/{proto}"),
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        _ => Err(AppError::bad_request("不支持的 Lightsail 防火墙操作")),
    }
}

#[derive(Deserialize)]
pub struct LightsailAccessReq {
    pub region: String,
    pub instance_name: String,
    #[serde(default = "default_ssh_proto")]
    pub protocol: String, // "ssh" | "rdp"
}

fn default_ssh_proto() -> String {
    "ssh".into()
}

pub async fn get_access_details(
    State(state): State<AppState>,
    Json(req): Json<LightsailAccessReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ls_host(region);
    let proto = if req.protocol.eq_ignore_ascii_case("rdp") {
        "rdp"
    } else {
        "ssh"
    };

    let (access_res, key_res) = tokio::join!(
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetInstanceAccessDetails",
            json!({
                "instanceName": req.instance_name,
                "protocol": proto,
            }),
            "application/x-amz-json-1.1",
        ),
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.DownloadDefaultKeyPair",
            json!({}),
            "application/x-amz-json-1.1",
        )
    );

    let details = access_res?
        .get("accessDetails")
        .cloned()
        .unwrap_or_else(|| json!({}));

    let default_private_key = key_res
        .ok()
        .and_then(|v| v.get("privateKeyBase64").and_then(|x| x.as_str()).map(|s| s.to_string()));

    let username = details
        .get("username")
        .and_then(|x| x.as_str())
        .unwrap_or("admin")
        .to_string();
    let ip_address = details
        .get("ipAddress")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .to_string();
    let password = details
        .get("password")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let temp_private_key = details
        .get("privateKey")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());
    let cert_key = details
        .get("certKey")
        .and_then(|x| x.as_str())
        .map(|s| s.to_string());

    let pem_filename = format!("lightsail-{region}.pem");
    let ssh_command = if !ip_address.is_empty() {
        format!("ssh -i {pem_filename} {username}@{ip_address}")
    } else {
        String::new()
    };

    let saved_cred = state
        .store
        .get_instance_password("lightsail", &crate::store::vault_owner(&acc_id, &client.creds.access_key_id), region, &req.instance_name);
    let password_ssh_command = match (&saved_cred, proto) {
        (Some(cred), "ssh") if !ip_address.is_empty() => {
            Some(format!("ssh {}@{}", cred.username, ip_address))
        }
        _ => None,
    };

    Ok(Json(json!({
        "ok": true,
        "region": region,
        "instance_name": req.instance_name,
        "protocol": proto,
        "username": username,
        "ip_address": ip_address,
        "password": password,
        "saved_password": saved_cred.as_ref().map(|c| c.password.clone()),
        "saved_username": saved_cred.as_ref().map(|c| c.username.clone()),
        "saved_password_at": saved_cred.as_ref().map(|c| c.saved_at.clone()),
        "password_ssh_command": password_ssh_command,
        "pem_filename": pem_filename,
        "default_private_key_pem": default_private_key,
        "temp_private_key_pem": temp_private_key,
        "cert_key": cert_key,
        "ssh_command": ssh_command,
    })))
}

// ============================================================================
// Lightsail Object Storage (S3-Compatible Buckets & Scoped Access Keys)
// ============================================================================

fn validate_bucket_name(raw: &str) -> Result<String, AppError> {
    let name = raw.trim().to_ascii_lowercase();
    if name.len() < 3 || name.len() > 54 {
        return Err(AppError::bad_request(
            "存储桶名称长度需在 3 到 54 个字符之间（全局唯一）",
        ));
    }
    if name.starts_with('-') || name.ends_with('-') {
        return Err(AppError::bad_request("存储桶名称不能以短横线 '-' 开头或结尾"));
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
    {
        return Err(AppError::bad_request(
            "存储桶名称仅允许小写字母、数字和短横线 '-'（不支持大写、下划线或点号）",
        ));
    }
    Ok(name)
}

fn s3_regional_endpoint(region: &str) -> String {
    format!("https://s3.{region}.amazonaws.com")
}

fn build_bucket_env_snippet(
    region: &str,
    bucket_name: &str,
    access_key_id: Option<&str>,
    secret_access_key: Option<&str>,
) -> String {
    let endpoint = s3_regional_endpoint(region);
    let bucket_url = format!("https://{bucket_name}.s3.{region}.amazonaws.com");
    format!(
        "S3_ENDPOINT={endpoint}\nS3_REGION={region}\nS3_BUCKET={bucket_name}\nS3_PUBLIC_URL={bucket_url}\nS3_ACCESS_KEY={}\nS3_SECRET_KEY={}",
        access_key_id.unwrap_or(""),
        secret_access_key.unwrap_or("")
    )
}

pub async fn get_bucket_bundles(
    State(state): State<AppState>,
    Json(req): Json<LightsailRegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let res = client
        .json_rpc(
            "lightsail",
            region,
            &ls_host(region),
            "Lightsail_20161128.GetBucketBundles",
            json!({ "includeInactive": false }),
            "application/x-amz-json-1.1",
        )
        .await?;

    let mut bundles: Vec<Value> = res
        .get("bundles")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .map(|b| {
            json!({
                "bundle_id": b.get("bundleId").and_then(|v| v.as_str()).unwrap_or_default(),
                "name": b.get("name").and_then(|v| v.as_str()).unwrap_or_default(),
                "price": b.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0),
                "storage_gb": b.get("storagePerMonthInGb").and_then(|v| v.as_i64()).unwrap_or(0),
                "transfer_gb": b.get("transferPerMonthInGb").and_then(|v| v.as_i64()).unwrap_or(0),
                "is_active": b.get("isActive").and_then(|v| v.as_bool()).unwrap_or(true),
            })
        })
        .collect();
    bundles.sort_by(|a, b| {
        let pa = a.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let pb = b.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0);
        pa.partial_cmp(&pb).unwrap_or(std::cmp::Ordering::Equal)
    });

    Ok(Json(json!({
        "region": region,
        "bundles": bundles,
    })))
}

async fn fetch_bucket_metric(
    client: &crate::aws_sigv4::AwsClient,
    region: &str,
    bucket_name: &str,
    metric_name: &str,
    unit: &str,
) -> Option<f64> {
    let now = chrono::Utc::now().timestamp();
    let start = now - 86400 * 2;
    let res = client
        .json_rpc(
            "lightsail",
            region,
            &ls_host(region),
            "Lightsail_20161128.GetBucketMetricData",
            json!({
                "bucketName": bucket_name,
                "metricName": metric_name,
                "startTime": start,
                "endTime": now,
                "period": 86400,
                "statistics": ["Average"],
                "unit": unit,
            }),
            "application/x-amz-json-1.1",
        )
        .await
        .ok()?;
    let points = res.get("metricData")?.as_array()?;
    let latest = points.iter().max_by_key(|p| {
        p.get("timestamp")
            .and_then(|v| v.as_f64())
            .map(|t| t as i64)
            .unwrap_or(0)
    })?;
    latest.get("average").and_then(|v| v.as_f64())
}

pub async fn list_buckets(
    State(state): State<AppState>,
    Json(req): Json<LightsailRegionReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&acc_id, &client.creds.access_key_id);
    let region = req.region.trim();
    let host = ls_host(region);

    let (buckets_res, bundles_res) = tokio::join!(
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetBuckets",
            json!({ "includeConnectedResources": false }),
            "application/x-amz-json-1.1",
        ),
        client.json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.GetBucketBundles",
            json!({ "includeInactive": false }),
            "application/x-amz-json-1.1",
        )
    );

    let raw_buckets = buckets_res?
        .get("buckets")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let mut bundle_map: std::collections::HashMap<String, Value> = std::collections::HashMap::new();
    let mut bundles_list: Vec<Value> = Vec::new();
    if let Ok(bres) = bundles_res {
        if let Some(arr) = bres.get("bundles").and_then(|v| v.as_array()) {
            for b in arr {
                let bid = b.get("bundleId").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                let item = json!({
                    "bundle_id": bid,
                    "name": b.get("name").and_then(|v| v.as_str()).unwrap_or_default(),
                    "price": b.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0),
                    "storage_gb": b.get("storagePerMonthInGb").and_then(|v| v.as_i64()).unwrap_or(0),
                    "transfer_gb": b.get("transferPerMonthInGb").and_then(|v| v.as_i64()).unwrap_or(0),
                    "is_active": b.get("isActive").and_then(|v| v.as_bool()).unwrap_or(true),
                });
                bundle_map.insert(bid, item.clone());
                bundles_list.push(item);
            }
        }
    }
    bundles_list.sort_by(|a, b| {
        let pa = a.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0);
        let pb = b.get("price").and_then(|v| v.as_f64()).unwrap_or(0.0);
        pa.partial_cmp(&pb).unwrap_or(std::cmp::Ordering::Equal)
    });

    // Fetch live storage usage metrics per bucket concurrently (graceful None on failure)
    let futs = raw_buckets.into_iter().map(|b| {
        let c = client.clone();
        let reg = region.to_string();
        let store = state.store.clone();
        let aid = owner.clone();
        let bmap = bundle_map.clone();
        async move {
            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            let bundle_id = b.get("bundleId").and_then(|v| v.as_str()).unwrap_or_default().to_string();
            let url = b
                .get("url")
                .and_then(|v| v.as_str())
                .map(|s| s.to_string())
                .unwrap_or_else(|| format!("https://{name}.s3.{reg}.amazonaws.com"));
            let get_obj = b
                .pointer("/accessRules/getObject")
                .and_then(|v| v.as_str())
                .unwrap_or("private");
            let public_read = get_obj.eq_ignore_ascii_case("public");
            let versioning = b
                .get("objectVersioning")
                .and_then(|v| v.as_str())
                .unwrap_or("Disabled")
                .eq_ignore_ascii_case("Enabled");
            let created_at = b
                .get("createdAt")
                .and_then(|v| v.as_f64())
                .and_then(|ts| chrono::DateTime::<chrono::Utc>::from_timestamp(ts as i64, 0))
                .map(|dt| dt.to_rfc3339())
                .unwrap_or_default();

            let (size_bytes, object_count) = tokio::join!(
                fetch_bucket_metric(&c, &reg, &name, "BucketSizeBytes", "Bytes"),
                fetch_bucket_metric(&c, &reg, &name, "NumberOfObjects", "Count")
            );
            let saved_keys = store.list_bucket_keys(&aid, &reg, &name);
            let bundle_info = bmap.get(&bundle_id);

            json!({
                "name": name,
                "region": reg,
                "endpoint": s3_regional_endpoint(&reg),
                "url": url,
                "bundle_id": bundle_id,
                "bundle_name": bundle_info.and_then(|x| x.get("name")).and_then(|v| v.as_str()).unwrap_or(&bundle_id),
                "price": bundle_info.and_then(|x| x.get("price")).and_then(|v| v.as_f64()),
                "storage_gb": bundle_info.and_then(|x| x.get("storage_gb")).and_then(|v| v.as_i64()),
                "transfer_gb": bundle_info.and_then(|x| x.get("transfer_gb")).and_then(|v| v.as_i64()),
                "public_read": public_read,
                "object_versioning": versioning,
                "created_at": created_at,
                "size_bytes": size_bytes,
                "object_count": object_count.map(|v| v.round() as u64),
                "saved_keys_count": saved_keys.len(),
            })
        }
    });

    let buckets = futures::future::join_all(futs).await;

    Ok(Json(json!({
        "region": region,
        "buckets": buckets,
        "bundles": bundles_list,
    })))
}

#[derive(Deserialize)]
pub struct CreateBucketReq {
    pub region: String,
    pub bucket_name: String,
    pub bundle_id: String,
    #[serde(default)]
    pub public_read: bool,
    #[serde(default)]
    pub enable_versioning: bool,
    #[serde(default = "default_true_ls")]
    pub auto_create_key: bool,
}

fn default_true_ls() -> bool {
    true
}

pub async fn create_bucket(
    State(state): State<AppState>,
    Json(req): Json<CreateBucketReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&acc_id, &client.creds.access_key_id);
    let region = req.region.trim();
    let bucket_name = validate_bucket_name(&req.bucket_name)?;
    let bundle_id = req.bundle_id.trim();
    if bundle_id.is_empty() {
        return Err(AppError::bad_request("请选择存储桶套餐"));
    }
    let host = ls_host(region);

    let res = client
        .json_rpc(
            "lightsail",
            region,
            &host,
            "Lightsail_20161128.CreateBucket",
            json!({
                "bucketName": bucket_name,
                "bundleId": bundle_id,
                "enableObjectVersioning": req.enable_versioning,
            }),
            "application/x-amz-json-1.1",
        )
        .await?;

    let bucket_url = res
        .pointer("/bucket/url")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .unwrap_or_else(|| format!("https://{bucket_name}.s3.{region}.amazonaws.com"));

    // Optionally enable public read right after creation
    if req.public_read {
        let _ = client
            .json_rpc(
                "lightsail",
                region,
                &host,
                "Lightsail_20161128.UpdateBucket",
                json!({
                    "bucketName": bucket_name,
                    "accessRules": {
                        "getObject": "public",
                        "allowPublicOverrides": true,
                    },
                }),
                "application/x-amz-json-1.1",
            )
            .await;
    }

    // Auto-issue & encrypt-store first dedicated S3 access key so user gets ready-to-paste credentials immediately
    let mut created_key: Option<Value> = None;
    let mut key_error: Option<String> = None;
    if req.auto_create_key {
        match client
            .json_rpc(
                "lightsail",
                region,
                &host,
                "Lightsail_20161128.CreateBucketAccessKey",
                json!({ "bucketName": bucket_name }),
                "application/x-amz-json-1.1",
            )
            .await
        {
            Ok(kres) => {
                let ak = kres
                    .pointer("/accessKey/accessKeyId")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let sk = kres
                    .pointer("/accessKey/secretAccessKey")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                if !ak.is_empty() && !sk.is_empty() {
                    let saved = state.store
                        .save_bucket_key(&owner, region, &bucket_name, &ak, &sk).is_ok();
                    created_key = Some(json!({
                        "saved": saved,
                        "access_key_id": ak,
                        "secret_access_key": sk,
                        "status": "Active",
                        "env_snippet": build_bucket_env_snippet(region, &bucket_name, Some(&ak), Some(&sk)),
                    }));
                } else {
                    key_error = Some("AWS 未返回完整密钥，请先核对现有密钥".into());
                }
            }
            Err(e) => {
                key_error = Some(e.message);
            }
        }
    }

    state.store.record_audit(
        "lightsail:bucket_create",
        region,
        &bucket_name,
        format!(
            "创建 Lightsail S3 存储桶 ({bundle_id}, {})",
            if req.public_read { "公开只读" } else { "私有" }
        ),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "region": region,
        "bucket_name": bucket_name,
        "bundle_id": bundle_id,
        "endpoint": s3_regional_endpoint(region),
        "url": bucket_url,
        "public_read": req.public_read,
        "access_key": created_key,
        "key_error": key_error,
    })))
}

#[derive(Deserialize)]
pub struct UpdateBucketReq {
    pub region: String,
    pub bucket_name: String,
    pub public_read: Option<bool>,
    pub enable_versioning: Option<bool>,
    pub bundle_id: Option<String>,
}

pub async fn update_bucket(
    State(state): State<AppState>,
    Json(req): Json<UpdateBucketReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let bucket_name = req.bucket_name.trim();
    if bucket_name.is_empty() {
        return Err(AppError::bad_request("存储桶名称不能为空"));
    }
    let host = ls_host(region);
    let mut actions_done: Vec<String> = Vec::new();

    if req.public_read.is_some() || req.enable_versioning.is_some() {
        let mut payload = json!({ "bucketName": bucket_name });
        if let Some(pub_read) = req.public_read {
            payload["accessRules"] = json!({
                "getObject": if pub_read { "public" } else { "private" },
                "allowPublicOverrides": pub_read,
            });
            actions_done.push(if pub_read { "公开只读".into() } else { "私有".into() });
        }
        if let Some(ver) = req.enable_versioning {
            payload["versioning"] = json!(if ver { "Enabled" } else { "Suspended" });
            actions_done.push(if ver { "开启版本控制".into() } else { "暂停版本控制".into() });
        }
        client
            .json_rpc(
                "lightsail",
                region,
                &host,
                "Lightsail_20161128.UpdateBucket",
                payload,
                "application/x-amz-json-1.1",
            )
            .await?;
    }

    if let Some(bid) = req.bundle_id.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        client
            .json_rpc(
                "lightsail",
                region,
                &host,
                "Lightsail_20161128.UpdateBucketBundle",
                json!({
                    "bucketName": bucket_name,
                    "bundleId": bid,
                }),
                "application/x-amz-json-1.1",
            )
            .await?;
        actions_done.push(format!("切换套餐 {bid}"));
    }

    state.store.record_audit(
        "lightsail:bucket_update",
        region,
        bucket_name,
        format!("更新存储桶配置 ({})", actions_done.join(", ")),
        true,
    );

    Ok(Json(json!({ "ok": true, "bucket_name": bucket_name })))
}

#[derive(Deserialize)]
pub struct DeleteBucketReq {
    pub region: String,
    pub bucket_name: String,
    #[serde(default)]
    pub force_delete: bool,
}

pub async fn delete_bucket(
    State(state): State<AppState>,
    Json(req): Json<DeleteBucketReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&acc_id, &client.creds.access_key_id);
    let region = req.region.trim();
    let bucket_name = req.bucket_name.trim();
    if bucket_name.is_empty() {
        return Err(AppError::bad_request("存储桶名称不能为空"));
    }

    client
        .json_rpc(
            "lightsail",
            region,
            &ls_host(region),
            "Lightsail_20161128.DeleteBucket",
            json!({
                "bucketName": bucket_name,
                "forceDelete": req.force_delete,
            }),
            "application/x-amz-json-1.1",
        )
        .await?;

    state
        .store
        .delete_all_bucket_keys_for_bucket(&owner, region, bucket_name);
    state.store.record_audit(
        "lightsail:bucket_delete",
        region,
        bucket_name,
        if req.force_delete {
            "强制删除存储桶（含桶内对象）"
        } else {
            "删除空存储桶"
        },
        true,
    );

    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct BucketKeysReq {
    pub region: String,
    pub bucket_name: String,
    pub op: String, // "list" | "create" | "delete"
    #[serde(default)]
    pub access_key_id: Option<String>,
}

pub async fn manage_bucket_keys(
    State(state): State<AppState>,
    Json(req): Json<BucketKeysReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&acc_id, &client.creds.access_key_id);
    let region = req.region.trim();
    let bucket_name = req.bucket_name.trim();
    if bucket_name.is_empty() {
        return Err(AppError::bad_request("存储桶名称不能为空"));
    }
    let host = ls_host(region);
    let endpoint = s3_regional_endpoint(region);
    let bucket_url = format!("https://{bucket_name}.s3.{region}.amazonaws.com");

    match req.op.as_str() {
        "list" => {
            let res = client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.GetBucketAccessKeys",
                    json!({ "bucketName": bucket_name }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            // A legacy temporary slot had no owner fingerprint. Only include
            // legacy entries for exact key IDs returned by this bucket's AWS API.
            let mut saved_list = state.store.list_bucket_keys(&owner, region, bucket_name);
            if acc_id == crate::store::TEMP_ACCOUNT_ID {
                let ids: std::collections::HashSet<_> = res["accessKeys"].as_array()
                    .into_iter().flatten().filter_map(|key| key["accessKeyId"].as_str()).collect();
                let legacy = state.store.list_bucket_keys(&acc_id, region, bucket_name);
                for key in legacy {
                    if !key.access_key_id.is_empty() && ids.contains(key.access_key_id.as_str())
                        && !saved_list.iter().any(|k| k.access_key_id == key.access_key_id) {
                        saved_list.push(key);
                    }
                }
            }
            let saved_map: std::collections::HashMap<String, String> = saved_list
                .into_iter()
                .map(|k| (k.access_key_id, k.secret_access_key))
                .collect();

            let keys: Vec<Value> = res
                .get("accessKeys")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .map(|k| {
                    let ak = k.get("accessKeyId").and_then(|v| v.as_str()).unwrap_or_default().to_string();
                    let status = k.get("status").and_then(|v| v.as_str()).unwrap_or("Active");
                    let created_at = k
                        .get("createdAt")
                        .and_then(|v| v.as_f64())
                        .and_then(|ts| chrono::DateTime::<chrono::Utc>::from_timestamp(ts as i64, 0))
                        .map(|dt| dt.to_rfc3339())
                        .unwrap_or_default();
                    let last_used = k
                        .pointer("/lastUsed/lastUsedDate")
                        .and_then(|v| v.as_f64())
                        .and_then(|ts| chrono::DateTime::<chrono::Utc>::from_timestamp(ts as i64, 0))
                        .map(|dt| dt.to_rfc3339());
                    let saved_secret = saved_map.get(&ak).cloned();
                    let env_snippet = saved_secret.as_deref().map(|sk| {
                        build_bucket_env_snippet(region, bucket_name, Some(&ak), Some(sk))
                    });
                    json!({
                        "access_key_id": ak,
                        "secret_access_key": saved_secret,
                        "status": status,
                        "created_at": created_at,
                        "last_used_at": last_used,
                        "env_snippet": env_snippet,
                    })
                })
                .collect();

            Ok(Json(json!({
                "ok": true,
                "region": region,
                "bucket_name": bucket_name,
                "endpoint": endpoint,
                "url": bucket_url,
                "keys": keys,
            })))
        }
        "create" => {
            let res = client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.CreateBucketAccessKey",
                    json!({ "bucketName": bucket_name }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            let ak = res
                .pointer("/accessKey/accessKeyId")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let sk = res
                .pointer("/accessKey/secretAccessKey")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            if ak.is_empty() || sk.is_empty() {
                return Err(AppError::internal("AWS 未返回完整密钥，请先核对现有密钥"));
            }
            let saved = state.store.save_bucket_key(&owner, region, bucket_name, &ak, &sk).is_ok();
            state.store.record_audit(
                "lightsail:bucket_key_create",
                region,
                bucket_name,
                if saved { "生成并保存存储桶专属 S3 密钥" } else { "已生成 S3 密钥，本地保存失败" },
                true,
            );
            Ok(Json(json!({
                "ok": true,
                "region": region,
                "bucket_name": bucket_name,
                "endpoint": endpoint,
                "url": bucket_url,
                "access_key": {
                    "saved": saved,
                    "access_key_id": ak,
                    "secret_access_key": sk,
                    "status": "Active",
                    "env_snippet": build_bucket_env_snippet(region, bucket_name, Some(&ak), Some(&sk)),
                },
            })))
        }
        "delete" => {
            let ak = req
                .access_key_id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or_else(|| AppError::bad_request("缺少 access_key_id"))?;
            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.DeleteBucketAccessKey",
                    json!({
                        "bucketName": bucket_name,
                        "accessKeyId": ak,
                    }),
                    "application/x-amz-json-1.1",
                )
                .await?;
            state
                .store
                .delete_bucket_key(&owner, region, bucket_name, ak);
            state.store.record_audit(
                "lightsail:bucket_key_delete",
                region,
                bucket_name,
                "吊销存储桶专属 S3 密钥",
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        _ => Err(AppError::bad_request("不支持的存储桶密钥操作（仅支持 list / create / delete）")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_bucket_name() {
        assert_eq!(validate_bucket_name("Ls-Bucket-01").unwrap(), "ls-bucket-01");
        assert!(validate_bucket_name("ab").is_err());
        assert!(validate_bucket_name("-bad").is_err());
        assert!(validate_bucket_name("bad-").is_err());
        assert!(validate_bucket_name("bad_name").is_err());
        assert!(validate_bucket_name("bad.name").is_err());
    }
}

