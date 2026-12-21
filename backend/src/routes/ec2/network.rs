use super::{ec2_host, RegionReq};
use crate::aws_sigv4::{xml_child_text, xml_descendant_text};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;

#[derive(Deserialize)]
pub struct SingleInstanceReq {
    pub region: String,
    pub instance_id: String,
}

/// Rotates public IPv4 without stopping the instance:
/// allocates a fresh Elastic IP, associates it, then disassociates & releases it (AWS immediately assigns a fresh ephemeral public IP)
pub async fn rotate_ip(
    State(state): State<AppState>,
    Json(req): Json<SingleInstanceReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    // Allocate temp EIP
    let alloc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "AllocateAddress",
            &[("Domain".into(), "vpc".into())],
        )
        .await?;
    let alloc_doc = roxmltree::Document::parse(&alloc_xml)
        .map_err(|e| AppError::internal(format!("parse AllocateAddress: {e}")))?;
    let alloc_id = xml_descendant_text(alloc_doc.root_element(), "allocationId")
        .ok_or_else(|| AppError::internal("分配临时 EIP 失败"))?;
    let temp_ip = xml_descendant_text(alloc_doc.root_element(), "publicIp").unwrap_or_default();

    // Associate to instance
    let assoc_res = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "AssociateAddress",
            &[
                ("InstanceId".into(), req.instance_id.clone()),
                ("AllocationId".into(), alloc_id.clone()),
            ],
        )
        .await;

    let assoc_xml = match assoc_res {
        Ok(x) => x,
        Err(e) => {
            let _ = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "ReleaseAddress",
                    &[("AllocationId".into(), alloc_id)],
                )
                .await;
            return Err(e);
        }
    };

    let assoc_doc = roxmltree::Document::parse(&assoc_xml)
        .map_err(|e| AppError::internal(format!("parse AssociateAddress: {e}")))?;
    let assoc_id = xml_descendant_text(assoc_doc.root_element(), "associationId").unwrap_or_default();

    // Disassociate & Release so AWS assigns a fresh auto-assigned public IP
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
    let _ = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "ReleaseAddress",
            &[("AllocationId".into(), alloc_id)],
        )
        .await;

    // Fetch updated IP
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    let desc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstances",
            &[("InstanceId.1".into(), req.instance_id.clone())],
        )
        .await?;
    let new_ip = roxmltree::Document::parse(&desc_xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "ipAddress"))
        .unwrap_or_else(|| temp_ip.clone());

    Ok(Json(json!({
        "ok": true,
        "instance_id": req.instance_id,
        "new_public_ip": new_ip,
    })))
}

pub async fn allocate_eip(
    State(state): State<AppState>,
    Json(req): Json<SingleInstanceReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    let alloc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "AllocateAddress",
            &[("Domain".into(), "vpc".into())],
        )
        .await?;
    let alloc_doc = roxmltree::Document::parse(&alloc_xml)
        .map_err(|e| AppError::internal(format!("parse AllocateAddress: {e}")))?;
    let alloc_id = xml_descendant_text(alloc_doc.root_element(), "allocationId")
        .ok_or_else(|| AppError::internal("未返回 AllocationId"))?;
    let public_ip = xml_descendant_text(alloc_doc.root_element(), "publicIp").unwrap_or_default();

    let assoc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "AssociateAddress",
            &[
                ("InstanceId".into(), req.instance_id.clone()),
                ("AllocationId".into(), alloc_id.clone()),
            ],
        )
        .await?;
    let assoc_id = roxmltree::Document::parse(&assoc_xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "associationId"))
        .unwrap_or_default();

    state.store.record_audit(
        "ec2:allocate_eip",
        region,
        &req.instance_id,
        format!("分配并绑定弹性 IP ({public_ip} / {alloc_id})"),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "allocation_id": alloc_id,
        "association_id": assoc_id,
        "public_ip": public_ip,
    })))
}

#[derive(Deserialize)]
pub struct ManageIpsReq {
    pub region: String,
    pub instance_id: String,
    pub op: String, // "list" | "assign_secondary" | "unassign_secondary" | "bind_eip" | "release_eip"
    pub network_interface_id: Option<String>,
    pub private_ip: Option<String>,
    pub allocation_id: Option<String>,
    pub association_id: Option<String>,
}

