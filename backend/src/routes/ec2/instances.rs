use super::launch::resolve_latest_ami;
use super::network::parse_eips_xml;
use super::{ec2_host, CheckInstancesReq};
use crate::aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use chrono::{DateTime, Duration, Utc};
use futures::future::join_all;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs8::DecodePrivateKey;
use rsa::{Pkcs1v15Encrypt, RsaPrivateKey};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Serialize, Clone)]
pub struct Ec2VolumeSummary {
    pub volume_id: String,
    pub device_name: String,
    pub size_gb: u32,
    pub volume_type: String,
}

#[derive(Serialize)]
pub struct Ec2InstanceItem {
    pub instance_id: String,
    pub name: String,
    pub state: String,
    pub instance_type: String,
    pub public_ip: String,
    pub private_ip: String,
    pub ipv6: String,
    pub launch_time: String,
    pub duration_seconds: i64,
    pub availability_zone: String,
    pub vpc_id: String,
    pub subnet_id: String,
    pub key_name: String,
    pub platform: String,
    pub lifecycle: String,
    pub network_interface_id: String,
    pub eip_allocation_id: Option<String>,
    pub eip_association_id: Option<String>,
    pub volumes: Vec<Ec2VolumeSummary>,
    pub total_disk_gb: u32,
    pub traffic_in_bytes: Option<f64>,
    pub traffic_out_bytes: Option<f64>,
    pub traffic_total_bytes: Option<f64>,
}

async fn fetch_instance_traffic(
    client: &AwsClient,
    region: &str,
    instance_id: &str,
) -> (Option<f64>, Option<f64>) {
    let cw_host = format!("monitoring.{region}.amazonaws.com");
    let end = Utc::now();
    let start = end - Duration::days(30);
    let start_str = start.format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let end_str = end.format("%Y-%m-%dT%H:%M:%SZ").to_string();

    let query_metric = |metric: &'static str| {
        let client = client.clone();
        let region = region.to_string();
        let cw_host = cw_host.clone();
        let iid = instance_id.to_string();
        let start_str = start_str.clone();
        let end_str = end_str.clone();
        async move {
            let params = vec![
                ("Namespace".into(), "AWS/EC2".into()),
                ("MetricName".into(), metric.into()),
                ("Dimensions.member.1.Name".into(), "InstanceId".into()),
                ("Dimensions.member.1.Value".into(), iid),
                ("StartTime".into(), start_str),
                ("EndTime".into(), end_str),
                ("Period".into(), "86400".into()),
                ("Statistics.member.1".into(), "Sum".into()),
            ];
            let xml = client
                .query_xml("monitoring", &region, &cw_host, "2010-08-01", "GetMetricStatistics", &params)
                .await
                .ok()?;
            let doc = roxmltree::Document::parse(&xml).ok()?;
            let total: f64 = doc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "Sum")
                .filter_map(|n| n.text()?.parse::<f64>().ok())
                .sum();
            Some(total)
        }
    };

    tokio::join!(query_metric("NetworkIn"), query_metric("NetworkOut"))
}

