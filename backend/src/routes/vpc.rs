use crate::aws_sigv4::{xml_child_text, xml_descendant_text};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};

fn ec2_host(region: &str) -> String {
    format!("ec2.{region}.amazonaws.com")
}

#[derive(Deserialize)]
pub struct VpcRegionReq {
    pub region: String,
}

pub async fn list_vpcs(
    State(state): State<AppState>,
    Json(req): Json<VpcRegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);

    let (vpc_res, sub_res, igw_res, sg_res) = tokio::join!(
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeVpcs", &[]),
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeSubnets", &[]),
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeInternetGateways", &[]),
        client.query_xml("ec2", region, &host, "2016-11-15", "DescribeSecurityGroups", &[])
    );

    let vpc_xml = vpc_res?;
    let vpc_doc = roxmltree::Document::parse(&vpc_xml)
        .map_err(|e| AppError::internal(format!("parse VPCs: {e}")))?;

    let mut subnets = Vec::new();
    if let Ok(sxml) = sub_res {
        if let Ok(sdoc) = roxmltree::Document::parse(&sxml) {
            for item in sdoc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "subnetSet").unwrap_or(false))
            {
                let ipv6_cidrs: Vec<String> = item
                    .descendants()
                    .filter(|n| n.is_element() && n.tag_name().name() == "ipv6CidrBlock")
                    .filter_map(|n| n.text().map(|s| s.to_string()))
                    .collect();
                subnets.push(json!({
                    "subnet_id": xml_child_text(item, "subnetId").unwrap_or_default(),
                    "vpc_id": xml_child_text(item, "vpcId").unwrap_or_default(),
                    "cidr_block": xml_child_text(item, "cidrBlock").unwrap_or_default(),
                    "availability_zone": xml_child_text(item, "availabilityZone").unwrap_or_default(),
                    "available_ips": xml_child_text(item, "availableIpAddressCount").unwrap_or_default(),
                    "map_public_ip": xml_child_text(item, "mapPublicIpOnLaunch").as_deref() == Some("true"),
                    "ipv6_cidrs": ipv6_cidrs,
                }));
            }
        }
    }

    let mut igws = Vec::new();
    if let Ok(ixml) = igw_res {
        if let Ok(idoc) = roxmltree::Document::parse(&ixml) {
            for item in idoc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "internetGatewaySet").unwrap_or(false))
            {
                let igw_id = xml_child_text(item, "internetGatewayId").unwrap_or_default();
                let attached_vpc = xml_descendant_text(item, "vpcId").unwrap_or_default();
                igws.push(json!({
                    "internet_gateway_id": igw_id,
                    "vpc_id": attached_vpc,
                }));
            }
        }
    }

    let mut sgs = Vec::new();
    if let Ok(gxml) = sg_res {
        if let Ok(gdoc) = roxmltree::Document::parse(&gxml) {
            for item in gdoc
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "securityGroupInfo").unwrap_or(false))
            {
                sgs.push(json!({
                    "group_id": xml_child_text(item, "groupId").unwrap_or_default(),
                    "group_name": xml_child_text(item, "groupName").unwrap_or_default(),
                    "description": xml_child_text(item, "groupDescription").unwrap_or_default(),
                    "vpc_id": xml_child_text(item, "vpcId").unwrap_or_default(),
                }));
            }
        }
    }

    let mut vpcs = Vec::new();
    for item in vpc_doc
        .descendants()
        .filter(|n| n.is_element() && n.tag_name().name() == "item" && n.parent().map(|p| p.tag_name().name() == "vpcSet").unwrap_or(false))
    {
        let vid = xml_child_text(item, "vpcId").unwrap_or_default();
        if vid.is_empty() {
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
        let ipv6_cidrs: Vec<String> = item
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "ipv6CidrBlock")
            .filter_map(|n| n.text().map(|s| s.to_string()))
            .collect();

        let v_subnets: Vec<&Value> = subnets
            .iter()
            .filter(|s| s.get("vpc_id").and_then(|x| x.as_str()) == Some(vid.as_str()))
            .collect();
        let v_igws: Vec<&Value> = igws
            .iter()
            .filter(|g| g.get("vpc_id").and_then(|x| x.as_str()) == Some(vid.as_str()))
            .collect();
        let v_sgs: Vec<&Value> = sgs
            .iter()
            .filter(|g| g.get("vpc_id").and_then(|x| x.as_str()) == Some(vid.as_str()))
            .collect();

        vpcs.push(json!({
            "vpc_id": vid,
            "name": name,
            "state": xml_child_text(item, "state").unwrap_or_default(),
            "cidr_block": xml_child_text(item, "cidrBlock").unwrap_or_default(),
            "is_default": xml_child_text(item, "isDefault").as_deref() == Some("true"),
            "ipv6_cidrs": ipv6_cidrs,
            "subnets": v_subnets,
            "internet_gateways": v_igws,
            "security_groups": v_sgs,
        }));
    }

    Ok(Json(json!({
        "region": region,
        "vpcs": vpcs,
    })))
}