pub async fn manage_ips(
    State(state): State<AppState>,
    Json(req): Json<ManageIpsReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    match req.op.as_str() {
        "list" => {
            let xml = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "DescribeNetworkInterfaces",
                    &[
                        ("Filter.1.Name".into(), "attachment.instance-id".into()),
                        ("Filter.1.Value.1".into(), req.instance_id.clone()),
                    ],
                )
                .await?;
            let doc = roxmltree::Document::parse(&xml)
                .map_err(|e| AppError::internal(format!("parse ENI: {e}")))?;

            let mut interfaces = Vec::new();
            for eni in doc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "networkInterfaceSet").unwrap_or(false))
            {
                let eni_id = xml_child_text(eni, "networkInterfaceId").unwrap_or_default();
                let mut ips = Vec::new();
                if let Some(pset) = eni.children().find(|n| n.tag_name().name() == "privateIpAddressesSet") {
                    for p in pset.children().filter(|n| n.tag_name().name() == "item") {
                        let priv_ip = xml_child_text(p, "privateIpAddress").unwrap_or_default();
                        let primary = xml_child_text(p, "primary").as_deref() == Some("true");
                        let assoc = p.children().find(|n| n.tag_name().name() == "association");
                        let pub_ip = assoc.and_then(|a| xml_child_text(a, "publicIp")).unwrap_or_default();
                        let alloc_id = assoc.and_then(|a| xml_child_text(a, "allocationId"));
                        let assoc_id = assoc.and_then(|a| xml_child_text(a, "associationId"));
                        ips.push(json!({
                            "private_ip": priv_ip,
                            "primary": primary,
                            "public_ip": pub_ip,
                            "allocation_id": alloc_id,
                            "association_id": assoc_id,
                        }));
                    }
                }
                interfaces.push(json!({
                    "network_interface_id": eni_id,
                    "ips": ips,
                }));
            }
            Ok(Json(json!({ "interfaces": interfaces })))
        }
        "assign_secondary" => {
            let eni_id = req
                .network_interface_id
                .ok_or_else(|| AppError::bad_request("缺少网卡 ID"))?;
            client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "AssignPrivateIpAddresses",
                    &[
                        ("NetworkInterfaceId".into(), eni_id),
                        ("SecondaryPrivateIpAddressCount".into(), "1".into()),
                    ],
                )
                .await?;
            Ok(Json(json!({ "ok": true })))
        }
        "unassign_secondary" => {
            let eni_id = req
                .network_interface_id
                .ok_or_else(|| AppError::bad_request("缺少网卡 ID"))?;
            let priv_ip = req
                .private_ip
                .ok_or_else(|| AppError::bad_request("缺少内网 IP"))?;
            client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "UnassignPrivateIpAddresses",
                    &[
                        ("NetworkInterfaceId".into(), eni_id),
                        ("PrivateIpAddress.1".into(), priv_ip),
                    ],
                )
                .await?;
            Ok(Json(json!({ "ok": true })))
        }
        "bind_eip" => {
            let eni_id = req
                .network_interface_id
                .ok_or_else(|| AppError::bad_request("缺少网卡 ID"))?;
            let priv_ip = req
                .private_ip
                .ok_or_else(|| AppError::bad_request("缺少内网 IP"))?;
            let alloc_xml = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "AllocateAddress",
                    &[("Domain".into(), "vpc".into())],
                )
                .await?;
            let alloc_doc = roxmltree::Document::parse(&alloc_xml)
                .map_err(|e| AppError::internal(format!("parse alloc: {e}")))?;
            let alloc_id = xml_descendant_text(alloc_doc.root_element(), "allocationId")
                .ok_or_else(|| AppError::internal("分配 EIP 失败"))?;
            let pub_ip = xml_descendant_text(alloc_doc.root_element(), "publicIp").unwrap_or_default();

            client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "AssociateAddress",
                    &[
                        ("AllocationId".into(), alloc_id.clone()),
                        ("NetworkInterfaceId".into(), eni_id),
                        ("PrivateIpAddress".into(), priv_ip),
                    ],
                )
                .await?;
            Ok(Json(json!({ "ok": true, "allocation_id": alloc_id, "public_ip": pub_ip })))
        }
        "release_eip" => {
            if let Some(assoc_id) = req.association_id {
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
            }
            if let Some(alloc_id) = req.allocation_id {
                if !alloc_id.is_empty() {
                    client
                        .query_xml(
                            "ec2",
                            region,
                            &host,
                            "2016-11-15",
                            "ReleaseAddress",
                            &[("AllocationId".into(), alloc_id)],
                        )
                        .await?;
                }
            }
            Ok(Json(json!({ "ok": true })))
        }
        _ => Err(AppError::bad_request("未知 IP 管理操作")),
    }
}

