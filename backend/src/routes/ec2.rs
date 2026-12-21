use crate::aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient};
use crate::catalog::{ami_filter_for_os, infer_arch_for_instance_type};
use crate::error::AppError;
use crate::models::{InstanceTypeInfo, LaunchTemplate};
use crate::routes::AppState;
use axum::extract::{Path, Query, State};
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

fn ec2_host(region: &str) -> String {
    format!("ec2.{region}.amazonaws.com")
}

#[derive(Deserialize)]
pub struct RegionReq {
    pub region: String,
}

#[derive(Deserialize)]
pub struct RegionQuery {
    pub region: String,
}

#[derive(Deserialize)]
pub struct CheckInstancesReq {
    pub region: String,
    #[serde(default = "default_true")]
    pub include_traffic: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Serialize)]
pub struct QuotaItem {
    pub code: String,
    pub name: String,
    pub value: Option<f64>,
    pub unit: String,
    pub error: Option<String>,
}

pub async fn check_quota(
    State(state): State<AppState>,
    Json(req): Json<RegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim().to_string();
    let sq_host = format!("servicequotas.{region}.amazonaws.com");

    let quotas: Vec<(&str, &str, &str)> = vec![
        ("ec2", "L-1216C47A", "按需标准实例 vCPU 配额 (On-Demand Standard A/C/D/H/I/M/R/T/Z)"),
        ("ec2", "L-34B43A08", "Spot 标准实例 vCPU 配额 (All Standard Spot)"),
        ("ec2", "L-417A185B", "按需 G/VT GPU 实例 vCPU 配额 (On-Demand G & VT)"),
        ("ec2", "L-DB2E81BA", "Spot G/VT GPU 实例 vCPU 配额 (Spot G & VT)"),
        ("ec2", "L-43DA4232", "按需 P 系列 GPU 实例 vCPU 配额 (On-Demand P)"),
        ("ec2", "L-7212CCBC", "Spot P 系列 GPU 实例 vCPU 配额 (Spot P)"),
        ("ec2", "L-74FC7D96", "按需 F 实例 vCPU 配额 (On-Demand F)"),
        ("ec2", "L-0263D0A3", "弹性 IP 数量上限 (EC2-VPC Elastic IPs)"),
    ];

    let futs = quotas.into_iter().map(|(svc, code, label)| {
        let client = client.clone();
        let region = region.clone();
        let sq_host = sq_host.clone();
        async move {
            let res = client
                .json_rpc(
                    "servicequotas",
                    &region,
                    &sq_host,
                    "ServiceQuotasV20190624.GetServiceQuota",
                    json!({
                        "ServiceCode": svc,
                        "QuotaCode": code
                    }),
                    "application/x-amz-json-1.1",
                )
                .await;

            match res {
                Ok(v) => {
                    let q = v.get("Quota");
                    let val = q.and_then(|x| x.get("Value")).and_then(|x| x.as_f64());
                    let unit = q
                        .and_then(|x| x.get("Unit"))
                        .and_then(|x| x.as_str())
                        .unwrap_or("None")
                        .to_string();
                    QuotaItem {
                        code: code.to_string(),
                        name: label.to_string(),
                        value: val,
                        unit: if unit == "None" { "vCPU / Count".into() } else { unit },
                        error: None,
                    }
                }
                Err(e) => {
                    // Fallback to GetAWSDefaultServiceQuota if applied quota not found
                    let def = client
                        .json_rpc(
                            "servicequotas",
                            &region,
                            &sq_host,
                            "ServiceQuotasV20190624.GetAWSDefaultServiceQuota",
                            json!({
                                "ServiceCode": svc,
                                "QuotaCode": code
                            }),
                            "application/x-amz-json-1.1",
                        )
                        .await;
                    match def {
                        Ok(v) => {
                            let q = v.get("Quota");
                            let val = q.and_then(|x| x.get("Value")).and_then(|x| x.as_f64());
                            QuotaItem {
                                code: code.to_string(),
                                name: label.to_string(),
                                value: val,
                                unit: "Default".into(),
                                error: None,
                            }
                        }
                        Err(_) => QuotaItem {
                            code: code.to_string(),
                            name: label.to_string(),
                            value: None,
                            unit: "-".into(),
                            error: Some(e.message),
                        },
                    }
                }
            }
        }
    });

    let items = join_all(futs).await;
    Ok(Json(json!({
        "region": region,
        "quotas": items,
    })))
}

pub async fn list_instance_types(
    State(state): State<AppState>,
    Query(q): Query<RegionQuery>,
) -> Result<Json<Vec<InstanceTypeInfo>>, AppError> {
    let region = q.region.trim();
    let proxy = state.store.get_proxy();

    // 1. Primary (IAM-free): AWS public calculator.aws catalog (1 cached request, zero AWS IAM permissions)
    if let Ok(pricing_data) =
        crate::pricing::fetch_ec2_ondemand_pricing(&proxy, region, "linux", false).await
    {
        if !pricing_data.instance_types.is_empty() {
            return Ok(Json(pricing_data.instance_types));
        }
    }

    // 2. Fallback: EC2 DescribeInstanceTypes if IAM allows it
    let Ok((_, client)) = state.aws_client() else {
        return Ok(Json(crate::catalog::default_instance_types()));
    };
    let host = ec2_host(region);
    let mut results = Vec::new();
    let mut next_token: Option<String> = None;

    for _ in 0..8 {
        let mut params = vec![("MaxResults".into(), "100".into())];
        if let Some(tok) = &next_token {
            params.push(("NextToken".into(), tok.clone()));
        }
        let xml = match client
            .query_xml("ec2", region, &host, "2016-11-15", "DescribeInstanceTypes", &params)
            .await
        {
            Ok(x) => x,
            Err(_) => break,
        };
        let doc = match roxmltree::Document::parse(&xml) {
            Ok(d) => d,
            Err(_) => break,
        };

        for item in doc
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "instanceTypeSet").unwrap_or(false))
        {
            let itype = xml_child_text(item, "instanceType").unwrap_or_default();
            if itype.is_empty() {
                continue;
            }
            let vcpu = item
                .children()
                .find(|n| n.tag_name().name() == "vCpuInfo")
                .and_then(|n| xml_child_text(n, "defaultVCpus"))
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(1);
            let mem_mib = item
                .children()
                .find(|n| n.tag_name().name() == "memoryInfo")
                .and_then(|n| xml_child_text(n, "sizeInMiB"))
                .and_then(|s| s.parse::<f64>().ok())
                .unwrap_or(1024.0);
            let network = item
                .children()
                .find(|n| n.tag_name().name() == "networkInfo")
                .and_then(|n| xml_child_text(n, "networkPerformance"))
                .unwrap_or_else(|| "Standard".into());
            let arch = item
                .children()
                .find(|n| n.tag_name().name() == "processorInfo")
                .and_then(|n| xml_descendant_text(n, "item"))
                .unwrap_or_else(|| infer_arch_for_instance_type(&itype).to_string());

            results.push(InstanceTypeInfo {
                instance_type: itype,
                vcpu,
                memory_gib: (mem_mib / 1024.0 * 100.0).round() / 100.0,
                network,
                arch,
            });
        }

        next_token = xml_child_text(doc.root_element(), "nextToken");
        if next_token.is_none() {
            break;
        }
    }

    if results.is_empty() {
        return Ok(Json(crate::catalog::default_instance_types()));
    }
    results.sort_by(|a, b| a.instance_type.cmp(&b.instance_type));
    Ok(Json(results))
}