pub async fn check_instances(
    State(state): State<AppState>,
    Json(req): Json<CheckInstancesReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    let (inst_xml, addr_xml, vol_xml) = tokio::join!(
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeInstances", &[]),
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeAddresses", &[]),
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeVolumes", &[])
    );
    let inst_xml = inst_xml?;

    // Map volume_id -> (size_gb, volume_type)
    let mut vol_map: HashMap<String, (u32, String)> = HashMap::new();
    if let Ok(vxml) = vol_xml {
        if let Ok(vdoc) = roxmltree::Document::parse(&vxml) {
            for item in vdoc.descendants().filter(|n| {
                n.is_element()
                    && n.tag_name().name() == "item"
                    && n.parent()
                        .map(|p| p.tag_name().name() == "volumeSet")
                        .unwrap_or(false)
            }) {
                if let Some(vid) = xml_child_text(item, "volumeId") {
                    let size = xml_child_text(item, "size")
                        .and_then(|s| s.parse::<u32>().ok())
                        .unwrap_or(0);
                    let vtype = xml_child_text(item, "volumeType").unwrap_or_default();
                    vol_map.insert(vid, (size, vtype));
                }
            }
        }
    }

    // Parse all EIPs in region and map instance_id -> (allocation_id, association_id)
    let mut eip_map: HashMap<String, (String, String)> = HashMap::new();
    let addr_xml_ok = addr_xml.ok();
    if let Some(axml) = &addr_xml_ok {
        if let Ok(adoc) = roxmltree::Document::parse(axml) {
            for item in adoc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "addressesSet").unwrap_or(false))
            {
                if let (Some(iid), Some(alloc)) = (
                    xml_child_text(item, "instanceId"),
                    xml_child_text(item, "allocationId"),
                ) {
                    let assoc = xml_child_text(item, "associationId").unwrap_or_default();
                    eip_map.insert(iid, (alloc, assoc));
                }
            }
        }
    }

    let doc = roxmltree::Document::parse(&inst_xml)
        .map_err(|e| AppError::internal(format!("parse DescribeInstances: {e}")))?;

    let now = Utc::now();
    let mut instances = Vec::new();
    for item in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "instancesSet").unwrap_or(false))
    {
        let iid = xml_child_text(item, "instanceId").unwrap_or_default();
        if iid.is_empty() {
            continue;
        }
        let state_name = item
            .children()
            .find(|n| n.tag_name().name() == "instanceState")
            .and_then(|n| xml_child_text(n, "name"))
            .unwrap_or_else(|| "unknown".into());
        let itype = xml_child_text(item, "instanceType").unwrap_or_default();
        let public_ip = xml_child_text(item, "ipAddress").unwrap_or_default();
        let private_ip = xml_child_text(item, "privateIpAddress").unwrap_or_default();
        let launch_time = xml_child_text(item, "launchTime").unwrap_or_default();
        let duration_seconds = DateTime::parse_from_rfc3339(&launch_time)
            .map(|dt| (now - dt.with_timezone(&Utc)).num_seconds().max(0))
            .unwrap_or(0);
        let az = item
            .children()
            .find(|n| n.tag_name().name() == "placement")
            .and_then(|n| xml_child_text(n, "availabilityZone"))
            .unwrap_or_default();
        let vpc_id = xml_child_text(item, "vpcId").unwrap_or_default();
        let subnet_id = xml_child_text(item, "subnetId").unwrap_or_default();
        let key_name = xml_child_text(item, "keyName").unwrap_or_default();
        let platform = xml_child_text(item, "platformDetails")
            .or_else(|| xml_child_text(item, "platform"))
            .unwrap_or_else(|| "Linux/UNIX".into());
        let lifecycle = xml_child_text(item, "instanceLifecycle").unwrap_or_else(|| "on-demand".into());

        let mut name = String::new();
        if let Some(tag_set) = item.children().find(|n| n.tag_name().name() == "tagSet") {
            for t in tag_set.children().filter(|n| n.tag_name().name() == "item") {
                if xml_child_text(t, "key").as_deref() == Some("Name") {
                    name = xml_child_text(t, "value").unwrap_or_default();
                }
            }
        }

        let mut eni_id = String::new();
        let mut ipv6 = String::new();
        if let Some(nis) = item.children().find(|n| n.tag_name().name() == "networkInterfaceSet") {
            if let Some(ni) = nis.children().find(|n| n.tag_name().name() == "item") {
                eni_id = xml_child_text(ni, "networkInterfaceId").unwrap_or_default();
                ipv6 = xml_descendant_text(ni, "ipv6Address").unwrap_or_default();
            }
        }

        let (eip_alloc, eip_assoc) = eip_map
            .get(&iid)
            .map(|(a, b)| (Some(a.clone()), Some(b.clone())))
            .unwrap_or((None, None));

        let mut volumes: Vec<Ec2VolumeSummary> = Vec::new();
        if let Some(bdm) = item.children().find(|n| n.tag_name().name() == "blockDeviceMapping") {
            for bitem in bdm.children().filter(|n| n.is_element() && n.tag_name().name() == "item") {
                let dev_name = xml_child_text(bitem, "deviceName").unwrap_or_default();
                let vol_id = bitem
                    .children()
                    .find(|n| n.tag_name().name() == "ebs")
                    .and_then(|e| xml_child_text(e, "volumeId"))
                    .unwrap_or_default();
                if !vol_id.is_empty() {
                    let (size_gb, volume_type) = vol_map
                        .get(&vol_id)
                        .cloned()
                        .unwrap_or((0, String::new()));
                    volumes.push(Ec2VolumeSummary {
                        volume_id: vol_id,
                        device_name: dev_name,
                        size_gb,
                        volume_type,
                    });
                }
            }
        }
        let total_disk_gb: u32 = volumes.iter().map(|v| v.size_gb).sum();

        instances.push(Ec2InstanceItem {
            instance_id: iid,
            name,
            state: state_name,
            instance_type: itype,
            public_ip,
            private_ip,
            ipv6,
            launch_time,
            duration_seconds,
            availability_zone: az,
            vpc_id,
            subnet_id,
            key_name,
            platform,
            lifecycle,
            network_interface_id: eni_id,
            eip_allocation_id: eip_alloc,
            eip_association_id: eip_assoc,
            volumes,
            total_disk_gb,
            traffic_in_bytes: None,
            traffic_out_bytes: None,
            traffic_total_bytes: None,
        });
    }

    if req.include_traffic && !instances.is_empty() && instances.len() <= 30 {
        let futs = instances.iter().map(|inst| {
            let client = client.clone();
            let region = region.to_string();
            let iid = inst.instance_id.clone();
            async move { fetch_instance_traffic(&client, &region, &iid).await }
        });
        let stats = join_all(futs).await;
        for (inst, (tin, tout)) in instances.iter_mut().zip(stats.into_iter()) {
            inst.traffic_in_bytes = tin;
            inst.traffic_out_bytes = tout;
            inst.traffic_total_bytes = match (tin, tout) {
                (Some(a), Some(b)) => Some(a + b),
                (Some(a), None) => Some(a),
                (None, Some(b)) => Some(b),
                _ => None,
            };
        }
    }

    let inst_name_map: HashMap<String, String> = instances
        .iter()
        .map(|i| (i.instance_id.clone(), i.name.clone()))
        .collect();
    let eips = addr_xml_ok
        .as_deref()
        .map(|axml| parse_eips_xml(axml, &inst_name_map))
        .unwrap_or_default();

    Ok(Json(json!({
        "region": region,
        "instances": instances,
        "eips": eips,
    })))
}