#[derive(Deserialize)]
pub struct CreateAgaReq {
    pub region: String,
    pub instance_id: String,
    pub name: Option<String>,
    #[serde(default = "default_aga_from")]
    pub from_port: u16,
    #[serde(default = "default_aga_to")]
    pub to_port: u16,
    #[serde(default = "default_proto")]
    pub protocol: String, // "TCP" | "UDP"
}

fn default_aga_from() -> u16 {
    1
}
fn default_aga_to() -> u16 {
    65535
}
fn default_proto() -> String {
    "TCP".into()
}

pub async fn create_aga(
    State(state): State<AppState>,
    Json(req): Json<CreateAgaReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    // AWS Global Accelerator control plane is always us-west-2
    let ga_region = "us-west-2";
    let ga_host = "globalaccelerator.us-west-2.amazonaws.com";
    let acc_name = req
        .name
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| format!("aga-{}", req.instance_id));

    let acc_res = client
        .json_rpc(
            "globalaccelerator",
            ga_region,
            ga_host,
            "GlobalAccelerator_V20180706.CreateAccelerator",
            json!({
                "Name": acc_name,
                "IpAddressType": "IPV4",
                "Enabled": true,
                "IdempotencyToken": uuid::Uuid::new_v4().to_string(),
            }),
            "application/x-amz-json-1.1",
        )
        .await?;

    let acc = acc_res.get("Accelerator").cloned().unwrap_or(json!({}));
    let acc_arn = acc
        .get("AcceleratorArn")
        .and_then(|x| x.as_str())
        .ok_or_else(|| AppError::internal("创建 AGA 未返回 AcceleratorArn"))?
        .to_string();

    let listener_res = client
        .json_rpc(
            "globalaccelerator",
            ga_region,
            ga_host,
            "GlobalAccelerator_V20180706.CreateListener",
            json!({
                "AcceleratorArn": acc_arn,
                "PortRanges": [{ "FromPort": req.from_port, "ToPort": req.to_port }],
                "Protocol": req.protocol,
                "ClientAffinity": "NONE",
                "IdempotencyToken": uuid::Uuid::new_v4().to_string(),
            }),
            "application/x-amz-json-1.1",
        )
        .await?;

    let listener_arn = listener_res
        .pointer("/Listener/ListenerArn")
        .and_then(|x| x.as_str())
        .ok_or_else(|| AppError::internal("创建 AGA Listener 失败"))?
        .to_string();

    let ep_res = client
        .json_rpc(
            "globalaccelerator",
            ga_region,
            ga_host,
            "GlobalAccelerator_V20180706.CreateEndpointGroup",
            json!({
                "ListenerArn": listener_arn,
                "EndpointGroupRegion": req.region,
                "EndpointConfigurations": [{
                    "EndpointId": req.instance_id,
                    "Weight": 128,
                    "ClientIPPreservationEnabled": false
                }],
                "IdempotencyToken": uuid::Uuid::new_v4().to_string(),
            }),
            "application/x-amz-json-1.1",
        )
        .await?;

    state.store.record_audit(
        "ec2:create_aga",
        &req.region,
        &req.instance_id,
        format!("创建 Global Accelerator ({acc_name})"),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "accelerator": acc,
        "listener_arn": listener_arn,
        "endpoint_group": ep_res.get("EndpointGroup"),
    })))
}