pub async fn list_key_pairs(
    State(state): State<AppState>,
    Query(q): Query<RegionQuery>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = q.region.trim();
    let xml = client
        .query_xml("ec2", region, &ec2_host(region), "2016-11-15", "DescribeKeyPairs", &[])
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse key pairs: {e}")))?;

    let mut keys = Vec::new();
    for item in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "keySet").unwrap_or(false))
    {
        keys.push(json!({
            "key_name": xml_child_text(item, "keyName").unwrap_or_default(),
            "key_pair_id": xml_child_text(item, "keyPairId").unwrap_or_default(),
            "key_type": xml_child_text(item, "keyType").unwrap_or_default(),
            "fingerprint": xml_child_text(item, "keyFingerprint").unwrap_or_default(),
        }));
    }
    Ok(Json(json!({ "key_pairs": keys })))
}

#[derive(Deserialize)]
pub struct CreateKeyPairReq {
    pub region: String,
    pub key_name: String,
    #[serde(default = "default_true")]
    pub save_to_panel: bool,
}

pub async fn create_key_pair(
    State(state): State<AppState>,
    Json(req): Json<CreateKeyPairReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let xml = client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "CreateKeyPair",
            &[
                ("KeyName".into(), req.key_name.trim().into()),
                ("KeyType".into(), "rsa".into()),
                ("KeyFormat".into(), "pem".into()),
            ],
        )
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse create key pair: {e}")))?;
    let root = doc.root_element();
    let key_name = xml_descendant_text(root, "keyName").unwrap_or_default();
    let key_pair_id = xml_descendant_text(root, "keyPairId").unwrap_or_default();
    let key_material = xml_descendant_text(root, "keyMaterial").unwrap_or_default();

    let mut managed_id = None;
    if req.save_to_panel && !key_material.is_empty() {
        if let Ok(saved) = state.store.save_managed_key(
            region.to_string(),
            key_name.clone(),
            key_pair_id.clone(),
            key_material.clone(),
        ) {
            managed_id = Some(saved.id);
        }
    }
    state.store.record_audit(
        "ec2:create_key_pair",
        region,
        &key_name,
        if managed_id.is_some() {
            "创建密钥对并已加密托管到面板"
        } else {
            "创建密钥对"
        },
        true,
    );

    Ok(Json(json!({
        "key_name": key_name,
        "key_pair_id": key_pair_id,
        "key_material": key_material,
        "managed_id": managed_id,
    })))
}

#[derive(Deserialize)]
pub struct OptionalRegionQuery {
    pub region: Option<String>,
}

pub async fn list_managed_keys(
    State(state): State<AppState>,
    Query(q): Query<OptionalRegionQuery>,
) -> Json<Value> {
    let keys = state.store.list_managed_keys(q.region.as_deref());
    Json(json!({ "managed_keys": keys }))
}

pub async fn delete_managed_key(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    state
        .store
        .delete_managed_key(&id)
        .map_err(AppError::not_found)?;
    state
        .store
        .record_audit("ec2:delete_managed_key", "-", &id, "删除面板托管私钥", true);
    Ok(Json(json!({ "ok": true })))
}

pub async fn download_managed_key(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let key = state
        .store
        .get_managed_key_full(&id)
        .ok_or_else(|| AppError::not_found("托管密钥不存在"))?;
    state.store.record_audit(
        "ec2:download_managed_key",
        &key.region,
        &key.key_name,
        "从面板下载托管私钥 (.pem)",
        true,
    );
    Ok(Json(json!({
        "key_name": key.key_name,
        "region": key.region,
        "key_pair_id": key.key_pair_id,
        "key_material": key.private_key_pem,
    })))
}

// Launch Templates CRUD
pub async fn list_templates(State(state): State<AppState>) -> Json<Vec<LaunchTemplate>> {
    Json(state.store.list_templates())
}

pub async fn save_template(
    State(state): State<AppState>,
    Json(tpl): Json<LaunchTemplate>,
) -> Result<Json<LaunchTemplate>, AppError> {
    if tpl.name.trim().is_empty() {
        return Err(AppError::bad_request("模板名称不能为空"));
    }
    let saved = state
        .store
        .save_template(tpl)
        .map_err(AppError::internal)?;
    Ok(Json(saved))
}

pub async fn delete_template(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    state
        .store
        .delete_template(&id)
        .map_err(AppError::not_found)?;
    Ok(Json(json!({ "ok": true })))
}

async fn resolve_latest_ami(
    client: &AwsClient,
    region: &str,
    os_id: &str,
    arch: &str,
) -> Result<(String, String, String), AppError> {
    let (owner, name_pattern) = ami_filter_for_os(os_id, arch);
    let params = vec![
        ("Owner.1".into(), owner.into()),
        ("Filter.1.Name".into(), "name".into()),
        ("Filter.1.Value.1".into(), name_pattern),
        ("Filter.2.Name".into(), "state".into()),
        ("Filter.2.Value.1".into(), "available".into()),
        ("Filter.3.Name".into(), "architecture".into()),
        ("Filter.3.Value.1".into(), arch.into()),
    ];
    let xml = client
        .query_xml("ec2", region, &ec2_host(region), "2016-11-15", "DescribeImages", &params)
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse AMI response: {e}")))?;

    let mut candidates: Vec<(String, String, String, String)> = Vec::new();
    for item in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "imagesSet").unwrap_or(false))
    {
        let image_id = xml_child_text(item, "imageId").unwrap_or_default();
        let created = xml_child_text(item, "creationDate").unwrap_or_default();
        let name = xml_child_text(item, "name").unwrap_or_default();
        let root_dev = xml_child_text(item, "rootDeviceName").unwrap_or_else(|| "/dev/sda1".into());
        if !image_id.is_empty() {
            candidates.push((created, image_id, root_dev, name));
        }
    }
    candidates.sort_by(|a, b| b.0.cmp(&a.0));
    candidates
        .into_iter()
        .next()
        .map(|(_, id, dev, name)| (id, dev, name))
        .ok_or_else(|| {
            AppError::not_found(format!(
                "在区域 {region} 未找到匹配的 {os_id} ({arch}) 官方镜像，请尝试切换机型架构或系统"
            ))
        })
}