#[derive(Deserialize)]
pub struct InstanceActionReq {
    pub region: String,
    pub instance_ids: Vec<String>,
    pub action: String, // "start" | "stop" | "reboot" | "terminate"
    #[serde(default)]
    pub release_eips: bool,
}

pub async fn instance_action(
    State(state): State<AppState>,
    Json(req): Json<InstanceActionReq>,
) -> Result<Json<Value>, AppError> {
    if req.instance_ids.is_empty() {
        return Err(AppError::bad_request("请至少选择一个实例"));
    }
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);
    let aws_action = match req.action.as_str() {
        "start" => "StartInstances",
        "stop" => "StopInstances",
        "reboot" => "RebootInstances",
        "terminate" => "TerminateInstances",
        _ => return Err(AppError::bad_request("不支持的实例操作")),
    };

    // If terminating with release_eips, disassociate & release attached EIPs cleanly first
    let mut released_eips: Vec<String> = Vec::new();
    if req.action == "terminate" && req.release_eips {
        if let Ok(axml) = client
            .query_xml("ec2", region, &host, "2016-11-15", "DescribeAddresses", &[])
            .await
        {
            let mut matched: Vec<(String, String, String)> = Vec::new();
            if let Ok(adoc) = roxmltree::Document::parse(&axml) {
                for item in adoc.descendants().filter(|n| {
                    n.is_element()
                        && n.tag_name().name() == "item"
                        && n.parent()
                            .map(|p| p.tag_name().name() == "addressesSet")
                            .unwrap_or(false)
                }) {
                    let iid = xml_child_text(item, "instanceId").unwrap_or_default();
                    let alloc_id = xml_child_text(item, "allocationId").unwrap_or_default();
                    let assoc_id = xml_child_text(item, "associationId").unwrap_or_default();
                    let pub_ip = xml_child_text(item, "publicIp").unwrap_or_default();
                    if !alloc_id.is_empty() && req.instance_ids.iter().any(|x| x == &iid) {
                        matched.push((alloc_id, assoc_id, pub_ip));
                    }
                }
            }
            for (alloc_id, assoc_id, pub_ip) in matched {
                if !assoc_id.is_empty() {
                    let _ = client
                        .query_xml(
                            "ec2",
                            region,
                            &host,
                            "2016-11-15",
                            "DisassociateAddress",
                            &[("AssociationId".into(), assoc_id)],
                        )
                        .await;
                }
                if client
                    .query_xml(
                        "ec2",
                        region,
                        &host,
                        "2016-11-15",
                        "ReleaseAddress",
                        &[("AllocationId".into(), alloc_id.clone())],
                    )
                    .await
                    .is_ok()
                {
                    state.store.record_audit(
                        "ec2:release_eip",
                        region,
                        &alloc_id,
                        format!("随终止实例自动释放弹性 IP ({pub_ip})"),
                        true,
                    );
                    released_eips.push(if pub_ip.is_empty() { alloc_id } else { pub_ip });
                }
            }
        }
    }

    let params: Vec<(String, String)> = req
        .instance_ids
        .iter()
        .enumerate()
        .map(|(i, id)| (format!("InstanceId.{}", i + 1), id.clone()))
        .collect();

    client
        .query_xml("ec2", region, &host, "2016-11-15", aws_action, &params)
        .await?;
    if req.action == "terminate" {
        for iid in &req.instance_ids {
            state
                .store
                .delete_instance_password("ec2", &acc_id, region, iid);
        }
    }
    state.store.record_audit(
        format!("ec2:{}", req.action),
        region,
        req.instance_ids.join(", "),
        format!("批量执行 {} ({} 台)", req.action, req.instance_ids.len()),
        true,
    );
    Ok(Json(json!({
        "ok": true,
        "action": req.action,
        "instance_ids": req.instance_ids,
        "released_eips": released_eips,
    })))
}

#[derive(Deserialize)]
pub struct InstanceCredentialReq {
    pub region: String,
    pub instance_id: String,
    #[serde(default)]
    pub key_name: Option<String>,
}

