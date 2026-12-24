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
    let trimmed_pw = req.root_password.trim();
    if !trimmed_pw.is_empty() {
        let login_user = if is_windows { "Administrator" } else { "root" };
        for name in &instance_names {
            let _ = state.store.save_instance_password(
                "lightsail",
                &acc_id,
                region,
                name,
                login_user,
                trimmed_pw,
            );
        }
    }
    state.store.record_audit(
        "lightsail:launch",
        region,
        instance_names.join(", "),
        format!("{} / {} ({})", req.blueprint_id, req.bundle_id, req.ip_address_type),
        true,
    );
    Ok(Json(json!({
        "ok": true,
        "region": region,
        "instance_names": instance_names,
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

    // If deleting with release_static_ips, capture attached static IPs before deleting instances
    let mut attached_sips: Vec<(String, String)> = Vec::new(); // (instance_name, sip_name)
    if req.action == "delete" && req.release_static_ips {
        if let Ok(sips_res) = client
            .json_rpc(
                "lightsail",
                region,
                &host,
                "Lightsail_20161128.GetStaticIps",
                json!({}),
                "application/x-amz-json-1.1",
            )
            .await
        {
            if let Some(arr) = sips_res.get("staticIps").and_then(|v| v.as_array()) {
                for sip in arr {
                    let attached_to = sip.get("attachedTo").and_then(|v| v.as_str()).unwrap_or("");
                    let sip_name = sip.get("name").and_then(|v| v.as_str()).unwrap_or("");
                    if !sip_name.is_empty() && targets.iter().any(|t| t == attached_to) {
                        attached_sips.push((attached_to.to_string(), sip_name.to_string()));
                    }
                }
            }
        }
    }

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
                        .delete_instance_password("lightsail", &acc_id, region, &name);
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
    if req.action == "delete" && req.release_static_ips && !attached_sips.is_empty() {
        for (inst_name, sip_name) in attached_sips {
            if !succeeded.contains(&inst_name) {
                continue;
            }
            let _ = client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.DetachStaticIp",
                    json!({ "staticIpName": sip_name }),
                    "application/x-amz-json-1.1",
                )
                .await;
            if client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.ReleaseStaticIp",
                    json!({ "staticIpName": sip_name }),
                    "application/x-amz-json-1.1",
                )
                .await
                .is_ok()
            {
                state.store.record_audit(
                    "lightsail:static_ip_release",
                    region,
                    &sip_name,
                    format!("随删除实例 {inst_name} 自动释放静态 IP"),
                    true,
                );
                released_static_ips.push(sip_name);
            }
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
    })))
}

#[derive(Deserialize)]
pub struct StaticIpReq {
    pub region: String,
    pub instance_name: String,
    pub op: String, // "attach_new" | "detach_release"
    pub static_ip_name: Option<String>,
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
            let sip_name = req
                .static_ip_name
                .ok_or_else(|| AppError::bad_request("缺少静态 IP 名称"))?;
            let _ = client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.DetachStaticIp",
                    json!({ "staticIpName": sip_name }),
                    "application/x-amz-json-1.1",
                )
                .await;
            client
                .json_rpc(
                    "lightsail",
                    region,
                    &host,
                    "Lightsail_20161128.ReleaseStaticIp",
                    json!({ "staticIpName": sip_name }),
                    "application/x-amz-json-1.1",
                )
                .await?;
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
        .get_instance_password("lightsail", &acc_id, region, &req.instance_name);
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