async fn ensure_open_security_group(
    client: &AwsClient,
    region: &str,
    vpc_id: &str,
) -> Result<String, AppError> {
    let host = ec2_host(region);
    let sg_name = "awspanel-open-sg";
    let xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeSecurityGroups",
            &[
                ("Filter.1.Name".into(), "group-name".into()),
                ("Filter.1.Value.1".into(), sg_name.into()),
                ("Filter.2.Name".into(), "vpc-id".into()),
                ("Filter.2.Value.1".into(), vpc_id.into()),
            ],
        )
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse SG: {e}")))?;
    if let Some(gid) = xml_descendant_text(doc.root_element(), "groupId") {
        return Ok(gid);
    }

    let c_xml = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "CreateSecurityGroup",
            &[
                ("GroupName".into(), sg_name.into()),
                ("GroupDescription".into(), "Managed by AWS Panel (All traffic)".into()),
                ("VpcId".into(), vpc_id.into()),
            ],
        )
        .await?;
    let cdoc = roxmltree::Document::parse(&c_xml)
        .map_err(|e| AppError::internal(format!("parse create SG: {e}")))?;
    let gid = xml_descendant_text(cdoc.root_element(), "groupId")
        .ok_or_else(|| AppError::internal("创建安全组未返回 GroupId"))?;

    // Open IPv4 + IPv6 all inbound traffic
    let _ = client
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
                ("IpPermissions.1.Ipv6Ranges.1.CidrIpv6".into(), "::/0".into()),
            ],
        )
        .await;

    Ok(gid)
}

fn pick_free_ipv6_slash64(vpc_v56: &str, used_cidrs: &[String]) -> String {
    let base_str = vpc_v56.split('/').next().unwrap_or(vpc_v56).trim();
    if let Ok(base_ip) = base_str.parse::<std::net::Ipv6Addr>() {
        let base_u128 = u128::from(base_ip) & (!0u128 << 72);
        let used_prefixes: std::collections::HashSet<u128> = used_cidrs
            .iter()
            .filter_map(|c| {
                c.split('/')
                    .next()
                    .and_then(|s| s.trim().parse::<std::net::Ipv6Addr>().ok())
                    .map(|ip| u128::from(ip) & (!0u128 << 64))
            })
            .collect();
        for slot in 0u128..=255u128 {
            let cand = base_u128 | (slot << 64);
            if !used_prefixes.contains(&cand) {
                return format!("{}/64", std::net::Ipv6Addr::from(cand));
            }
        }
    }
    format!("{base_str}/64")
}