fn infer_username_from_ami(ami_name: &str, platform: &str) -> &'static str {
    let p = platform.to_lowercase();
    let n = ami_name.to_lowercase();
    if p.contains("win") || n.contains("windows") {
        "Administrator"
    } else if n.contains("debian") {
        "admin"
    } else if n.contains("ubuntu") {
        "ubuntu"
    } else if n.contains("centos") {
        "centos"
    } else if n.contains("rocky") {
        "rocky"
    } else if n.contains("fedora") {
        "fedora"
    } else if n.contains("kali") {
        "kali"
    } else if n.contains("alpine") {
        "alpine"
    } else if n.contains("arch") {
        "arch"
    } else {
        "ec2-user"
    }
}

pub async fn get_instance_credential(
    State(state): State<AppState>,
    Json(req): Json<InstanceCredentialReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let instance_id = req.instance_id.trim();
    let saved = state
        .store
        .get_instance_password("ec2", &acc_id, region, instance_id);
    let managed_key = req
        .key_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .and_then(|kn| {
            state
                .store
                .list_managed_keys(Some(region))
                .into_iter()
                .find(|k| k.key_name == kn)
        });

    // Best-effort AMI lookup to resolve the exact default SSH username (e.g. Debian -> admin, Ubuntu -> ubuntu, AL2023 -> ec2-user)
    let mut ami_name: Option<String> = None;
    let mut detected_platform = String::new();
    let host = ec2_host(region);
    if let Ok(inst_xml) = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstances",
            &[("InstanceId.1".into(), instance_id.to_string())],
        )
        .await
    {
        if let Ok(doc) = roxmltree::Document::parse(&inst_xml) {
            if let Some(p) = xml_descendant_text(doc.root_element(), "platform")
                .or_else(|| xml_descendant_text(doc.root_element(), "platformDetails"))
            {
                detected_platform = p;
            }
            if let Some(img_id) = xml_descendant_text(doc.root_element(), "imageId")
                .filter(|s| !s.trim().is_empty())
            {
                if let Ok(img_xml) = client
                    .query_xml(
                        "ec2",
                        region,
                        &host,
                        "2016-11-15",
                        "DescribeImages",
                        &[("ImageId.1".into(), img_id)],
                    )
                    .await
                {
                    if let Ok(idoc) = roxmltree::Document::parse(&img_xml) {
                        ami_name = xml_descendant_text(idoc.root_element(), "name")
                            .or_else(|| xml_descendant_text(idoc.root_element(), "description"))
                            .filter(|s| !s.trim().is_empty());
                    }
                }
            }
        }
    }

    let key_username = infer_username_from_ami(
        ami_name.as_deref().unwrap_or(""),
        &detected_platform,
    );
    let saved_username = saved.as_ref().map(|s| s.username.clone());
    let login_username = saved_username
        .clone()
        .unwrap_or_else(|| key_username.to_string());

    Ok(Json(json!({
        "ok": true,
        "saved_password": saved.as_ref().map(|s| s.password.clone()),
        "saved_username": saved_username,
        "saved_password_at": saved.as_ref().map(|s| s.saved_at.clone()),
        "managed_key": managed_key,
        "key_username": key_username,
        "login_username": login_username,
        "ami_name": ami_name,
    })))
}

#[derive(Deserialize)]
pub struct ResetPasswordReq {
    pub region: String,
    pub instance_id: String,
    pub new_password: String,
    #[serde(default)]
    pub platform: Option<String>,
}