pub(super) fn parse_eips_xml(axml: &str, inst_names: &HashMap<String, String>) -> Vec<Value> {
    let mut eips = Vec::new();
    let Ok(adoc) = roxmltree::Document::parse(axml) else {
        return eips;
    };
    for item in adoc.descendants().filter(|n| {
        n.is_element()
            && n.tag_name().name() == "item"
            && n.parent()
                .map(|p| p.tag_name().name() == "addressesSet")
                .unwrap_or(false)
    }) {
        let alloc_id = xml_child_text(item, "allocationId").unwrap_or_default();
        let public_ip = xml_child_text(item, "publicIp").unwrap_or_default();
        if alloc_id.is_empty() && public_ip.is_empty() {
            continue;
        }
        let assoc_id = xml_child_text(item, "associationId").unwrap_or_default();
        let instance_id = xml_child_text(item, "instanceId").unwrap_or_default();
        let eni_id = xml_child_text(item, "networkInterfaceId").unwrap_or_default();
        let private_ip = xml_child_text(item, "privateIpAddress").unwrap_or_default();
        let domain = xml_child_text(item, "domain").unwrap_or_else(|| "vpc".into());
        let border_group = xml_child_text(item, "networkBorderGroup").unwrap_or_default();
        let mut tag_name = String::new();
        if let Some(tag_set) = item.children().find(|n| n.tag_name().name() == "tagSet") {
            for t in tag_set.children().filter(|n| n.tag_name().name() == "item") {
                if xml_child_text(t, "key").as_deref() == Some("Name") {
                    tag_name = xml_child_text(t, "value").unwrap_or_default();
                }
            }
        }
        let is_attached = !assoc_id.is_empty() || !instance_id.is_empty() || !eni_id.is_empty();
        let instance_name = if !instance_id.is_empty() {
            inst_names.get(&instance_id).cloned().unwrap_or_default()
        } else {
            String::new()
        };
        eips.push(json!({
            "allocation_id": alloc_id,
            "public_ip": public_ip,
            "association_id": assoc_id,
            "instance_id": instance_id,
            "instance_name": instance_name,
            "network_interface_id": eni_id,
            "private_ip": private_ip,
            "domain": domain,
            "name": tag_name,
            "network_border_group": border_group,
            "is_attached": is_attached,
        }));
    }
    // Sort: unattached (idle) first so cost-leaking EIPs stand out, then by public IP
    eips.sort_by(|a, b| {
        let a_att = a.get("is_attached").and_then(|v| v.as_bool()).unwrap_or(false);
        let b_att = b.get("is_attached").and_then(|v| v.as_bool()).unwrap_or(false);
        a_att.cmp(&b_att).then_with(|| {
            let a_ip = a.get("public_ip").and_then(|v| v.as_str()).unwrap_or("");
            let b_ip = b.get("public_ip").and_then(|v| v.as_str()).unwrap_or("");
            a_ip.cmp(b_ip)
        })
    });
    eips
}

pub async fn list_eips(
    State(state): State<AppState>,
    Json(req): Json<RegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    let (addr_res, inst_res) = tokio::join!(
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeAddresses", &[]),
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeInstances", &[])
    );
    let addr_xml = addr_res?;

    let mut inst_names: HashMap<String, String> = HashMap::new();
    let mut bindable_instances: Vec<Value> = Vec::new();
    if let Ok(ixml) = inst_res {
        if let Ok(idoc) = roxmltree::Document::parse(&ixml) {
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
                if iid.is_empty() || st == "terminated" || st == "shutting-down" {
                    continue;
                }
                let mut name = String::new();
                if let Some(tag_set) = item.children().find(|n| n.tag_name().name() == "tagSet") {
                    for t in tag_set.children().filter(|n| n.tag_name().name() == "item") {
                        if xml_child_text(t, "key").as_deref() == Some("Name") {
                            name = xml_child_text(t, "value").unwrap_or_default();
                        }
                    }
                }
                inst_names.insert(iid.clone(), name.clone());
                bindable_instances.push(json!({
                    "instance_id": iid,
                    "name": name,
                    "state": st,
                    "public_ip": xml_child_text(item, "ipAddress").unwrap_or_default(),
                    "private_ip": xml_child_text(item, "privateIpAddress").unwrap_or_default(),
                    "vpc_id": xml_child_text(item, "vpcId").unwrap_or_default(),
                }));
            }
        }
    }

    let eips = parse_eips_xml(&addr_xml, &inst_names);
    Ok(Json(json!({
        "region": region,
        "eips": eips,
        "instances": bindable_instances,
    })))
}

#[derive(Deserialize)]
pub struct AllocateStandaloneEipReq {
    pub region: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub instance_id: String,
}