async fn find_default_vpc_and_subnet(
    client: &AwsClient,
    region: &str,
    need_ipv6: bool,
    instance_type: &str,
) -> Result<(String, Option<String>), AppError> {
    let host = ec2_host(region);
    let vpc_xml = client
        .query_xml("ec2", region, &host, "2016-11-15", "DescribeVpcs", &[])
        .await?;
    let vdoc = roxmltree::Document::parse(&vpc_xml)
        .map_err(|e| AppError::internal(format!("parse VPCs: {e}")))?;

    let mut default_vpc = None;
    let mut first_vpc = None;
    for item in vdoc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "vpcSet").unwrap_or(false))
    {
        let vid = xml_child_text(item, "vpcId").unwrap_or_default();
        let is_def = xml_child_text(item, "isDefault").as_deref() == Some("true");
        if first_vpc.is_none() && !vid.is_empty() {
            first_vpc = Some(vid.clone());
        }
        if is_def && !vid.is_empty() {
            default_vpc = Some(vid);
        }
    }

    let vpc_id = match default_vpc.or(first_vpc) {
        Some(v) => v,
        None => {
            // Auto create default VPC if none exists
            let c_xml = client
                .query_xml("ec2", region, &host, "2016-11-15", "CreateDefaultVpc", &[])
                .await?;
            let cdoc = roxmltree::Document::parse(&c_xml)
                .map_err(|e| AppError::internal(format!("parse default VPC: {e}")))?;
            xml_descendant_text(cdoc.root_element(), "vpcId")
                .ok_or_else(|| AppError::bad_request("该区域没有可用 VPC，请先在 VPC 页面创建"))?
        }
    };

    // Query subnets AND Availability Zones that actually support `instance_type` in parallel
    let sub_params = [
        ("Filter.1.Name".into(), "vpc-id".into()),
        ("Filter.1.Value.1".into(), vpc_id.clone()),
    ];
    let az_offer_params = [
        ("LocationType".into(), "availability-zone".into()),
        ("Filter.1.Name".into(), "instance-type".into()),
        ("Filter.1.Value.1".into(), instance_type.to_string()),
    ];
    let (sub_res, offer_res) = tokio::join!(
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeSubnets", &sub_params),
        client.query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstanceTypeOfferings",
            &az_offer_params,
        ),
    );
    let sub_xml = sub_res?;
    let sdoc = roxmltree::Document::parse(&sub_xml)
        .map_err(|e| AppError::internal(format!("parse subnets: {e}")))?;

    let mut supported_azs: std::collections::HashSet<String> = std::collections::HashSet::new();
    if let Ok(offer_xml) = offer_res {
        if let Ok(odoc) = roxmltree::Document::parse(&offer_xml) {
            for item in odoc.descendants().filter(|n| {
                n.is_element()
                    && n.tag_name().name() == "item"
                    && n.parent()
                        .map(|p| p.tag_name().name() == "instanceTypeOfferingSet")
                        .unwrap_or(false)
            }) {
                if let Some(az) = xml_child_text(item, "location") {
                    if !az.trim().is_empty() {
                        supported_azs.insert(az.trim().to_string());
                    }
                }
            }
        }
    }

    let mut matched_subnet: Option<String> = None;
    let mut matched_ipv6_subnet: Option<String> = None;
    let mut fallback_subnet: Option<String> = None;
    let mut fallback_ipv6_subnet: Option<String> = None;
    let mut used_v6_cidrs: Vec<String> = Vec::new();
    for item in sdoc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "subnetSet").unwrap_or(false))
    {
        let sid = xml_child_text(item, "subnetId").unwrap_or_default();
        if sid.is_empty() {
            continue;
        }
        let az = xml_child_text(item, "availabilityZone").unwrap_or_default();
        let az_supported = supported_azs.is_empty() || supported_azs.contains(&az);

        if fallback_subnet.is_none() {
            fallback_subnet = Some(sid.clone());
        }
        if az_supported && matched_subnet.is_none() {
            matched_subnet = Some(sid.clone());
        }

        let mut has_v6 = false;
        for cnode in item
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "ipv6CidrBlock")
        {
            if let Some(t) = cnode.text() {
                used_v6_cidrs.push(t.to_string());
                has_v6 = true;
            }
        }
        if need_ipv6 && has_v6 {
            if fallback_ipv6_subnet.is_none() {
                fallback_ipv6_subnet = Some(sid.clone());
            }
            if az_supported && matched_ipv6_subnet.is_none() {
                matched_ipv6_subnet = Some(sid.clone());
            }
        }
    }

    let first_subnet = matched_subnet.or(fallback_subnet);
    let mut ipv6_subnet = if !supported_azs.is_empty() {
        matched_ipv6_subnet
    } else {
        matched_ipv6_subnet.or(fallback_ipv6_subnet)
    };

    if need_ipv6 {
        // 1. Ensure VPC has an Amazon-provided IPv6 /56 CIDR
        let mut vpc_ipv6_cidr: Option<String> = None;
        for attempt in 0..6 {
            let vxml = client
                .query_xml(
                    "ec2",
                    region,
                    &host,
                    "2016-11-15",
                    "DescribeVpcs",
                    &[("VpcId.1".into(), vpc_id.clone())],
                )
                .await?;
            if let Ok(vd) = roxmltree::Document::parse(&vxml) {
                vpc_ipv6_cidr = xml_descendant_text(vd.root_element(), "ipv6CidrBlock");
            }
            if vpc_ipv6_cidr.is_some() {
                break;
            }
            if attempt == 0 {
                client
                    .query_xml(
                        "ec2",
                        region,
                        &host,
                        "2016-11-15",
                        "AssociateVpcCidrBlock",
                        &[
                            ("VpcId".into(), vpc_id.clone()),
                            ("AmazonProvidedIpv6CidrBlock".into(), "true".into()),
                        ],
                    )
                    .await?;
            }
            tokio::time::sleep(std::time::Duration::from_secs(1)).await;
        }

        // 2. If no supported-AZ subnet has IPv6 CIDR yet, associate a free /64 block to first_subnet
        if ipv6_subnet.is_none() {
            if let (Some(sid), Some(v56)) = (first_subnet.clone(), vpc_ipv6_cidr.clone()) {
                let subnet_v6 = pick_free_ipv6_slash64(&v56, &used_v6_cidrs);
                client
                    .query_xml(
                        "ec2",
                        region,
                        &host,
                        "2016-11-15",
                        "AssociateSubnetCidrBlock",
                        &[
                            ("SubnetId".into(), sid.clone()),
                            ("Ipv6CidrBlock".into(), subnet_v6),
                        ],
                    )
                    .await?;
                tokio::time::sleep(std::time::Duration::from_secs(1)).await;
                ipv6_subnet = Some(sid);
            } else {
                return Err(AppError::bad_request(
                    "自动配置 IPv6 失败：未获取到 VPC IPv6 CIDR 或可用子网",
                ));
            }
        }

        // 3. Ensure Internet Gateway & ::/0 default IPv6 route on VPC route table
        if let Ok(igw_xml) = client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "DescribeInternetGateways",
                &[
                    ("Filter.1.Name".into(), "attachment.vpc-id".into()),
                    ("Filter.1.Value.1".into(), vpc_id.clone()),
                ],
            )
            .await
        {
            let igw_id = roxmltree::Document::parse(&igw_xml)
                .ok()
                .and_then(|d| xml_descendant_text(d.root_element(), "internetGatewayId"));
            if let Some(igw) = igw_id {
                if let Ok(rt_xml) = client
                    .query_xml(
                        "ec2",
                        region,
                        &host,
                        "2016-11-15",
                        "DescribeRouteTables",
                        &[
                            ("Filter.1.Name".into(), "vpc-id".into()),
                            ("Filter.1.Value.1".into(), vpc_id.clone()),
                        ],
                    )
                    .await
                {
                    if let Ok(rtd) = roxmltree::Document::parse(&rt_xml) {
                        if let Some(rt_id) = xml_descendant_text(rtd.root_element(), "routeTableId") {
                            let _ = client
                                .query_xml(
                                    "ec2",
                                    region,
                                    &host,
                                    "2016-11-15",
                                    "CreateRoute",
                                    &[
                                        ("RouteTableId".into(), rt_id),
                                        ("DestinationIpv6CidrBlock".into(), "::/0".into()),
                                        ("GatewayId".into(), igw),
                                    ],
                                )
                                .await;
                        }
                    }
                }
            }
        }
    }

    Ok((vpc_id, if need_ipv6 { ipv6_subnet } else { first_subnet }))
}

fn build_userdata(
    os_family: &str,
    mode: &str,
    auth_type: &str,
    password: &str,
    proxy_user: &str,
    proxy_port: u16,
    extra_userdata: &str,
) -> Option<String> {
    if os_family == "windows" {
        let mut ps = String::new();
        if auth_type == "password" && !password.is_empty() {
            let escaped = password.replace('"', "`\"");
            ps.push_str(&format!(
                "net user Administrator \"{escaped}\"\nWMIC USERACCOUNT WHERE Name='Administrator' SET PasswordExpires=FALSE\n"
            ));
        }
        if !extra_userdata.trim().is_empty() {
            ps.push_str(extra_userdata.trim());
            ps.push('\n');
        }
        if ps.trim().is_empty() {
            return None;
        }
        return Some(format!("<powershell>\n{ps}</powershell>\n"));
    }

    // Linux bash script
    let mut script = String::from("#!/bin/bash\nset -e\n");
    let mut has_content = false;

    if auth_type == "password" && !password.is_empty() {
        has_content = true;
        let escaped_pw = password.replace('\'', "'\"'\"'");
        script.push_str(&format!(
            r#"
echo 'root:{escaped_pw}' | chpasswd
sed -i 's/^#\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config
sed -i 's/^#\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config
if [ -d /etc/ssh/sshd_config.d ]; then
  echo -e "PermitRootLogin yes\nPasswordAuthentication yes" > /etc/ssh/sshd_config.d/99-awspanel.conf
fi
systemctl restart sshd 2>/dev/null || systemctl restart ssh 2>/dev/null || service sshd restart 2>/dev/null || service ssh restart 2>/dev/null || true
"#
        ));
    }

    if mode == "http" || mode == "socks5" {
        has_content = true;
        let p_user = if proxy_user.trim().is_empty() { "proxyuser" } else { proxy_user.trim() };
        let p_pass = if password.is_empty() { "ChangeMe123!" } else { password };
        let proto = if mode == "socks5" { "socks5" } else { "http" };
        let port = if proxy_port == 0 { 10808 } else { proxy_port };
        let u_esc = p_user.replace('\'', "'\"'\"'");
        let pw_esc = p_pass.replace('\'', "'\"'\"'");

        script.push_str(&format!(
            r#"
# One-click {proto} proxy setup via GOST (with retry & log)
exec > >(tee -a /var/log/awspanel-proxy.log) 2>&1
ARCH=$(uname -m)
if [ "$ARCH" = "aarch64" ] || [ "$ARCH" = "arm64" ]; then
  GOST_ARCH="arm64"
else
  GOST_ARCH="amd64"
fi
GOST_VER="3.0.0-rc10"
curl -fsSL --retry 5 --retry-delay 2 "https://github.com/go-gost/gost/releases/download/v${{GOST_VER}}/gost_${{GOST_VER}}_linux_${{GOST_ARCH}}.tar.gz" -o /tmp/gost.tar.gz
tar -xzf /tmp/gost.tar.gz -C /usr/local/bin gost
chmod +x /usr/local/bin/gost
cat << 'EOF' > /etc/systemd/system/awspanel-proxy.service
[Unit]
Description=AWS Panel {proto} Proxy
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/usr/local/bin/gost -L '{proto}://{u_esc}:{pw_esc}@:{port}'
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now awspanel-proxy.service
"#
        ));
    }

    if !extra_userdata.trim().is_empty() {
        has_content = true;
        script.push('\n');
        script.push_str(extra_userdata.trim());
        script.push('\n');
    }

    if has_content {
        Some(script)
    } else {
        None
    }
}