/// Resets EC2 root / Administrator password via Stop -> ModifyInstanceAttribute(UserData) -> Start,
/// and syncs the new password directly into the encrypted local credential vault.
pub async fn reset_instance_password(
    State(state): State<AppState>,
    Json(req): Json<ResetPasswordReq>,
) -> Result<Json<Value>, AppError> {
    let new_pw = req.new_password.trim();
    if new_pw.is_empty() {
        return Err(AppError::bad_request("新密码不能为空"));
    }
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let iid = req.instance_id.trim();
    let host = ec2_host(region);

    // 1. Inspect current state & platform
    let desc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstances",
            &[("InstanceId.1".into(), iid.to_string())],
        )
        .await?;
    let ddoc = roxmltree::Document::parse(&desc_xml)
        .map_err(|e| AppError::internal(format!("parse DescribeInstances: {e}")))?;
    let inst_node = ddoc
        .descendants()
        .find(|n| {
            n.is_element()
                && n.tag_name().name() == "item"
                && n.parent()
                    .map(|p| p.tag_name().name() == "instancesSet")
                    .unwrap_or(false)
        })
        .ok_or_else(|| AppError::not_found(format!("未找到实例 {iid}")))?;

    let mut cur_state = inst_node
        .children()
        .find(|n| n.tag_name().name() == "instanceState")
        .and_then(|n| xml_child_text(n, "name"))
        .unwrap_or_default();
    let detected_platform = xml_child_text(inst_node, "platformDetails")
        .or_else(|| xml_child_text(inst_node, "platform"))
        .or_else(|| req.platform.clone())
        .unwrap_or_else(|| "Linux/UNIX".into());
    let is_windows = detected_platform.to_lowercase().contains("win");

    if cur_state == "terminated" || cur_state == "shutting-down" {
        return Err(AppError::bad_request("实例已终止，无法重置密码"));
    }

    // 2. Stop instance if not already stopped, and wait until `stopped`
    if cur_state != "stopped" {
        if cur_state != "stopping" {
            client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "StopInstances",
                    &[("InstanceId.1".into(), iid.to_string())],
                )
                .await?;
        }
        for _ in 0..45 {
            tokio::time::sleep(std::time::Duration::from_secs(3)).await;
            let poll_xml = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "DescribeInstances",
                    &[("InstanceId.1".into(), iid.to_string())],
                )
                .await?;
            if let Ok(pdoc) = roxmltree::Document::parse(&poll_xml) {
                cur_state = pdoc
                    .descendants()
                    .find(|n| n.is_element() && n.tag_name().name() == "instanceState")
                    .and_then(|n| xml_child_text(n, "name"))
                    .unwrap_or_default();
                if cur_state == "stopped" {
                    break;
                }
            }
        }
        if cur_state != "stopped" {
            return Err(AppError::bad_request(format!(
                "等待实例关机超时（当前状态: {cur_state}），请稍后待实例完全关机后再重试"
            )));
        }
    }

    // 3. Inject cloud-init always-run / Windows persist UserData script
    let userdata_script = if is_windows {
        let escaped = new_pw.replace('"', "`\"");
        format!(
            "<powershell>\nnet user Administrator \"{escaped}\"\nWMIC USERACCOUNT WHERE Name='Administrator' SET PasswordExpires=FALSE\n</powershell>\n<persist>true</persist>\n"
        )
    } else {
        let escaped_pw = new_pw.replace('\'', "'\"'\"'");
        format!(
            "Content-Type: multipart/mixed; boundary=\"//\"\nMIME-Version: 1.0\n\n--//\nContent-Type: text/cloud-config; charset=\"us-ascii\"\nMIME-Version: 1.0\nContent-Transfer-Encoding: 7bit\nContent-Disposition: attachment; filename=\"cloud-config.txt\"\n\n#cloud-config\ncloud_final_modules:\n- [scripts-user, always]\n\n--//\nContent-Type: text/x-shellscript; charset=\"us-ascii\"\nMIME-Version: 1.0\nContent-Transfer-Encoding: 7bit\nContent-Disposition: attachment; filename=\"userdata.txt\"\n\n#!/bin/bash\necho 'root:{escaped_pw}' | chpasswd\nsed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config\nsed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config\nsed -i 's/^#\\?KbdInteractiveAuthentication.*/KbdInteractiveAuthentication yes/' /etc/ssh/sshd_config\nif [ -d /etc/ssh/sshd_config.d ]; then\n  sed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config.d/*.conf 2>/dev/null || true\n  sed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config.d/*.conf 2>/dev/null || true\n  printf \"PermitRootLogin yes\\nPasswordAuthentication yes\\nKbdInteractiveAuthentication yes\\n\" > /etc/ssh/sshd_config.d/00-awspanel.conf\nfi\nsystemctl restart ssh 2>/dev/null || systemctl restart sshd 2>/dev/null || service ssh restart 2>/dev/null || service sshd restart 2>/dev/null || true\n--//--\n"
        )
    };

    client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "ModifyInstanceAttribute",
            &[
                ("InstanceId".into(), iid.to_string()),
                ("UserData.Value".into(), B64.encode(userdata_script.as_bytes())),
            ],
        )
        .await?;

    // 4. Start instance back up
    client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "StartInstances",
            &[("InstanceId.1".into(), iid.to_string())],
        )
        .await?;

    // 5. Sync new password into encrypted local vault
    let login_user = if is_windows { "Administrator" } else { "root" };
    let _ = state
        .store
        .save_instance_password("ec2", &acc_id, region, iid, login_user, new_pw);

    state.store.record_audit(
        "ec2:reset_password",
        region,
        iid,
        format!("重置 {login_user} 登录密码并同步更新本地加密托管"),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "region": region,
        "instance_id": iid,
        "username": login_user,
        "saved_password": new_pw,
    })))
}

#[derive(Deserialize)]
pub struct RenameInstanceReq {
    pub region: String,
    pub instance_ids: Vec<String>,
    pub name: String,
}