pub async fn allocate_standalone_eip(
    State(state): State<AppState>,
    Json(req): Json<AllocateStandaloneEipReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    let alloc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "AllocateAddress",
            &[("Domain".into(), "vpc".into())],
        )
        .await?;
    let alloc_doc = roxmltree::Document::parse(&alloc_xml)
        .map_err(|e| AppError::internal(format!("parse AllocateAddress: {e}")))?;
    let alloc_id = xml_descendant_text(alloc_doc.root_element(), "allocationId")
        .ok_or_else(|| AppError::internal("未返回 AllocationId"))?;
    let public_ip = xml_descendant_text(alloc_doc.root_element(), "publicIp").unwrap_or_default();

    let name_trimmed = req.name.trim();
    if !name_trimmed.is_empty() {
        let _ = client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "CreateTags",
                &[
                    ("ResourceId.1".into(), alloc_id.clone()),
                    ("Tag.1.Key".into(), "Name".into()),
                    ("Tag.1.Value".into(), name_trimmed.to_string()),
                ],
            )
            .await;
    }

    let mut assoc_id = String::new();
    let iid_trimmed = req.instance_id.trim();
    if !iid_trimmed.is_empty() {
        let assoc_xml = client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "AssociateAddress",
                &[
                    ("InstanceId".into(), iid_trimmed.to_string()),
                    ("AllocationId".into(), alloc_id.clone()),
                ],
            )
            .await?;
        assoc_id = roxmltree::Document::parse(&assoc_xml)
            .ok()
            .and_then(|d| xml_descendant_text(d.root_element(), "associationId"))
            .unwrap_or_default();
    }

    let detail = if !iid_trimmed.is_empty() {
        format!("申请并绑定弹性 IP ({public_ip} / {alloc_id}) -> {iid_trimmed}")
    } else {
        format!("申请弹性 IP ({public_ip} / {alloc_id})")
    };
    state
        .store
        .record_audit("ec2:allocate_eip", region, &alloc_id, detail, true);

    Ok(Json(json!({
        "ok": true,
        "allocation_id": alloc_id,
        "association_id": assoc_id,
        "public_ip": public_ip,
    })))
}

#[derive(Deserialize)]
pub struct AssociateEipReq {
    pub region: String,
    pub allocation_id: String,
    pub instance_id: String,
}

pub async fn associate_eip(
    State(state): State<AppState>,
    Json(req): Json<AssociateEipReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);
    let alloc_id = req.allocation_id.trim();
    let iid = req.instance_id.trim();
    if alloc_id.is_empty() || iid.is_empty() {
        return Err(AppError::bad_request("缺少 AllocationId 或 InstanceId"));
    }

    let assoc_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "AssociateAddress",
            &[
                ("AllocationId".into(), alloc_id.to_string()),
                ("InstanceId".into(), iid.to_string()),
            ],
        )
        .await?;
    let assoc_id = roxmltree::Document::parse(&assoc_xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "associationId"))
        .unwrap_or_default();

    state.store.record_audit(
        "ec2:associate_eip",
        region,
        alloc_id,
        format!("绑定弹性 IP ({alloc_id}) -> {iid}"),
        true,
    );
    Ok(Json(json!({
        "ok": true,
        "allocation_id": alloc_id,
        "association_id": assoc_id,
        "instance_id": iid,
    })))
}

#[derive(Deserialize)]
pub struct DisassociateEipReq {
    pub region: String,
    pub association_id: String,
    #[serde(default)]
    pub allocation_id: String,
}

pub async fn disassociate_eip(
    State(state): State<AppState>,
    Json(req): Json<DisassociateEipReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let assoc_id = req.association_id.trim();
    if assoc_id.is_empty() {
        return Err(AppError::bad_request("缺少 AssociationId"));
    }

    client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "DisassociateAddress",
            &[("AssociationId".into(), assoc_id.to_string())],
        )
        .await?;

    let target = if req.allocation_id.trim().is_empty() {
        assoc_id
    } else {
        req.allocation_id.trim()
    };
    state.store.record_audit(
        "ec2:disassociate_eip",
        region,
        target,
        format!("解绑弹性 IP ({assoc_id})"),
        true,
    );
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct ReleaseEipReq {
    pub region: String,
    pub allocation_id: String,
    #[serde(default)]
    pub association_id: Option<String>,
}