#[derive(Deserialize)]
pub struct LaunchInstanceReq {
    pub mode: String, // "general" | "http" | "socks5"
    pub region: String,
    pub instance_type: String,
    pub os_id: String,
    pub auth_type: String, // "password" | "key_pair"
    #[serde(default)]
    pub password: String,
    pub key_name: Option<String>,
    #[serde(default)]
    pub proxy_username: String,
    #[serde(default)]
    pub proxy_port: u16,
    #[serde(default = "default_disk")]
    pub disk_gb: u32,
    #[serde(default = "default_count")]
    pub count: u32,
    #[serde(default)]
    pub userdata: String,
    #[serde(default)]
    pub instance_name: String,
    #[serde(default)]
    pub spot: bool,
    #[serde(default)]
    pub ipv6: bool,
    #[serde(default)]
    pub wavelength: bool,
    #[serde(default)]
    pub data_disk_type: Option<String>,
    #[serde(default)]
    pub data_disk_gb: Option<u32>,
    #[serde(default = "default_true")]
    pub data_disk_delete_on_termination: bool,
}

fn default_disk() -> u32 {
    8
}
fn default_count() -> u32 {
    1
}

pub async fn launch_instance(
    State(state): State<AppState>,
    Json(req): Json<LaunchInstanceReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);
    let arch = infer_arch_for_instance_type(&req.instance_type);

    let os_info = crate::catalog::all_os()
        .into_iter()
        .find(|o| o.id == req.os_id)
        .ok_or_else(|| AppError::bad_request("不支持的操作系统选项"))?;

    if req.auth_type == "password" && req.password.trim().is_empty() {
        return Err(AppError::bad_request("密码模式下必须填写登录密码"));
    }
    if req.auth_type == "key_pair" && req.key_name.as_deref().unwrap_or("").trim().is_empty() {
        return Err(AppError::bad_request("密钥对模式下必须选择密钥对"));
    }

    let (ami_id, root_dev, ami_name) = resolve_latest_ami(&client, region, &req.os_id, arch).await?;
    let (vpc_id, subnet_id) =
        find_default_vpc_and_subnet(&client, region, req.ipv6, &req.instance_type).await?;
    let sg_id = ensure_open_security_group(&client, region, &vpc_id).await?;

    let disk_size = req.disk_gb.max(os_info.min_disk_gb);
    let count = req.count.clamp(1, 20);

    let mut params: Vec<(String, String)> = vec![
        ("ImageId".into(), ami_id.clone()),
        ("InstanceType".into(), req.instance_type.clone()),
        ("MinCount".into(), count.to_string()),
        ("MaxCount".into(), count.to_string()),
        ("BlockDeviceMapping.1.DeviceName".into(), root_dev),
        ("BlockDeviceMapping.1.Ebs.VolumeSize".into(), disk_size.to_string()),
        ("BlockDeviceMapping.1.Ebs.VolumeType".into(), "gp3".into()),
        ("BlockDeviceMapping.1.Ebs.DeleteOnTermination".into(), "true".into()),
    ];

    let mut data_disk_summary = String::new();
    if let Some(raw_type) = req.data_disk_type.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        let dtype = raw_type.to_lowercase();
        let min_gb = match dtype.as_str() {
            "st1" | "sc1" => 125u32,
            "gp3" | "gp2" | "io2" => 8u32,
            _ => {
                return Err(AppError::bad_request(format!(
                    "不支持的数据盘类型: {raw_type}（支持 st1 / sc1 / gp3）"
                )))
            }
        };
        let dsize = req.data_disk_gb.unwrap_or(min_gb).clamp(min_gb, 16384);
        params.push(("BlockDeviceMapping.2.DeviceName".into(), "/dev/sdf".into()));
        params.push(("BlockDeviceMapping.2.Ebs.VolumeSize".into(), dsize.to_string()));
        params.push(("BlockDeviceMapping.2.Ebs.VolumeType".into(), dtype.clone()));
        params.push((
            "BlockDeviceMapping.2.Ebs.DeleteOnTermination".into(),
            if req.data_disk_delete_on_termination { "true" } else { "false" }.into(),
        ));
        data_disk_summary = format!(" 数据盘={dsize}GB({dtype})");
    }

    if req.ipv6 {
        let sid = subnet_id.ok_or_else(|| AppError::bad_request("未找到可用 IPv6 子网"))?;
        params.push(("NetworkInterface.1.DeviceIndex".into(), "0".into()));
        params.push(("NetworkInterface.1.SubnetId".into(), sid));
        params.push(("NetworkInterface.1.AssociatePublicIpAddress".into(), "true".into()));
        params.push(("NetworkInterface.1.Ipv6AddressCount".into(), "1".into()));
        params.push(("NetworkInterface.1.SecurityGroupId.1".into(), sg_id));
    } else {
        params.push(("SecurityGroupId.1".into(), sg_id));
        if let Some(sid) = subnet_id {
            params.push(("SubnetId".into(), sid));
        }
    }

    if let Some(kn) = &req.key_name {
        if !kn.trim().is_empty() {
            params.push(("KeyName".into(), kn.trim().to_string()));
        }
    }

    if req.spot {
        params.push(("InstanceMarketOptions.MarketType".into(), "spot".into()));
    }

    if !req.instance_name.trim().is_empty() {
        params.push(("TagSpecification.1.ResourceType".into(), "instance".into()));
        params.push(("TagSpecification.1.Tag.1.Key".into(), "Name".into()));
        params.push(("TagSpecification.1.Tag.1.Value".into(), req.instance_name.trim().into()));
    }

    if let Some(ud) = build_userdata(
        os_info.family,
        &req.mode,
        &req.auth_type,
        &req.password,
        &req.proxy_username,
        req.proxy_port,
        &req.userdata,
    ) {
        params.push(("UserData".into(), B64.encode(ud.as_bytes())));
    }

    let xml = client
        .query_xml("ec2", region, &host, "2016-11-15", "RunInstances", &params)
        .await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse RunInstances: {e}")))?;

    let mut launched_ids = Vec::new();
    for item in doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "instancesSet").unwrap_or(false))
    {
        if let Some(iid) = xml_child_text(item, "instanceId") {
            launched_ids.push(iid);
        }
    }

    if req.auth_type == "password" && !req.password.trim().is_empty() {
        let login_user = if os_info.family == "windows" {
            "Administrator"
        } else {
            "root"
        };
        let trimmed_pw = req.password.trim();
        for iid in &launched_ids {
            let _ = state
                .store
                .save_instance_password("ec2", &acc_id, region, iid, login_user, trimmed_pw);
        }
    }

    // Optional wavelength zone discovery & extra instance launch if Wavelength subnet exists
    let mut wavelength_note: Option<String> = None;
    if req.wavelength {
        let wz_xml = client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "DescribeAvailabilityZones",
                &[
                    ("AllAvailabilityZones".into(), "true".into()),
                    ("Filter.1.Name".into(), "zone-type".into()),
                    ("Filter.1.Value.1".into(), "wavelength-zone".into()),
                ],
            )
            .await;
        let wz_names: Vec<String> = match wz_xml {
            Ok(x) => roxmltree::Document::parse(&x)
                .map(|d| {
                    d.descendants()
                        .filter(|n| n.is_element() && n.tag_name().name() == "zoneName")
                        .filter_map(|n| n.text().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default(),
            Err(_) => Vec::new(),
        };
        if wz_names.is_empty() {
            wavelength_note = Some(format!(
                "已启动主实例。区域 {region} 暂未提供 Wavelength Zone（仅美/日/韩/欧/加等部分区域支持）。"
            ));
        } else {
            wavelength_note = Some(format!(
                "已启动主实例。区域 {region} 检测到 Wavelength Zone: {}（需先在 AWS 控制台 Opt-In 并挂载 Carrier Gateway 子网后方可部署 Wavelength 实例）。",
                wz_names.join(", ")
            ));
        }
    }

    state.store.record_audit(
        "ec2:launch",
        region,
        launched_ids.join(", "),
        format!(
            "机型={} 系统={} 模式={} 盘={}GB{} Spot={} IPv6={}",
            req.instance_type, req.os_id, req.mode, disk_size, data_disk_summary, req.spot, req.ipv6
        ),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "region": region,
        "ami_id": ami_id,
        "ami_name": ami_name,
        "instance_ids": launched_ids,
        "default_user": os_info.default_user,
        "os_family": os_info.family,
        "ipv6_enabled": req.ipv6,
        "wavelength_note": wavelength_note,
    })))
}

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