pub async fn rename_instances(
    State(state): State<AppState>,
    Json(req): Json<RenameInstanceReq>,
) -> Result<Json<Value>, AppError> {
    if req.instance_ids.is_empty() {
        return Err(AppError::bad_request("请至少选择一个实例"));
    }
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let mut params: Vec<(String, String)> = req
        .instance_ids
        .iter()
        .enumerate()
        .map(|(i, id)| (format!("ResourceId.{}", i + 1), id.clone()))
        .collect();
    params.push(("Tag.1.Key".into(), "Name".into()));
    params.push(("Tag.1.Value".into(), req.name.trim().into()));

    client
        .query_xml("ec2", region, &ec2_host(region), "2016-11-15", "CreateTags", &params)
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct WindowsPasswordReq {
    pub region: String,
    pub instance_id: String,
    #[serde(default)]
    pub private_key_pem: String,
    pub managed_key_id: Option<String>,
}

pub async fn get_windows_password(
    State(state): State<AppState>,
    Json(req): Json<WindowsPasswordReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let xml = client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "GetPasswordData",
            &[("InstanceId".into(), req.instance_id.clone())],
        )
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse password data: {e}")))?;
    let enc_b64 = xml_descendant_text(doc.root_element(), "passwordData")
        .unwrap_or_default()
        .trim()
        .to_string();

    if enc_b64.is_empty() {
        return Ok(Json(json!({
            "ready": false,
            "message": "Windows 密码尚未生成（新启动的 Windows 实例通常需要等待 4 分钟），或该实例未绑定密钥对。",
            "encrypted_data": "",
            "decrypted_password": null
        })));
    }

    let pem_source = if !req.private_key_pem.trim().is_empty() {
        Some(req.private_key_pem.trim().to_string())
    } else if let Some(mid) = &req.managed_key_id {
        state.store.get_managed_key_pem(mid)
    } else {
        None
    };

    let mut decrypted = None;
    if let Some(pem) = pem_source {
        let priv_key = RsaPrivateKey::from_pkcs1_pem(&pem)
            .or_else(|_| RsaPrivateKey::from_pkcs8_pem(&pem))
            .map_err(|e| AppError::bad_request(format!("解析 PEM 私钥失败: {e}")))?;
        let cipher_bytes = B64
            .decode(enc_b64.replace('\n', "").replace('\r', ""))
            .map_err(|e| AppError::internal(format!("解码密码密文失败: {e}")))?;
        let plain = priv_key
            .decrypt(Pkcs1v15Encrypt, &cipher_bytes)
            .map_err(|e| AppError::bad_request(format!("RSA 解密失败（请确认私钥与该实例密钥对匹配）: {e}")))?;
        decrypted = Some(String::from_utf8_lossy(&plain).to_string());
    }

    Ok(Json(json!({
        "ready": true,
        "encrypted_data": enc_b64,
        "decrypted_password": decrypted,
    })))
}

#[derive(Deserialize)]
pub struct GetUserDataReq {
    pub region: String,
    pub instance_id: String,
}

pub async fn get_userdata(
    State(state): State<AppState>,
    Json(req): Json<GetUserDataReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let xml = client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "DescribeInstanceAttribute",
            &[
                ("InstanceId".into(), req.instance_id.clone()),
                ("Attribute".into(), "userData".into()),
            ],
        )
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse userData: {e}")))?;
    let b64 = xml_descendant_text(doc.root_element(), "value").unwrap_or_default();
    let decoded = if b64.is_empty() {
        String::new()
    } else {
        B64.decode(b64.trim())
            .map(|b| String::from_utf8_lossy(&b).to_string())
            .unwrap_or_default()
    };
    Ok(Json(json!({ "userdata": decoded })))
}

#[derive(Deserialize)]
pub struct UpdateUserDataReq {
    pub region: String,
    pub instance_id: String,
    pub userdata: String,
}

pub async fn update_userdata(
    State(state): State<AppState>,
    Json(req): Json<UpdateUserDataReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let encoded = B64.encode(req.userdata.as_bytes());
    client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "ModifyInstanceAttribute",
            &[
                ("InstanceId".into(), req.instance_id.clone()),
                ("UserData.Value".into(), encoded),
            ],
        )
        .await?;
    Ok(Json(json!({
        "ok": true,
        "note": "UserData 已更新（AWS 要求实例处于已停止状态才能修改 UserData）"
    })))
}

#[derive(Deserialize)]
pub struct ReinstallReq {
    pub region: String,
    pub instance_id: String,
    pub os_id: String,
    #[serde(default = "default_arch")]
    pub arch: String,
}

fn default_arch() -> String {
    "x86_64".into()
}

pub async fn reinstall_instance(
    State(state): State<AppState>,
    Json(req): Json<ReinstallReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let (ami_id, _, ami_name) = resolve_latest_ami(&client, region, &req.os_id, &req.arch).await?;
    let xml = client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "CreateReplaceRootVolumeTask",
            &[
                ("InstanceId".into(), req.instance_id.clone()),
                ("ImageId".into(), ami_id.clone()),
                ("DeleteReplacedRootVolume".into(), "true".into()),
            ],
        )
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse reinstall task: {e}")))?;
    let task_id = xml_descendant_text(doc.root_element(), "replaceRootVolumeTaskId")
        .unwrap_or_default();
    Ok(Json(json!({
        "ok": true,
        "task_id": task_id,
        "ami_id": ami_id,
        "ami_name": ami_name,
    })))
}


#[derive(Deserialize)]
pub struct ScanAllReq {
    #[serde(default = "default_scan_scope")]
    pub scope: String, // "popular" | "all"
    pub regions: Option<Vec<String>>,
}

fn default_scan_scope() -> String {
    "popular".into()
}