pub async fn release_eip(
    State(state): State<AppState>,
    Json(req): Json<ReleaseEipReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);
    let mut detached = false;
    if let Some(assoc_id) = req
        .association_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "DisassociateAddress",
                &[("AssociationId".into(), assoc_id.to_string())],
            )
            .await?;
        detached = true;
    }
    client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "ReleaseAddress",
            &[("AllocationId".into(), req.allocation_id.clone())],
        )
        .await?;
    state.store.record_audit(
        "ec2:release_eip",
        region,
        &req.allocation_id,
        if detached {
            "解绑并释放弹性 IP"
        } else {
            "释放弹性 IP"
        },
        true,
    );
    Ok(Json(json!({ "ok": true })))
}


#[derive(Deserialize)]
pub struct Ec2FirewallReq {
    pub region: String,
    pub instance_id: String,
    pub op: String, // "list" | "open_all" | "add_rule" | "revoke_rule"
    pub group_id: Option<String>,
    pub protocol: Option<String>, // "tcp" | "udp" | "icmp" | "all" | "-1"
    pub from_port: Option<i32>,
    pub to_port: Option<i32>,
    pub cidr: Option<String>, // "0.0.0.0/0" | "::/0" | "both" | custom CIDR
    pub is_ipv6: Option<bool>,
    pub description: Option<String>,
}

fn normalize_ec2_proto(p: &str) -> String {
    match p.trim().to_lowercase().as_str() {
        "all" | "-1" => "-1".into(),
        "tcp" => "tcp".into(),
        "udp" => "udp".into(),
        "icmp" => "icmp".into(),
        "icmpv6" => "icmpv6".into(),
        other => other.to_string(),
    }
}