pub async fn get_instance_credential(
    State(state): State<AppState>,
    Json(req): Json<InstanceCredentialReq>,
) -> Result<Json<Value>, AppError> {
    let (acc_id, _) = state.aws_client()?;
    let region = req.region.trim();
    let saved = state
        .store
        .get_instance_password("ec2", &acc_id, region, req.instance_id.trim());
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
    Ok(Json(json!({
        "ok": true,
        "saved_password": saved.as_ref().map(|s| s.password.clone()),
        "saved_username": saved.as_ref().map(|s| s.username.clone()),
        "saved_password_at": saved.as_ref().map(|s| s.saved_at.clone()),
        "managed_key": managed_key,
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
            "Content-Type: multipart/mixed; boundary=\"//\"\nMIME-Version: 1.0\n\n--//\nContent-Type: text/cloud-config; charset=\"us-ascii\"\nMIME-Version: 1.0\nContent-Transfer-Encoding: 7bit\nContent-Disposition: attachment; filename=\"cloud-config.txt\"\n\n#cloud-config\ncloud_final_modules:\n- [scripts-user, always]\n\n--//\nContent-Type: text/x-shellscript; charset=\"us-ascii\"\nMIME-Version: 1.0\nContent-Transfer-Encoding: 7bit\nContent-Disposition: attachment; filename=\"userdata.txt\"\n\n#!/bin/bash\necho 'root:{escaped_pw}' | chpasswd\nsed -i 's/^#\\?PermitRootLogin.*/PermitRootLogin yes/' /etc/ssh/sshd_config\nsed -i 's/^#\\?PasswordAuthentication.*/PasswordAuthentication yes/' /etc/ssh/sshd_config\nif [ -d /etc/ssh/sshd_config.d ]; then\n  printf \"PermitRootLogin yes\\nPasswordAuthentication yes\\n\" > /etc/ssh/sshd_config.d/99-awspanel.conf\nfi\nsystemctl restart sshd 2>/dev/null || systemctl restart ssh 2>/dev/null || service sshd restart 2>/dev/null || service ssh restart 2>/dev/null || true\n--//--\n"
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

fn parse_eips_xml(axml: &str, inst_names: &HashMap<String, String>) -> Vec<Value> {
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

#[derive(Deserialize)]
pub struct SpotPricesReq {
    pub region: String,
    /// "linux" (default) | "windows"
    #[serde(default)]
    pub product: String,
    #[serde(default)]
    pub force: bool,
}

type SpotCache = std::sync::Mutex<HashMap<String, (std::time::Instant, Value)>>;

fn spot_cache() -> &'static SpotCache {
    static CACHE: std::sync::OnceLock<SpotCache> = std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(HashMap::new()))
}

const SPOT_CACHE_TTL_SECS: u64 = 600;
const HOURS_PER_MONTH: f64 = 730.0;

/// Live Spot prices for every instance type in a region (latest price per AZ),
/// via EC2 DescribeSpotPriceHistory. Cached for 10 minutes per region + product.
pub async fn spot_prices(
    State(state): State<AppState>,
    Json(req): Json<SpotPricesReq>,
) -> Result<Json<Value>, AppError> {
    let region = req.region.trim().to_string();
    if region.is_empty() {
        return Err(AppError::bad_request("区域不能为空"));
    }
    let product_desc = if req.product.trim().eq_ignore_ascii_case("windows") {
        "Windows"
    } else {
        "Linux/UNIX"
    };
    let (account_id, client) = state.aws_client()?;
    let cache_key = format!("{account_id}|{region}|{product_desc}");

    if !req.force {
        if let Some((at, val)) = spot_cache().lock().unwrap().get(&cache_key) {
            if at.elapsed().as_secs() < SPOT_CACHE_TTL_SECS {
                return Ok(Json(val.clone()));
            }
        }
    }

    let host = ec2_host(&region);
    let start_time = Utc::now().format("%Y-%m-%dT%H:%M:%SZ").to_string();
    // instance_type -> az -> hourly price
    let mut per_type: HashMap<String, HashMap<String, f64>> = HashMap::new();
    let mut next_token: Option<String> = None;

    for _ in 0..20 {
        let mut params: Vec<(String, String)> = vec![
            ("StartTime".into(), start_time.clone()),
            ("ProductDescription.1".into(), product_desc.into()),
            ("MaxResults".into(), "1000".into()),
        ];
        if let Some(tok) = &next_token {
            params.push(("NextToken".into(), tok.clone()));
        }
        let xml = client
            .query_xml(
                "ec2",
                &region,
                &host,
                "2016-11-15",
                "DescribeSpotPriceHistory",
                &params,
            )
            .await?;
        let doc = roxmltree::Document::parse(&xml)
            .map_err(|e| AppError::internal(format!("parse DescribeSpotPriceHistory: {e}")))?;

        for item in doc.descendants().filter(|n| {
            n.is_element()
                && n.tag_name().name() == "item"
                && n.parent()
                    .map(|p| p.tag_name().name() == "spotPriceHistorySet")
                    .unwrap_or(false)
        }) {
            let itype = xml_child_text(item, "instanceType").unwrap_or_default();
            let az = xml_child_text(item, "availabilityZone").unwrap_or_default();
            let price = xml_child_text(item, "spotPrice")
                .and_then(|p| p.parse::<f64>().ok());
            if let (false, Some(p)) = (itype.is_empty(), price) {
                // Results are newest-first; keep the first (latest) price per AZ.
                per_type.entry(itype).or_default().entry(az).or_insert(p);
            }
        }

        next_token = doc
            .descendants()
            .find(|n| n.is_element() && n.tag_name().name() == "nextToken")
            .and_then(|n| n.text())
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        if next_token.is_none() {
            break;
        }
    }

    let mut prices = serde_json::Map::new();
    for (itype, azs) in per_type {
        let (mut min_p, mut max_p) = (f64::MAX, 0.0f64);
        let mut cheapest_az = String::new();
        for (az, p) in &azs {
            if *p < min_p {
                min_p = *p;
                cheapest_az = az.clone();
            }
            if *p > max_p {
                max_p = *p;
            }
        }
        prices.insert(
            itype,
            json!({
                "min_hourly": min_p,
                "max_hourly": max_p,
                "min_monthly": (min_p * HOURS_PER_MONTH * 100.0).round() / 100.0,
                "max_monthly": (max_p * HOURS_PER_MONTH * 100.0).round() / 100.0,
                "cheapest_az": cheapest_az,
                "az_hourly": azs,
            }),
        );
    }

    let result = json!({
        "region": region,
        "product": product_desc,
        "fetched_at": Utc::now().to_rfc3339(),
        "hours_per_month": HOURS_PER_MONTH,
        "count": prices.len(),
        "prices": prices,
    });
    spot_cache()
        .lock()
        .unwrap()
        .insert(cache_key, (std::time::Instant::now(), result.clone()));
    Ok(Json(result))
}

fn default_linux() -> String {
    "linux".into()
}

#[derive(Deserialize)]
pub struct OnDemandPricesReq {
    pub region: String,
    #[serde(default = "default_linux")]
    pub product: String, // "linux" | "windows"
    #[serde(default)]
    pub force: bool,
}

/// IAM-free live AWS EC2 On-Demand + EBS storage pricing from AWS's official public
/// `calculator.aws` pricing CDN (12h memory cache; zero IAM permissions required).
pub async fn ondemand_prices(
    State(state): State<AppState>,
    Json(req): Json<OnDemandPricesReq>,
) -> Result<Json<Value>, AppError> {
    let region = req.region.trim();
    if region.is_empty() {
        return Err(AppError::bad_request("缺少 region 参数"));
    }
    let proxy = state.store.get_proxy();
    let (ec2_res, ebs_prices) = tokio::join!(
        crate::pricing::fetch_ec2_ondemand_pricing(&proxy, region, &req.product, req.force),
        crate::pricing::fetch_ebs_pricing(&proxy, region, req.force)
    );
    let data = ec2_res?;
    Ok(Json(json!({
        "region": data.region,
        "os": data.os,
        "source": "aws_public_calculator",
        "fetched_at": data.fetched_at,
        "hours_per_month": crate::pricing::HOURS_PER_MONTH,
        "count": data.prices.len(),
        "prices": data.prices,
        "ebs": ebs_prices,
    })))
}

pub async fn list_region_statuses(State(state): State<AppState>) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let mut raw_statuses: HashMap<String, String> = HashMap::new();
    let mut source = "account";

    // 1. Primary: AWS Account Management API ListRegions (returns ENABLED_BY_DEFAULT, ENABLED, ENABLING, DISABLING, DISABLED)
    let mut next_token: Option<String> = None;
    let mut account_ok = true;
    let mut account_error: Option<String> = None;
    for _ in 0..5 {
        let mut payload = json!({ "MaxResults": 50 });
        if let Some(tok) = &next_token {
            payload["NextToken"] = json!(tok);
        }
        match client
            .rest_json(
                "account",
                "us-east-1",
                "account.us-east-1.amazonaws.com",
                reqwest::Method::POST,
                "/listRegions",
                payload,
            )
            .await
        {
            Ok(v) => {
                if let Some(arr) = v.get("Regions").and_then(|x| x.as_array()) {
                    for item in arr {
                        let name = item
                            .get("RegionName")
                            .and_then(|x| x.as_str())
                            .unwrap_or("")
                            .to_string();
                        let st = item
                            .get("RegionOptStatus")
                            .and_then(|x| x.as_str())
                            .unwrap_or("DISABLED")
                            .to_string();
                        if !name.is_empty() {
                            raw_statuses.insert(name, st);
                        }
                    }
                }
                next_token = v
                    .get("NextToken")
                    .and_then(|x| x.as_str())
                    .filter(|s| !s.is_empty())
                    .map(|s| s.to_string());
                if next_token.is_none() {
                    break;
                }
            }
            Err(e) => {
                account_ok = false;
                account_error = Some(format!("[{}] {}", e.code, e.message));
                raw_statuses.clear();
                break;
            }
        }
    }

    // 2. Fallback: EC2 DescribeRegions(AllRegions=true) if IAM lacks account:ListRegions
    if !account_ok || raw_statuses.is_empty() {
        source = "ec2_fallback";
        if let Ok(xml) = client
            .query_xml(
                "ec2",
                "us-east-1",
                "ec2.us-east-1.amazonaws.com",
                "2016-11-15",
                "DescribeRegions",
                &[("AllRegions".into(), "true".into())],
            )
            .await
        {
            if let Ok(doc) = roxmltree::Document::parse(&xml) {
                for item in doc.descendants().filter(|n| {
                    n.is_element()
                        && n.tag_name().name() == "item"
                        && n.parent()
                            .map(|p| p.tag_name().name() == "regionInfo")
                            .unwrap_or(false)
                }) {
                    let name = xml_child_text(item, "regionName").unwrap_or_default();
                    let opt = xml_child_text(item, "optInStatus").unwrap_or_default();
                    if !name.is_empty() {
                        let mapped = match opt.as_str() {
                            "opt-in-not-required" => "ENABLED_BY_DEFAULT",
                            "opted-in" => "ENABLED",
                            _ => "DISABLED",
                        };
                        raw_statuses.insert(name, mapped.to_string());
                    }
                }
            }
        }
    }

    // 3. IAM-free fallback: static AWS commercial regions catalog if neither account:ListRegions nor ec2:DescribeRegions is allowed
    if raw_statuses.is_empty() {
        source = "catalog_fallback";
        const DEFAULT_ENABLED: &[&str] = &[
            "us-east-1",
            "us-east-2",
            "us-west-1",
            "us-west-2",
            "ap-southeast-1",
            "ap-southeast-2",
            "ap-northeast-1",
            "ap-northeast-2",
            "ap-northeast-3",
            "ap-south-1",
            "eu-west-1",
            "eu-west-2",
            "eu-west-3",
            "eu-central-1",
            "eu-north-1",
            "ca-central-1",
            "sa-east-1",
        ];
        for r in crate::catalog::all_regions() {
            if r.code.starts_with("us-gov-") {
                continue;
            }
            let st = if DEFAULT_ENABLED.contains(&r.code) {
                "ENABLED_BY_DEFAULT"
            } else {
                "DISABLED"
            };
            raw_statuses.insert(r.code.to_string(), st.to_string());
        }
    }

    let catalog = crate::catalog::all_regions();
    let mut seen = std::collections::HashSet::new();
    let mut regions_out: Vec<Value> = Vec::new();

    let push_region = |out: &mut Vec<Value>,
                       code: &str,
                       flag: &str,
                       name_zh: &str,
                       name_en: &str,
                       opt_status: &str| {
        let enabled = matches!(opt_status, "ENABLED_BY_DEFAULT" | "ENABLED");
        let can_enable = opt_status == "DISABLED";
        let can_disable = opt_status == "ENABLED";
        out.push(json!({
            "code": code,
            "flag": flag,
            "name_zh": name_zh,
            "name_en": name_en,
            "opt_status": opt_status,
            "enabled": enabled,
            "can_enable": can_enable,
            "can_disable": can_disable,
        }));
    };

    // Preserve catalog order for known commercial regions
    for r in &catalog {
        if let Some(st) = raw_statuses.get(r.code) {
            seen.insert(r.code.to_string());
            push_region(&mut regions_out, r.code, r.flag, r.name_zh, r.name_en, st);
        }
    }

    // Append any extra regions returned by AWS that are not yet in our static catalog
    let mut extras: Vec<(String, String)> = raw_statuses
        .into_iter()
        .filter(|(k, _)| !seen.contains(k))
        .collect();
    extras.sort_by(|a, b| a.0.cmp(&b.0));
    for (code, st) in extras {
        push_region(&mut regions_out, &code, "🌐", &code, &code, &st);
    }

    let mut enabled_by_default = 0usize;
    let mut opted_in = 0usize;
    let mut disabled = 0usize;
    let mut transitioning = 0usize;
    for r in &regions_out {
        match r.get("opt_status").and_then(|x| x.as_str()).unwrap_or("") {
            "ENABLED_BY_DEFAULT" => enabled_by_default += 1,
            "ENABLED" => opted_in += 1,
            "DISABLED" => disabled += 1,
            _ => transitioning += 1,
        }
    }

    Ok(Json(json!({
        "source": source,
        "account_error": account_error,
        "summary": {
            "total": regions_out.len(),
            "enabled": enabled_by_default + opted_in,
            "enabled_by_default": enabled_by_default,
            "opted_in": opted_in,
            "disabled": disabled,
            "transitioning": transitioning,
        },
        "regions": regions_out,
    })))
}

pub async fn enable_region(
    State(state): State<AppState>,
    Json(req): Json<RegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim().to_string();
    if region.is_empty() {
        return Err(AppError::bad_request("区域代码不能为空"));
    }

    let res = client
        .rest_json(
            "account",
            "us-east-1",
            "account.us-east-1.amazonaws.com",
            reqwest::Method::POST,
            "/enableRegion",
            json!({ "RegionName": region }),
        )
        .await;

    match res {
        Ok(_) => {
            state.store.record_audit(
                "ec2:region_enable",
                &region,
                &region,
                "提交开启 AWS 地区请求 (EnableRegion)",
                true,
            );
            Ok(Json(json!({
                "ok": true,
                "region": region,
                "opt_status": "ENABLING",
            })))
        }
        Err(e) => {
            state.store.record_audit(
                "ec2:region_enable",
                &region,
                &region,
                format!("开启地区失败: {}", e.message),
                false,
            );
            Err(e)
        }
    }
}

pub async fn disable_region(
    State(state): State<AppState>,
    Json(req): Json<RegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim().to_string();
    if region.is_empty() {
        return Err(AppError::bad_request("区域代码不能为空"));
    }

    let res = client
        .rest_json(
            "account",
            "us-east-1",
            "account.us-east-1.amazonaws.com",
            reqwest::Method::POST,
            "/disableRegion",
            json!({ "RegionName": region }),
        )
        .await;

    match res {
        Ok(_) => {
            state.store.record_audit(
                "ec2:region_disable",
                &region,
                &region,
                "提交关闭 AWS 地区请求 (DisableRegion)",
                true,
            );
            Ok(Json(json!({
                "ok": true,
                "region": region,
                "opt_status": "DISABLING",
            })))
        }
        Err(e) => {
            state.store.record_audit(
                "ec2:region_disable",
                &region,
                &region,
                format!("关闭地区失败: {}", e.message),
                false,
            );
            Err(e)
        }
    }
}