pub async fn scan_all_regions(
    State(state): State<AppState>,
    Json(req): Json<ScanAllReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let target_regions: Vec<String> = if let Some(custom) = req.regions.filter(|v| !v.is_empty()) {
        custom
    } else if req.scope == "all" {
        let xml = client
            .query_xml(
                "ec2",
                "us-east-1",
                "ec2.us-east-1.amazonaws.com",
                "2016-11-15",
                "DescribeRegions",
                &[],
            )
            .await?;
        let doc = roxmltree::Document::parse(&xml)
            .map_err(|e| AppError::internal(format!("parse DescribeRegions: {e}")))?;
        doc.descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "regionName")
            .filter_map(|n| n.text().map(|s| s.to_string()))
            .collect()
    } else {
        crate::catalog::all_regions()
            .into_iter()
            .filter(|r| r.popular)
            .map(|r| r.code.to_string())
            .collect()
    };

    let futs = target_regions.iter().map(|reg| {
        let client = client.clone();
        let region = reg.clone();
        async move {
            let host = ec2_host(&region);
            let (inst_res, addr_res) = tokio::join!(
                client.query_xml("ec2", &region, &host, "2016-11-15", "DescribeInstances", &[]),
                client.query_xml("ec2", &region, &host, "2016-11-15", "DescribeAddresses", &[])
            );
            let mut found_instances = Vec::new();
            let mut orphaned_eips = Vec::new();

            if let Ok(axml) = addr_res {
                if let Ok(adoc) = roxmltree::Document::parse(&axml) {
                    for item in adoc.descendants().filter(|n| {
                        n.is_element()
                            && n.tag_name().name() == "item"
                            && n.parent()
                                .map(|p| p.tag_name().name() == "addressesSet")
                                .unwrap_or(false)
                    }) {
                        let alloc_id = xml_child_text(item, "allocationId").unwrap_or_default();
                        let pub_ip = xml_child_text(item, "publicIp").unwrap_or_default();
                        let assoc_id = xml_child_text(item, "associationId");
                        if !alloc_id.is_empty() && assoc_id.is_none() {
                            orphaned_eips.push(json!({
                                "region": region,
                                "allocation_id": alloc_id,
                                "public_ip": pub_ip,
                            }));
                        }
                    }
                }
            }

            if let Ok(ixml) = inst_res {
                if let Ok(idoc) = roxmltree::Document::parse(&ixml) {
                    let now = Utc::now();
                    for item in idoc.descendants().filter(|n| {
                        n.is_element()
                            && n.tag_name().name() == "item"
                            && n.parent()
                                .map(|p| p.tag_name().name() == "instancesSet")
                                .unwrap_or(false)
                    }) {
                        let iid = xml_child_text(item, "instanceId").unwrap_or_default();
                        let st = item
                            .children()
                            .find(|n| n.tag_name().name() == "instanceState")
                            .and_then(|n| xml_child_text(n, "name"))
                            .unwrap_or_default();
                        if iid.is_empty() || st == "terminated" {
                            continue;
                        }
                        let mut name = String::new();
                        if let Some(tag_set) =
                            item.children().find(|n| n.tag_name().name() == "tagSet")
                        {
                            for t in tag_set.children().filter(|n| n.tag_name().name() == "item") {
                                if xml_child_text(t, "key").as_deref() == Some("Name") {
                                    name = xml_child_text(t, "value").unwrap_or_default();
                                }
                            }
                        }
                        let launch_time = xml_child_text(item, "launchTime").unwrap_or_default();
                        let duration_seconds = DateTime::parse_from_rfc3339(&launch_time)
                            .map(|dt| (now - dt.with_timezone(&Utc)).num_seconds().max(0))
                            .unwrap_or(0);
                        let ipv6 = item
                            .children()
                            .find(|n| n.tag_name().name() == "networkInterfaceSet")
                            .and_then(|n| xml_descendant_text(n, "ipv6Address"))
                            .unwrap_or_default();
                        found_instances.push(json!({
                            "region": region,
                            "instance_id": iid,
                            "name": name,
                            "state": st,
                            "instance_type": xml_child_text(item, "instanceType").unwrap_or_default(),
                            "public_ip": xml_child_text(item, "ipAddress").unwrap_or_default(),
                            "ipv6": ipv6,
                            "lifecycle": xml_child_text(item, "instanceLifecycle").unwrap_or_else(|| "on-demand".into()),
                            "duration_seconds": duration_seconds,
                        }));
                    }
                }
            }

            (found_instances, orphaned_eips)
        }
    });

    let all_res = join_all(futs).await;
    let mut instances = Vec::new();
    let mut orphaned_eips = Vec::new();
    for (insts, eips) in all_res {
        instances.extend(insts);
        orphaned_eips.extend(eips);
    }

    Ok(Json(json!({
        "scanned_regions": target_regions,
        "instances": instances,
        "orphaned_eips": orphaned_eips,
    })))
}


#[derive(Deserialize)]
pub struct ProtectionReq {
    pub region: String,
    pub instance_id: String,
    pub protected: Option<bool>,
}

