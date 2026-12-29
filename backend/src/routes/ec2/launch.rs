use super::{default_true, ec2_host};
use crate::aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient};
use crate::catalog::{ami_filter_for_os, infer_arch_for_instance_type};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) async fn resolve_latest_ami(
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
    #[serde(default)]
    pub request_id: Option<String>,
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
    let request_id = match req.request_id.as_deref() {
        Some(id) => uuid::Uuid::parse_str(id)
            .map_err(|_| AppError::bad_request("无效的创建请求编号"))?,
        None => uuid::Uuid::new_v4(),
    }.to_string();
    let owner = crate::store::vault_owner(&acc_id, &client.creds.access_key_id);
    if state.store.ec2_launch(&owner, region, &request_id).is_some() {
        return Err(super::recovery::pending_error());
    }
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

    let record = crate::models::Ec2Launch {
        account_id: owner, region: region.into(), request_id,
        token: uuid::Uuid::new_v4().to_string(),
        created_at: chrono::Utc::now().timestamp(), count,
        username: if os_info.family == "windows" { "Administrator" } else { "root" }.into(),
        password: if req.auth_type == "password" { req.password.clone() } else { String::new() },
        instance_ids: None,
    };
    if !state.store.reserve_ec2_launch(record.clone())
        .map_err(|_| AppError::bad_request("无法保存创建记录，未提交实例创建请求"))? {
        return Err(super::recovery::pending_error());
    }
    params.push(("ClientToken".into(), record.token.clone()));
    let xml = match client.query_xml("ec2", region, &host, "2016-11-15", "RunInstances", &params).await {
        Ok(xml) => xml,
        Err(e) if e.status.is_client_error() && !matches!(e.status.as_u16(), 408 | 409) => {
            state.store.finish_ec2_launch(&record, &[])
                .map_err(|_| super::recovery::pending_error())?;
            return Err(e);
        }
        Err(_) => return Err(super::recovery::pending_error()),
    };
    let launched_ids = super::recovery::ids(&xml, &record, false)?;
    let review_required = state.store.finish_ec2_launch(&record, &launched_ids).is_err();

    // Optional wavelength zone discovery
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
        "review_required": review_required,
        "default_user": os_info.default_user,
        "os_family": os_info.family,
        "ipv6_enabled": req.ipv6,
        "wavelength_note": wavelength_note,
    })))
}