pub async fn create_default_vpc(
    State(state): State<AppState>,
    Json(req): Json<VpcRegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let xml = client
        .query_xml("ec2", region, &ec2_host(region), "2016-11-15", "CreateDefaultVpc", &[])
        .await?;
    let vpc_id = roxmltree::Document::parse(&xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "vpcId"))
        .unwrap_or_default();
    state.store.record_audit("vpc:create_default", region, &vpc_id, "创建默认 VPC", true);
    Ok(Json(json!({ "ok": true, "vpc_id": vpc_id })))
}

#[derive(Deserialize)]
pub struct CreateVpcReq {
    pub region: String,
    #[serde(default = "default_cidr")]
    pub cidr_block: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub enable_ipv6: bool,
}

fn default_cidr() -> String {
    "10.0.0.0/16".into()
}

pub async fn create_vpc(
    State(state): State<AppState>,
    Json(req): Json<CreateVpcReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    let host = ec2_host(region);
    let mut params = vec![("CidrBlock".into(), req.cidr_block.trim().into())];
    if req.enable_ipv6 {
        params.push(("AmazonProvidedIpv6CidrBlock".into(), "true".into()));
    }
    let xml = client
        .query_xml("ec2", region, &host, "2016-11-15", "CreateVpc", &params)
        .await?;
    let vpc_id = roxmltree::Document::parse(&xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "vpcId"))
        .ok_or_else(|| AppError::internal("创建 VPC 失败"))?;

    if !req.name.trim().is_empty() {
        let _ = client
            .query_xml(
                "ec2",
                region,
                &host,
                "2016-11-15",
                "CreateTags",
                &[
                    ("ResourceId.1".into(), vpc_id.clone()),
                    ("Tag.1.Key".into(), "Name".into()),
                    ("Tag.1.Value".into(), req.name.trim().into()),
                ],
            )
            .await;
    }

    state.store.record_audit("vpc:create", region, &vpc_id, format!("新建 VPC ({})", req.cidr_block), true);
    Ok(Json(json!({ "ok": true, "vpc_id": vpc_id })))
}

#[derive(Deserialize)]
pub struct VpcIdReq {
    pub region: String,
    pub vpc_id: String,
}

pub async fn enable_ipv6(
    State(state): State<AppState>,
    Json(req): Json<VpcIdReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "AssociateVpcCidrBlock",
            &[
                ("VpcId".into(), req.vpc_id.clone()),
                ("AmazonProvidedIpv6CidrBlock".into(), "true".into()),
            ],
        )
        .await?;
    Ok(Json(json!({ "ok": true })))
}

#[derive(Deserialize)]
pub struct OpenSgReq {
    pub region: String,
    pub group_id: String,
}

pub async fn open_security_group(
    State(state): State<AppState>,
    Json(req): Json<OpenSgReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "AuthorizeSecurityGroupIngress",
            &[
                ("GroupId".into(), req.group_id.clone()),
                ("IpPermissions.1.IpProtocol".into(), "-1".into()),
                ("IpPermissions.1.IpRanges.1.CidrIp".into(), "0.0.0.0/0".into()),
                ("IpPermissions.1.Ipv6Ranges.1.CidrIpv6".into(), "::/0".into()),
            ],
        )
        .await?;
    state.store.record_audit("vpc:open_sg", region, &req.group_id, "放行安全组全部入站端口", true);
    Ok(Json(json!({ "ok": true })))
}

pub async fn delete_vpc(
    State(state): State<AppState>,
    Json(req): Json<VpcIdReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim();
    client
        .query_xml(
            "ec2",
            region,
            &ec2_host(region),
            "2016-11-15",
            "DeleteVpc",
            &[("VpcId".into(), req.vpc_id.clone())],
        )
        .await?;
    state.store.record_audit("vpc:delete", region, &req.vpc_id, "删除 VPC", true);
    Ok(Json(json!({ "ok": true })))
}