pub async fn termination_protection(
    State(state): State<AppState>,
    Json(req): Json<ProtectionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    if let Some(enable) = req.protected {
        client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "ModifyInstanceAttribute",
                &[
                    ("InstanceId".into(), req.instance_id.clone()),
                    (
                        "DisableApiTermination.Value".into(),
                        if enable { "true" } else { "false" }.into(),
                    ),
                ],
            )
            .await?;
        state.store.record_audit(
            "ec2:protection",
            region,
            &req.instance_id,
            if enable {
                "开启实例防误删保护 (DisableApiTermination=true)"
            } else {
                "关闭实例防误删保护 (DisableApiTermination=false)"
            },
            true,
        );
        return Ok(Json(json!({
            "ok": true,
            "instance_id": req.instance_id,
            "protected": enable,
        })));
    }

    let xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstanceAttribute",
            &[
                ("InstanceId".into(), req.instance_id.clone()),
                ("Attribute".into(), "disableApiTermination".into()),
            ],
        )
        .await?;
    let val = roxmltree::Document::parse(&xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "value"))
        .map(|s| s == "true")
        .unwrap_or(false);
    Ok(Json(json!({
        "ok": true,
        "instance_id": req.instance_id,
        "protected": val,
    })))
}

#[derive(Deserialize)]
pub struct ProbeReq {
    pub host: String,
    pub port: u16,
    #[serde(default = "default_probe_mode")]
    pub mode: String, // "tcp" | "http" | "socks5"
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub password: String,
}

fn default_probe_mode() -> String {
    "tcp".into()
}

pub async fn probe_connectivity(Json(req): Json<ProbeReq>) -> Result<Json<Value>, AppError> {
    let host = req.host.trim();
    if host.is_empty() || req.port == 0 {
        return Err(AppError::bad_request("主机与端口不能为空"));
    }
    let started = std::time::Instant::now();

    if req.mode == "http" || req.mode == "socks5" {
        let scheme = if req.mode == "socks5" { "socks5h" } else { "http" };
        let proxy_url = if !req.username.trim().is_empty() {
            let u = percent_encoding::utf8_percent_encode(
                req.username.trim(),
                percent_encoding::NON_ALPHANUMERIC,
            );
            let p = percent_encoding::utf8_percent_encode(
                &req.password,
                percent_encoding::NON_ALPHANUMERIC,
            );
            format!("{scheme}://{u}:{p}@{host}:{}", req.port)
        } else {
            format!("{scheme}://{host}:{}", req.port)
        };
        let proxy = reqwest::Proxy::all(&proxy_url)
            .map_err(|e| AppError::bad_request(format!("构造代理链接失败: {e}")))?;
        let client = reqwest::Client::builder()
            .proxy(proxy)
            .timeout(std::time::Duration::from_secs(10))
            .connect_timeout(std::time::Duration::from_secs(6))
            .build()
            .map_err(|e| AppError::internal(e.to_string()))?;

        match client
            .get("https://checkip.amazonaws.com/")
            .header("user-agent", "curl/8.0")
            .send()
            .await
        {
            Ok(resp) if resp.status().is_success() => {
                let exit_ip = resp.text().await.unwrap_or_default().trim().to_string();
                let ms = started.elapsed().as_millis();
                return Ok(Json(json!({
                    "ok": true,
                    "mode": req.mode,
                    "latency_ms": ms,
                    "exit_ip": exit_ip,
                    "message": format!("代理连通正常，出口 IP: {exit_ip} ({ms} ms)"),
                })));
            }
            Ok(resp) => {
                return Ok(Json(json!({
                    "ok": false,
                    "mode": req.mode,
                    "latency_ms": started.elapsed().as_millis(),
                    "message": format!("代理返回异常状态 HTTP {}（可能仍在初始化或凭据不匹配）", resp.status()),
                })));
            }
            Err(e) => {
                return Ok(Json(json!({
                    "ok": false,
                    "mode": req.mode,
                    "latency_ms": started.elapsed().as_millis(),
                    "message": format!("代理暂未就绪或连接失败：{e}"),
                })));
            }
        }
    }

    // Plain TCP connectivity check (SSH / RDP)
    let addr = format!("{host}:{}", req.port);
    match tokio::time::timeout(
        std::time::Duration::from_secs(6),
        tokio::net::TcpStream::connect(&addr),
    )
    .await
    {
        Ok(Ok(_)) => {
            let ms = started.elapsed().as_millis();
            Ok(Json(json!({
                "ok": true,
                "mode": "tcp",
                "latency_ms": ms,
                "message": format!("TCP 端口 {addr} 连通正常 ({ms} ms)"),
            })))
        }
        Ok(Err(e)) => Ok(Json(json!({
            "ok": false,
            "mode": "tcp",
            "latency_ms": started.elapsed().as_millis(),
            "message": format!("端口 {addr} 连接失败：{e}"),
        }))),
        Err(_) => Ok(Json(json!({
            "ok": false,
            "mode": "tcp",
            "latency_ms": started.elapsed().as_millis(),
            "message": format!("端口 {addr} 连接超时（实例可能仍在初始化系统）"),
        }))),
    }
}