pub async fn manage_firewall(
    State(state): State<AppState>,
    Json(req): Json<Ec2FirewallReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    match req.op.as_str() {
        "list" => {
            // Find security groups attached to this instance (or query specific group_id directly)
            let mut sg_ids: Vec<String> = Vec::new();
            if let Some(gid) = &req.group_id {
                if !gid.trim().is_empty() {
                    sg_ids.push(gid.trim().to_string());
                }
            }
            if sg_ids.is_empty() {
                let ixml = client
                    .query_xml(
                        "ec2",
                        region,
                        &host,
                        "2016-11-15",
                        "DescribeInstances",
                        &[("InstanceId.1".into(), req.instance_id.clone())],
                    )
                    .await?;
                let idoc = roxmltree::Document::parse(&ixml)
                    .map_err(|e| AppError::internal(format!("parse instance SGs: {e}")))?;
                for item in idoc.descendants().filter(|n| {
                    n.is_element()
                        && n.tag_name().name() == "item"
                        && n.parent()
                            .map(|p| p.tag_name().name() == "groupSet")
                            .unwrap_or(false)
                }) {
                    if let Some(gid) = xml_child_text(item, "groupId") {
                        if !sg_ids.contains(&gid) {
                            sg_ids.push(gid);
                        }
                    }
                }
            }
            if sg_ids.is_empty() {
                return Ok(Json(json!({ "security_groups": [] })));
            }

            let params: Vec<(String, String)> = sg_ids
                .iter()
                .enumerate()
                .map(|(i, id)| (format!("GroupId.{}", i + 1), id.clone()))
                .collect();
            let sxml = client
                .query_xml("ec2", region, &host, "2016-11-15", "DescribeSecurityGroups", &params)
                .await?;
            let sdoc = roxmltree::Document::parse(&sxml)
                .map_err(|e| AppError::internal(format!("parse DescribeSecurityGroups: {e}")))?;

            let mut groups = Vec::new();
            for sg in sdoc.descendants().filter(|n| {
                n.is_element()
                    && n.tag_name().name() == "item"
                    && n.parent()
                        .map(|p| p.tag_name().name() == "securityGroupInfo")
                        .unwrap_or(false)
            }) {
                let gid = xml_child_text(sg, "groupId").unwrap_or_default();
                let gname = xml_child_text(sg, "groupName").unwrap_or_default();
                let gdesc = xml_child_text(sg, "groupDescription").unwrap_or_default();
                let mut rules = Vec::new();

                if let Some(perms) = sg.children().find(|n| n.tag_name().name() == "ipPermissions") {
                    for perm in perms.children().filter(|n| n.is_element() && n.tag_name().name() == "item") {
                        let raw_proto = xml_child_text(perm, "ipProtocol").unwrap_or_else(|| "-1".into());
                        let proto_label = if raw_proto == "-1" { "all".to_string() } else { raw_proto.clone() };
                        let from_p = xml_child_text(perm, "fromPort").and_then(|s| s.parse::<i32>().ok());
                        let to_p = xml_child_text(perm, "toPort").and_then(|s| s.parse::<i32>().ok());

                        if let Some(v4s) = perm.children().find(|n| n.tag_name().name() == "ipRanges") {
                            for r in v4s.children().filter(|n| n.is_element() && n.tag_name().name() == "item") {
                                let cidr = xml_child_text(r, "cidrIp").unwrap_or_default();
                                let desc = xml_child_text(r, "description").unwrap_or_default();
                                rules.push(json!({
                                    "id": format!("v4|{}|{:?}|{:?}|{}", raw_proto, from_p, to_p, cidr),
                                    "protocol": proto_label,
                                    "raw_protocol": raw_proto,
                                    "from_port": from_p,
                                    "to_port": to_p,
                                    "cidr": cidr,
                                    "is_ipv6": false,
                                    "description": desc,
                                }));
                            }
                        }
                        if let Some(v6s) = perm.children().find(|n| n.tag_name().name() == "ipv6Ranges") {
                            for r in v6s.children().filter(|n| n.is_element() && n.tag_name().name() == "item") {
                                let cidr = xml_child_text(r, "cidrIpv6").unwrap_or_default();
                                let desc = xml_child_text(r, "description").unwrap_or_default();
                                rules.push(json!({
                                    "id": format!("v6|{}|{:?}|{:?}|{}", raw_proto, from_p, to_p, cidr),
                                    "protocol": proto_label,
                                    "raw_protocol": raw_proto,
                                    "from_port": from_p,
                                    "to_port": to_p,
                                    "cidr": cidr,
                                    "is_ipv6": true,
                                    "description": desc,
                                }));
                            }
                        }
                    }
                }

                groups.push(json!({
                    "group_id": gid,
                    "group_name": gname,
                    "description": gdesc,
                    "rules": rules,
                }));
            }
            Ok(Json(json!({ "security_groups": groups })))
        }
        "open_all" => {
            let gid = req
                .group_id
                .ok_or_else(|| AppError::bad_request("缺少安全组 ID"))?;
            // Authorize IPv4 0.0.0.0/0 and IPv6 ::/0 separately so duplicate on one doesn't block the other
            let r4 = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "AuthorizeSecurityGroupIngress",
                    &[
                        ("GroupId".into(), gid.clone()),
                        ("IpPermissions.1.IpProtocol".into(), "-1".into()),
                        ("IpPermissions.1.IpRanges.1.CidrIp".into(), "0.0.0.0/0".into()),
                        (
                            "IpPermissions.1.IpRanges.1.Description".into(),
                            "Open All IPv4 (AWS Panel)".into(),
                        ),
                    ],
                )
                .await;
            let r6 = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "AuthorizeSecurityGroupIngress",
                    &[
                        ("GroupId".into(), gid.clone()),
                        ("IpPermissions.1.IpProtocol".into(), "-1".into()),
                        ("IpPermissions.1.Ipv6Ranges.1.CidrIpv6".into(), "::/0".into()),
                        (
                            "IpPermissions.1.Ipv6Ranges.1.Description".into(),
                            "Open All IPv6 (AWS Panel)".into(),
                        ),
                    ],
                )
                .await;
            if let (Err(e4), Err(e6)) = (&r4, &r6) {
                if !e4.code.contains("Duplicate") && !e6.code.contains("Duplicate") {
                    return Err(AppError::aws(400, e4.code.clone(), e4.message.clone()));
                }
            }
            state.store.record_audit(
                "ec2:firewall_open_all",
                region,
                format!("{} ({})", req.instance_id, gid),
                "一键放行全部入站端口 (IPv4 0.0.0.0/0 + IPv6 ::/0)",
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        "add_rule" => {
            let gid = req
                .group_id
                .ok_or_else(|| AppError::bad_request("缺少安全组 ID"))?;
            let proto = normalize_ec2_proto(req.protocol.as_deref().unwrap_or("tcp"));
            let cidr_raw = req.cidr.as_deref().unwrap_or("both").trim();
            let desc = req.description.unwrap_or_default();

            let targets: Vec<(String, bool)> = if cidr_raw.eq_ignore_ascii_case("both") || cidr_raw.is_empty() {
                vec![("0.0.0.0/0".into(), false), ("::/0".into(), true)]
            } else {
                let is_v6 = cidr_raw.contains(':');
                let normalized = if cidr_raw.contains('/') {
                    cidr_raw.to_string()
                } else if is_v6 {
                    format!("{cidr_raw}/128")
                } else {
                    format!("{cidr_raw}/32")
                };
                vec![(normalized, is_v6)]
            };

            let mut any_ok = false;
            let mut last_err: Option<AppError> = None;
            for (cidr, is_v6) in &targets {
                let mut params = vec![
                    ("GroupId".into(), gid.clone()),
                    ("IpPermissions.1.IpProtocol".into(), proto.clone()),
                ];
                if proto != "-1" {
                    let fp = req.from_port.unwrap_or(if proto == "icmp" || proto == "icmpv6" { -1 } else { 80 });
                    let tp = req.to_port.unwrap_or(fp);
                    params.push(("IpPermissions.1.FromPort".into(), fp.to_string()));
                    params.push(("IpPermissions.1.ToPort".into(), tp.to_string()));
                }
                if *is_v6 {
                    params.push(("IpPermissions.1.Ipv6Ranges.1.CidrIpv6".into(), cidr.clone()));
                    if !desc.trim().is_empty() {
                        params.push(("IpPermissions.1.Ipv6Ranges.1.Description".into(), desc.trim().into()));
                    }
                } else {
                    params.push(("IpPermissions.1.IpRanges.1.CidrIp".into(), cidr.clone()));
                    if !desc.trim().is_empty() {
                        params.push(("IpPermissions.1.IpRanges.1.Description".into(), desc.trim().into()));
                    }
                }

                match client
                    .query_xml("ec2", region, &host, "2016-11-15", "AuthorizeSecurityGroupIngress", &params)
                    .await
                {
                    Ok(_) => any_ok = true,
                    Err(e) if e.code.contains("Duplicate") => any_ok = true,
                    Err(e) => last_err = Some(e),
                }
            }

            if !any_ok {
                if let Some(e) = last_err {
                    return Err(e);
                }
            }

            state.store.record_audit(
                "ec2:firewall_add",
                region,
                format!("{} ({})", req.instance_id, gid),
                format!(
                    "放行 {} {:?}-{:?} ({})",
                    proto, req.from_port, req.to_port, cidr_raw
                ),
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        "revoke_rule" => {
            let gid = req
                .group_id
                .ok_or_else(|| AppError::bad_request("缺少安全组 ID"))?;
            let proto = normalize_ec2_proto(req.protocol.as_deref().unwrap_or("tcp"));
            let cidr = req
                .cidr
                .ok_or_else(|| AppError::bad_request("缺少规则来源 CIDR"))?;
            let is_v6 = req.is_ipv6.unwrap_or_else(|| cidr.contains(':'));

            let mut params = vec![
                ("GroupId".into(), gid.clone()),
                ("IpPermissions.1.IpProtocol".into(), proto.clone()),
            ];
            if proto != "-1" {
                if let Some(fp) = req.from_port {
                    params.push(("IpPermissions.1.FromPort".into(), fp.to_string()));
                }
                if let Some(tp) = req.to_port {
                    params.push(("IpPermissions.1.ToPort".into(), tp.to_string()));
                }
            }
            if is_v6 {
                params.push(("IpPermissions.1.Ipv6Ranges.1.CidrIpv6".into(), cidr.clone()));
            } else {
                params.push(("IpPermissions.1.IpRanges.1.CidrIp".into(), cidr.clone()));
            }

            client
                .query_xml("ec2", region, &host, "2016-11-15", "RevokeSecurityGroupIngress", &params)
                .await?;
            state.store.record_audit(
                "ec2:firewall_revoke",
                region,
                format!("{} ({})", req.instance_id, gid),
                format!("删除入站规则 {} {:?}-{:?} ({})", proto, req.from_port, req.to_port, cidr),
                true,
            );
            Ok(Json(json!({ "ok": true })))
        }
        _ => Err(AppError::bad_request("不支持的 EC2 防火墙操作")),
    }
}

