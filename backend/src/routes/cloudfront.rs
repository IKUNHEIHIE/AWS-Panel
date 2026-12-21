use crate::aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use futures::future::join_all;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;
use std::ops::Range;

const CF_HOST: &str = "cloudfront.amazonaws.com";
const ACM_HOST: &str = "acm.us-east-1.amazonaws.com";
const ACM_CONTENT_TYPE: &str = "application/x-amz-json-1.1";

pub async fn list_distributions(State(state): State<AppState>) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let mut list = Vec::new();
    let mut marker: Option<String> = None;

    for _ in 0..10 {
        let query: Vec<(String, String)> = match &marker {
            Some(m) => vec![("Marker".into(), m.clone())],
            None => Vec::new(),
        };
        let (_, xml) = client
            .rest_xml(
                "cloudfront",
                "us-east-1",
                CF_HOST,
                Method::GET,
                "/2020-05-31/distribution",
                &query,
                Vec::new(),
                &[],
            )
            .await?;

        let doc = roxmltree::Document::parse(&xml)
            .map_err(|e| AppError::internal(format!("parse CloudFront distributions: {e}")))?;

        for item in doc
            .descendants()
            .filter(|n| n.is_element() && n.tag_name().name() == "DistributionSummary")
        {
            let origins: Vec<String> = item
                .descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "Origin")
                .filter_map(|o| xml_child_text(o, "DomainName"))
                .collect();
            let aliases: Vec<String> = item
                .children()
                .find(|n| n.tag_name().name() == "Aliases")
                .map(|a| {
                    a.descendants()
                        .filter(|n| n.is_element() && n.tag_name().name() == "CNAME")
                        .filter_map(|n| n.text().map(|s| s.to_string()))
                        .collect()
                })
                .unwrap_or_default();
            let acm_certificate_arn = item
                .children()
                .find(|n| n.tag_name().name() == "ViewerCertificate")
                .and_then(|vc| xml_child_text(vc, "ACMCertificateArn"))
                .filter(|s| !s.is_empty());

            list.push(json!({
                "id": xml_child_text(item, "Id").unwrap_or_default(),
                "arn": xml_child_text(item, "ARN").unwrap_or_default(),
                "domain_name": xml_child_text(item, "DomainName").unwrap_or_default(),
                "status": xml_child_text(item, "Status").unwrap_or_default(),
                "enabled": xml_child_text(item, "Enabled").as_deref() == Some("true"),
                "comment": xml_child_text(item, "Comment").unwrap_or_default(),
                "price_class": xml_child_text(item, "PriceClass").unwrap_or_default(),
                "last_modified": xml_child_text(item, "LastModifiedTime").unwrap_or_default(),
                "origins": origins,
                "aliases": aliases,
                "acm_certificate_arn": acm_certificate_arn,
            }));
        }

        let is_truncated = xml_child_text(doc.root_element(), "IsTruncated").as_deref() == Some("true");
        let next_marker = xml_child_text(doc.root_element(), "NextMarker").filter(|s| !s.is_empty());
        if is_truncated && next_marker.is_some() {
            marker = next_marker;
        } else {
            break;
        }
    }

    Ok(Json(json!({ "distributions": list })))
}

#[derive(Deserialize)]
pub struct CreateDistributionReq {
    pub origin_domain: String,
    #[serde(default = "default_origin_proto")]
    pub origin_protocol_policy: String, // "http-only" | "https-only" | "match-viewer"
    #[serde(default = "default_viewer_proto")]
    pub viewer_protocol_policy: String, // "allow-all" | "redirect-to-https" | "https-only"
    #[serde(default = "default_price_class")]
    pub price_class: String, // "PriceClass_All" | "PriceClass_200" | "PriceClass_100"
    #[serde(default)]
    pub comment: String,
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub acm_certificate_arn: Option<String>,
    #[serde(default = "default_http_port")]
    pub origin_http_port: u16,
    #[serde(default = "default_https_port")]
    pub origin_https_port: u16,
    #[serde(default)]
    pub forward_host_header: bool,
}

fn default_origin_proto() -> String {
    "match-viewer".into()
}
fn default_viewer_proto() -> String {
    "redirect-to-https".into()
}
fn default_price_class() -> String {
    "PriceClass_All".into()
}
fn default_http_port() -> u16 {
    80
}
fn default_https_port() -> u16 {
    443
}

fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn normalize_origin_domain(raw: &str) -> String {
    let s = raw.trim();
    let without_scheme = s
        .strip_prefix("https://")
        .or_else(|| s.strip_prefix("http://"))
        .unwrap_or(s);
    without_scheme
        .split('/')
        .next()
        .unwrap_or("")
        .split(':')
        .next()
        .unwrap_or("")
        .trim()
        .to_string()
}

fn normalize_aliases(raw: &[String]) -> Result<Vec<String>, AppError> {
    let mut seen = HashSet::new();
    let mut out = Vec::new();
    for item in raw {
        for part in item.split(|c| c == ',' || c == ';' || c == '\n' || c == '\r' || c == ' ') {
            let clean = normalize_origin_domain(part)
                .trim_end_matches('.')
                .to_ascii_lowercase();
            if clean.is_empty() {
                continue;
            }
            if clean.parse::<std::net::IpAddr>().is_ok() {
                return Err(AppError::bad_request(format!(
                    "自定义域名不能为纯 IP 地址: {clean}"
                )));
            }
            if !clean.contains('.') {
                return Err(AppError::bad_request(format!(
                    "自定义域名格式无效（需包含完整后缀，例如 cdn.example.com）: {clean}"
                )));
            }
            if seen.insert(clean.clone()) {
                out.push(clean);
            }
        }
    }
    Ok(out)
}

fn validate_cert_for_aliases(
    aliases: &[String],
    cert_arn: Option<&str>,
) -> Result<Option<String>, AppError> {
    let clean_arn = cert_arn
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    if let Some(ref arn) = clean_arn {
        if !arn.starts_with("arn:aws:acm:us-east-1:") {
            return Err(AppError::bad_request(
                "CloudFront 绑定的 ACM 证书必须位于 us-east-1（弗吉尼亚北部）区域",
            ));
        }
    }

    if !aliases.is_empty() && clean_arn.is_none() {
        return Err(AppError::bad_request(
            "配置自定义域名 (CNAME) 时必须同时选择一张位于 us-east-1 且已签发 (ISSUED) 的 ACM SSL 证书",
        ));
    }

    Ok(clean_arn)
}

fn build_aliases_xml(aliases: &[String]) -> String {
    if aliases.is_empty() {
        "<Aliases><Quantity>0</Quantity></Aliases>".to_string()
    } else {
        let items: String = aliases
            .iter()
            .map(|a| format!("<CNAME>{}</CNAME>", xml_escape(a)))
            .collect();
        format!(
            "<Aliases><Quantity>{}</Quantity><Items>{items}</Items></Aliases>",
            aliases.len()
        )
    }
}

fn build_viewer_certificate_xml(acm_arn: Option<&str>) -> String {
    if let Some(arn) = acm_arn.map(str::trim).filter(|s| !s.is_empty()) {
        format!(
            "<ViewerCertificate><ACMCertificateArn>{}</ACMCertificateArn><SSLSupportMethod>sni-only</SSLSupportMethod><MinimumProtocolVersion>TLSv1.2_2021</MinimumProtocolVersion></ViewerCertificate>",
            xml_escape(arn)
        )
    } else {
        "<ViewerCertificate><CloudFrontDefaultCertificate>true</CloudFrontDefaultCertificate></ViewerCertificate>"
            .to_string()
    }
}

fn build_headers_xml(forward_host: bool) -> String {
    if forward_host {
        "<Headers><Quantity>1</Quantity><Items><Name>Host</Name></Items></Headers>".to_string()
    } else {
        "<Headers><Quantity>0</Quantity></Headers>".to_string()
    }
}

fn normalize_invalidation_path(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with('/') {
        Some(trimmed.to_string())
    } else {
        Some(format!("/{trimmed}"))
    }
}

fn apply_xml_patches(xml: &str, mut patches: Vec<(Range<usize>, String)>) -> Result<String, AppError> {
    patches.sort_by(|a, b| b.0.start.cmp(&a.0.start));
    for w in patches.windows(2) {
        // w[0] has larger start than w[1]; verify non-overlapping
        if w[1].0.end > w[0].0.start {
            return Err(AppError::internal("XML 替换区间重叠，拒绝写入以防损坏配置"));
        }
    }
    let mut out = xml.to_string();
    for (range, replacement) in patches {
        out.replace_range(range, &replacement);
    }
    Ok(out)
}

/// Replaces ONLY the top-level `<Enabled>...</Enabled>` direct child of `<DistributionConfig>`,
/// avoiding accidental mutation of nested `<Logging><Enabled>` or `<TrustedSigners><Enabled>`.
fn replace_top_level_enabled(config_xml: &str, enabled: bool) -> Result<String, AppError> {
    let doc = roxmltree::Document::parse(config_xml)
        .map_err(|e| AppError::internal(format!("parse DistributionConfig XML: {e}")))?;
    let root = doc.root_element();
    let enabled_node = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "Enabled")
        .ok_or_else(|| AppError::internal("DistributionConfig 中未找到顶层 <Enabled> 元素"))?;
    let replacement = if enabled {
        "<Enabled>true</Enabled>".to_string()
    } else {
        "<Enabled>false</Enabled>".to_string()
    };
    apply_xml_patches(config_xml, vec![(enabled_node.range(), replacement)])
}

pub async fn create_distribution(
    State(state): State<AppState>,
    Json(req): Json<CreateDistributionReq>,
) -> Result<Json<Value>, AppError> {
    let clean_origin = normalize_origin_domain(&req.origin_domain);
    if clean_origin.is_empty() {
        return Err(AppError::bad_request("源站域名不能为空（例如 origin.example.com）"));
    }
    if clean_origin.parse::<std::net::IpAddr>().is_ok() {
        return Err(AppError::bad_request(
            "AWS CloudFront 不允许直接使用纯 IP 作为源站，请填写域名（EC2 可使用公网 DNS，例如 ec2-1-2-3-4.us-east-2.compute.amazonaws.com）",
        ));
    }
    if req.origin_http_port == 0 || req.origin_https_port == 0 {
        return Err(AppError::bad_request("回源端口必须在 1-65535 之间"));
    }

    let aliases = normalize_aliases(&req.aliases)?;
    let cert_arn = validate_cert_for_aliases(&aliases, req.acm_certificate_arn.as_deref())?;

    let (_, client) = state.aws_client()?;
    let caller_ref = format!("awspanel-{}", uuid::Uuid::new_v4());
    let origin = xml_escape(&clean_origin);
    let origin_id = format!("origin-{}", &caller_ref[..14]);
    let comment = xml_escape(req.comment.trim());
    let aliases_xml = build_aliases_xml(&aliases);
    let viewer_cert_xml = build_viewer_certificate_xml(cert_arn.as_deref());
    let headers_xml = build_headers_xml(req.forward_host_header);

    let xml_body = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>{caller_ref}</CallerReference>
  {aliases_xml}
  <DefaultRootObject></DefaultRootObject>
  <Origins>
    <Quantity>1</Quantity>
    <Items>
      <Origin>
        <Id>{origin_id}</Id>
        <DomainName>{origin}</DomainName>
        <OriginPath></OriginPath>
        <CustomHeaders><Quantity>0</Quantity></CustomHeaders>
        <CustomOriginConfig>
          <HTTPPort>{http_port}</HTTPPort>
          <HTTPSPort>{https_port}</HTTPSPort>
          <OriginProtocolPolicy>{origin_proto}</OriginProtocolPolicy>
          <OriginSslProtocols>
            <Quantity>1</Quantity>
            <Items><SslProtocol>TLSv1.2</SslProtocol></Items>
          </OriginSslProtocols>
          <OriginReadTimeout>30</OriginReadTimeout>
          <OriginKeepaliveTimeout>5</OriginKeepaliveTimeout>
        </CustomOriginConfig>
      </Origin>
    </Items>
  </Origins>
  <DefaultCacheBehavior>
    <TargetOriginId>{origin_id}</TargetOriginId>
    <TrustedSigners>
      <Enabled>false</Enabled>
      <Quantity>0</Quantity>
    </TrustedSigners>
    <ViewerProtocolPolicy>{viewer_proto}</ViewerProtocolPolicy>
    <AllowedMethods>
      <Quantity>7</Quantity>
      <Items>
        <Method>GET</Method><Method>HEAD</Method><Method>OPTIONS</Method>
        <Method>PUT</Method><Method>POST</Method><Method>PATCH</Method><Method>DELETE</Method>
      </Items>
      <CachedMethods>
        <Quantity>2</Quantity>
        <Items><Method>GET</Method><Method>HEAD</Method></Items>
      </CachedMethods>
    </AllowedMethods>
    <SmoothStreaming>false</SmoothStreaming>
    <Compress>true</Compress>
    <ForwardedValues>
      <QueryString>true</QueryString>
      <Cookies><Forward>all</Forward></Cookies>
      {headers_xml}
      <QueryStringCacheKeys><Quantity>0</Quantity></QueryStringCacheKeys>
    </ForwardedValues>
    <MinTTL>0</MinTTL>
    <DefaultTTL>86400</DefaultTTL>
    <MaxTTL>31536000</MaxTTL>
  </DefaultCacheBehavior>
  <CacheBehaviors><Quantity>0</Quantity></CacheBehaviors>
  <CustomErrorResponses><Quantity>0</Quantity></CustomErrorResponses>
  <Comment>{comment}</Comment>
  <Logging>
    <Bucket></Bucket>
    <Enabled>false</Enabled>
    <IncludeCookies>false</IncludeCookies>
    <Prefix></Prefix>
  </Logging>
  <PriceClass>{price_class}</PriceClass>
  <Enabled>true</Enabled>
  {viewer_cert_xml}
  <HttpVersion>http2and3</HttpVersion>
  <IsIPV6Enabled>true</IsIPV6Enabled>
</DistributionConfig>"#,
        http_port = req.origin_http_port,
        https_port = req.origin_https_port,
        origin_proto = xml_escape(&req.origin_protocol_policy),
        viewer_proto = xml_escape(&req.viewer_protocol_policy),
        price_class = xml_escape(&req.price_class),
    );

    let (_, resp_xml) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::POST,
            "/2020-05-31/distribution",
            &[],
            xml_body.into_bytes(),
            &[("content-type", "application/xml")],
        )
        .await?;

    let doc = roxmltree::Document::parse(&resp_xml)
        .map_err(|e| AppError::internal(format!("parse create distribution: {e}")))?;
    let root = doc.root_element();

    let id = xml_child_text(root, "Id")
        .or_else(|| xml_descendant_text(root, "Id"))
        .unwrap_or_default();
    let domain_name = xml_child_text(root, "DomainName")
        .or_else(|| xml_descendant_text(root, "DomainName"))
        .unwrap_or_default();
    let status = xml_child_text(root, "Status")
        .or_else(|| xml_descendant_text(root, "Status"))
        .unwrap_or_default();
    let alias_note = if aliases.is_empty() {
        String::new()
    } else {
        format!(", 域名 {}", aliases.join(", "))
    };
    state.store.record_audit(
        "cloudfront:create",
        "global",
        &id,
        format!("创建 CloudFront 分发 (源站 {clean_origin}{alias_note})"),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "id": id,
        "domain_name": domain_name,
        "status": status,
        "aliases": aliases,
    })))
}

#[derive(Deserialize)]
pub struct GetConfigReq {
    pub id: String,
}

fn parse_distribution_config_summary(config_xml: &str) -> Result<Value, AppError> {
    let doc = roxmltree::Document::parse(config_xml)
        .map_err(|e| AppError::internal(format!("parse DistributionConfig XML: {e}")))?;
    let root = doc.root_element();

    let aliases: Vec<String> = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "Aliases")
        .map(|a| {
            a.descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "CNAME")
                .filter_map(|n| n.text().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let acm_certificate_arn = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "ViewerCertificate")
        .and_then(|vc| xml_child_text(vc, "ACMCertificateArn"))
        .filter(|s| !s.is_empty());

    let first_origin = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "Origins")
        .and_then(|o| {
            o.descendants()
                .find(|n| n.is_element() && n.tag_name().name() == "Origin")
        });

    let origin_domain = first_origin
        .and_then(|o| xml_child_text(o, "DomainName"))
        .unwrap_or_default();

    let custom_origin = first_origin.and_then(|o| {
        o.children()
            .find(|n| n.is_element() && n.tag_name().name() == "CustomOriginConfig")
    });
    let has_custom_origin = custom_origin.is_some();
    let origin_http_port = custom_origin
        .and_then(|c| xml_child_text(c, "HTTPPort"))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(80);
    let origin_https_port = custom_origin
        .and_then(|c| xml_child_text(c, "HTTPSPort"))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(443);
    let origin_protocol_policy = custom_origin
        .and_then(|c| xml_child_text(c, "OriginProtocolPolicy"))
        .unwrap_or_else(default_origin_proto);

    let default_behavior = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "DefaultCacheBehavior");
    let viewer_protocol_policy = default_behavior
        .and_then(|b| xml_child_text(b, "ViewerProtocolPolicy"))
        .unwrap_or_else(default_viewer_proto);

    let forwarded_values = default_behavior.and_then(|b| {
        b.children()
            .find(|n| n.is_element() && n.tag_name().name() == "ForwardedValues")
    });
    let has_forwarded_values = forwarded_values.is_some();
    let forward_host_header = forwarded_values
        .and_then(|fv| {
            fv.children()
                .find(|n| n.is_element() && n.tag_name().name() == "Headers")
        })
        .map(|h| {
            h.descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "Name")
                .filter_map(|n| n.text())
                .any(|name| name.eq_ignore_ascii_case("Host") || name == "*")
        })
        .unwrap_or(false);

    Ok(json!({
        "enabled": xml_child_text(root, "Enabled").as_deref() == Some("true"),
        "comment": xml_child_text(root, "Comment").unwrap_or_default(),
        "price_class": xml_child_text(root, "PriceClass").unwrap_or_else(default_price_class),
        "aliases": aliases,
        "acm_certificate_arn": acm_certificate_arn,
        "origin_domain": origin_domain,
        "has_custom_origin": has_custom_origin,
        "origin_http_port": origin_http_port,
        "origin_https_port": origin_https_port,
        "origin_protocol_policy": origin_protocol_policy,
        "viewer_protocol_policy": viewer_protocol_policy,
        "has_forwarded_values": has_forwarded_values,
        "forward_host_header": forward_host_header,
    }))
}

pub async fn get_distribution_config(
    State(state): State<AppState>,
    Json(req): Json<GetConfigReq>,
) -> Result<Json<Value>, AppError> {
    let id = req.id.trim();
    if id.is_empty() {
        return Err(AppError::bad_request("Distribution ID 不能为空"));
    }
    let (_, client) = state.aws_client()?;
    let path = format!("/2020-05-31/distribution/{id}/config");
    let (_, config_xml) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::GET,
            &path,
            &[],
            Vec::new(),
            &[],
        )
        .await?;
    let mut cfg = parse_distribution_config_summary(&config_xml)?;
    if let Some(obj) = cfg.as_object_mut() {
        obj.insert("id".into(), json!(id));
    }
    Ok(Json(cfg))
}

#[derive(Deserialize)]
pub struct UpdateDistributionReq {
    pub id: String,
    #[serde(default)]
    pub aliases: Option<Vec<String>>,
    #[serde(default)]
    pub acm_certificate_arn: Option<String>,
    #[serde(default)]
    pub origin_domain: Option<String>,
    #[serde(default)]
    pub origin_http_port: Option<u16>,
    #[serde(default)]
    pub origin_https_port: Option<u16>,
    #[serde(default)]
    pub origin_protocol_policy: Option<String>,
    #[serde(default)]
    pub viewer_protocol_policy: Option<String>,
    #[serde(default)]
    pub price_class: Option<String>,
    #[serde(default)]
    pub comment: Option<String>,
    #[serde(default)]
    pub forward_host_header: Option<bool>,
}

fn patch_distribution_config_xml(
    config_xml: &str,
    req: &UpdateDistributionReq,
) -> Result<String, AppError> {
    let doc = roxmltree::Document::parse(config_xml)
        .map_err(|e| AppError::internal(format!("parse DistributionConfig XML: {e}")))?;
    let root = doc.root_element();

    let mut patches: Vec<(Range<usize>, String)> = Vec::new();

    // Determine effective aliases & cert so cross-validation always holds
    let current_aliases: Vec<String> = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "Aliases")
        .map(|a| {
            a.descendants()
                .filter(|n| n.is_element() && n.tag_name().name() == "CNAME")
                .filter_map(|n| n.text().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();

    let next_aliases = match &req.aliases {
        Some(raw) => normalize_aliases(raw)?,
        None => current_aliases,
    };

    let current_cert = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "ViewerCertificate")
        .and_then(|vc| xml_child_text(vc, "ACMCertificateArn"))
        .filter(|s| !s.is_empty());

    let next_cert_input = match &req.acm_certificate_arn {
        Some(s) => Some(s.as_str()),
        None => current_cert.as_deref(),
    };
    let next_cert = validate_cert_for_aliases(&next_aliases, next_cert_input)?;

    if req.aliases.is_some() {
        let aliases_node = root
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "Aliases")
            .ok_or_else(|| AppError::internal("DistributionConfig 中未找到 <Aliases> 元素"))?;
        patches.push((aliases_node.range(), build_aliases_xml(&next_aliases)));
    }

    if req.acm_certificate_arn.is_some() || req.aliases.is_some() {
        let vc_node = root
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "ViewerCertificate")
            .ok_or_else(|| AppError::internal("DistributionConfig 中未找到 <ViewerCertificate> 元素"))?;
        patches.push((vc_node.range(), build_viewer_certificate_xml(next_cert.as_deref())));
    }

    if let Some(ref comment) = req.comment {
        if let Some(node) = root
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "Comment")
        {
            patches.push((node.range(), format!("<Comment>{}</Comment>", xml_escape(comment.trim()))));
        }
    }

    if let Some(ref price_class) = req.price_class {
        if let Some(node) = root
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "PriceClass")
        {
            patches.push((
                node.range(),
                format!("<PriceClass>{}</PriceClass>", xml_escape(price_class.trim())),
            ));
        }
    }

    if let Some(first_origin) = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "Origins")
        .and_then(|o| {
            o.descendants()
                .find(|n| n.is_element() && n.tag_name().name() == "Origin")
        })
    {
        if let Some(ref origin_domain) = req.origin_domain {
            let clean_origin = normalize_origin_domain(origin_domain);
            if clean_origin.is_empty() {
                return Err(AppError::bad_request("源站域名不能为空"));
            }
            if clean_origin.parse::<std::net::IpAddr>().is_ok() {
                return Err(AppError::bad_request(
                    "AWS CloudFront 不允许直接使用纯 IP 作为源站，请填写域名",
                ));
            }
            if let Some(dn) = first_origin
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "DomainName")
            {
                patches.push((
                    dn.range(),
                    format!("<DomainName>{}</DomainName>", xml_escape(&clean_origin)),
                ));
            }
        }

        if let Some(custom_origin) = first_origin
            .children()
            .find(|n| n.is_element() && n.tag_name().name() == "CustomOriginConfig")
        {
            if let Some(port) = req.origin_http_port {
                if port == 0 {
                    return Err(AppError::bad_request("HTTP 回源端口必须在 1-65535 之间"));
                }
                if let Some(n) = custom_origin
                    .children()
                    .find(|n| n.is_element() && n.tag_name().name() == "HTTPPort")
                {
                    patches.push((n.range(), format!("<HTTPPort>{port}</HTTPPort>")));
                }
            }
            if let Some(port) = req.origin_https_port {
                if port == 0 {
                    return Err(AppError::bad_request("HTTPS 回源端口必须在 1-65535 之间"));
                }
                if let Some(n) = custom_origin
                    .children()
                    .find(|n| n.is_element() && n.tag_name().name() == "HTTPSPort")
                {
                    patches.push((n.range(), format!("<HTTPSPort>{port}</HTTPSPort>")));
                }
            }
            if let Some(ref proto) = req.origin_protocol_policy {
                if let Some(n) = custom_origin
                    .children()
                    .find(|n| n.is_element() && n.tag_name().name() == "OriginProtocolPolicy")
                {
                    patches.push((
                        n.range(),
                        format!(
                            "<OriginProtocolPolicy>{}</OriginProtocolPolicy>",
                            xml_escape(proto.trim())
                        ),
                    ));
                }
            }
        }
    }

    if let Some(behavior) = root
        .children()
        .find(|n| n.is_element() && n.tag_name().name() == "DefaultCacheBehavior")
    {
        if let Some(ref vp) = req.viewer_protocol_policy {
            if let Some(n) = behavior
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "ViewerProtocolPolicy")
            {
                patches.push((
                    n.range(),
                    format!(
                        "<ViewerProtocolPolicy>{}</ViewerProtocolPolicy>",
                        xml_escape(vp.trim())
                    ),
                ));
            }
        }
        if let Some(forward_host) = req.forward_host_header {
            if let Some(headers_node) = behavior
                .children()
                .find(|n| n.is_element() && n.tag_name().name() == "ForwardedValues")
                .and_then(|fv| {
                    fv.children()
                        .find(|n| n.is_element() && n.tag_name().name() == "Headers")
                })
            {
                patches.push((headers_node.range(), build_headers_xml(forward_host)));
            }
        }
    }

    apply_xml_patches(config_xml, patches)
}

pub async fn update_distribution(
    State(state): State<AppState>,
    Json(req): Json<UpdateDistributionReq>,
) -> Result<Json<Value>, AppError> {
    let id = req.id.trim();
    if id.is_empty() {
        return Err(AppError::bad_request("Distribution ID 不能为空"));
    }
    let (_, client) = state.aws_client()?;
    let path = format!("/2020-05-31/distribution/{id}/config");
    let (headers, config_xml) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::GET,
            &path,
            &[],
            Vec::new(),
            &[],
        )
        .await?;
    let etag = headers
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AppError::internal("未获取到 CloudFront ETag"))?
        .to_string();

    let updated_xml = patch_distribution_config_xml(&config_xml, &req)?;

    client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::PUT,
            &path,
            &[],
            updated_xml.into_bytes(),
            &[("content-type", "application/xml"), ("if-match", &etag)],
        )
        .await?;

    let alias_summary = req
        .aliases
        .as_ref()
        .map(|a| format!(" (域名: {})", if a.is_empty() { "无".into() } else { a.join(", ") }))
        .unwrap_or_default();
    state.store.record_audit(
        "cloudfront:update",
        "global",
        id,
        format!("更新 CloudFront 分发配置{alias_summary}"),
        true,
    );

    Ok(Json(json!({ "ok": true, "id": id })))
}

#[derive(Deserialize)]
pub struct ToggleDistributionReq {
    pub id: String,
    pub enabled: bool,
}

pub async fn toggle_distribution(
    State(state): State<AppState>,
    Json(req): Json<ToggleDistributionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let path = format!("/2020-05-31/distribution/{}/config", req.id.trim());
    let (headers, config_xml) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::GET,
            &path,
            &[],
            Vec::new(),
            &[],
        )
        .await?;
    let etag = headers
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AppError::internal("未获取到 CloudFront ETag"))?
        .to_string();

    let updated_xml = replace_top_level_enabled(&config_xml, req.enabled)?;

    client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::PUT,
            &path,
            &[],
            updated_xml.into_bytes(),
            &[("content-type", "application/xml"), ("if-match", &etag)],
        )
        .await?;

    state.store.record_audit(
        "cloudfront:toggle",
        "global",
        req.id.trim(),
        if req.enabled {
            "启用 CloudFront 分发"
        } else {
            "禁用 CloudFront 分发"
        },
        true,
    );
    Ok(Json(json!({ "ok": true, "id": req.id, "enabled": req.enabled })))
}

#[derive(Deserialize)]
pub struct InvalidateReq {
    pub id: String,
    #[serde(default)]
    pub paths: Vec<String>,
}

pub async fn create_invalidation(
    State(state): State<AppState>,
    Json(req): Json<InvalidateReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let mut paths: Vec<String> = req
        .paths
        .iter()
        .filter_map(|p| normalize_invalidation_path(p))
        .collect();
    if paths.is_empty() {
        paths.push("/*".into());
    }
    let items_xml: String = paths
        .iter()
        .map(|p| format!("<Path>{}</Path>", xml_escape(p)))
        .collect();
    let caller_ref = format!("inv-{}", uuid::Uuid::new_v4());
    let body = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<InvalidationBatch xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <Paths>
    <Quantity>{}</Quantity>
    <Items>{}</Items>
  </Paths>
  <CallerReference>{}</CallerReference>
</InvalidationBatch>"#,
        paths.len(),
        items_xml,
        caller_ref
    );

    let path = format!("/2020-05-31/distribution/{}/invalidation", req.id.trim());
    let (_, resp_xml) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::POST,
            &path,
            &[],
            body.into_bytes(),
            &[("content-type", "application/xml")],
        )
        .await?;
    let inv_id = roxmltree::Document::parse(&resp_xml)
        .ok()
        .and_then(|d| xml_child_text(d.root_element(), "Id").or_else(|| xml_descendant_text(d.root_element(), "Id")))
        .unwrap_or_default();

    state.store.record_audit(
        "cloudfront:invalidate",
        "global",
        req.id.trim(),
        format!("创建缓存失效 {} ({})", inv_id, paths.join(", ")),
        true,
    );
    Ok(Json(json!({ "ok": true, "invalidation_id": inv_id })))
}

#[derive(Deserialize)]
pub struct DeleteDistributionReq {
    pub id: String,
}

pub async fn delete_distribution(
    State(state): State<AppState>,
    Json(req): Json<DeleteDistributionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let cfg_path = format!("/2020-05-31/distribution/{}/config", req.id.trim());
    let (headers, _) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::GET,
            &cfg_path,
            &[],
            Vec::new(),
            &[],
        )
        .await?;
    let etag = headers
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .ok_or_else(|| AppError::internal("未获取到 CloudFront ETag"))?
        .to_string();

    let del_path = format!("/2020-05-31/distribution/{}", req.id.trim());
    client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::DELETE,
            &del_path,
            &[],
            Vec::new(),
            &[("if-match", &etag)],
        )
        .await?;
    state.store.record_audit("cloudfront:delete", "global", &req.id, "删除 CloudFront 分发", true);
    Ok(Json(json!({ "ok": true })))
}

// ============================================================================
// AWS Certificate Manager (ACM · us-east-1) for CloudFront Custom Domains
// ============================================================================

fn epoch_to_iso(v: Option<&Value>) -> Option<String> {
    let secs = v?.as_f64()? as i64;
    chrono::DateTime::<chrono::Utc>::from_timestamp(secs, 0).map(|dt| dt.to_rfc3339())
}

fn format_acm_cert(cert: &Value) -> Value {
    let arn = cert
        .get("CertificateArn")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let domain_name = cert
        .get("DomainName")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    let sans: Vec<String> = cert
        .get("SubjectAlternativeNames")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let status = cert
        .get("Status")
        .and_then(|v| v.as_str())
        .unwrap_or("UNKNOWN");
    let cert_type = cert
        .get("Type")
        .and_then(|v| v.as_str())
        .unwrap_or("AMAZON_ISSUED");
    let in_use_by: Vec<String> = cert
        .get("InUseBy")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(|s| s.to_string()))
                .collect()
        })
        .unwrap_or_default();
    let validations: Vec<Value> = cert
        .get("DomainValidationOptions")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|opt| {
                    let rr = opt.get("ResourceRecord");
                    json!({
                        "domain_name": opt.get("DomainName").and_then(|v| v.as_str()).unwrap_or_default(),
                        "validation_status": opt.get("ValidationStatus").and_then(|v| v.as_str()).unwrap_or_default(),
                        "validation_method": opt.get("ValidationMethod").and_then(|v| v.as_str()).unwrap_or_default(),
                        "record_name": rr.and_then(|r| r.get("Name")).and_then(|v| v.as_str()),
                        "record_type": rr.and_then(|r| r.get("Type")).and_then(|v| v.as_str()),
                        "record_value": rr.and_then(|r| r.get("Value")).and_then(|v| v.as_str()),
                    })
                })
                .collect()
        })
        .unwrap_or_default();

    json!({
        "arn": arn,
        "domain_name": domain_name,
        "subject_alternative_names": sans,
        "status": status,
        "cert_type": cert_type,
        "created_at": epoch_to_iso(cert.get("CreatedAt")),
        "not_after": epoch_to_iso(cert.get("NotAfter")),
        "in_use": !in_use_by.is_empty(),
        "in_use_by": in_use_by,
        "validations": validations,
    })
}

async fn describe_acm_cert(client: &AwsClient, arn: &str) -> Result<Value, AppError> {
    let resp = client
        .json_rpc(
            "acm",
            "us-east-1",
            ACM_HOST,
            "CertificateManager.DescribeCertificate",
            json!({ "CertificateArn": arn }),
            ACM_CONTENT_TYPE,
        )
        .await?;
    let cert = resp
        .get("Certificate")
        .ok_or_else(|| AppError::internal("ACM DescribeCertificate 响应缺少 Certificate 字段"))?;
    Ok(format_acm_cert(cert))
}

pub async fn list_certificates(State(state): State<AppState>) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let resp = client
        .json_rpc(
            "acm",
            "us-east-1",
            ACM_HOST,
            "CertificateManager.ListCertificates",
            json!({
                "CertificateStatuses": [
                    "PENDING_VALIDATION",
                    "ISSUED",
                    "INACTIVE",
                    "EXPIRED",
                    "VALIDATION_TIMED_OUT",
                    "REVOKED",
                    "FAILED"
                ],
                "MaxItems": 100
            }),
            ACM_CONTENT_TYPE,
        )
        .await?;

    let summaries = resp
        .get("CertificateSummaryList")
        .and_then(|v| v.as_array())
        .cloned()
        .unwrap_or_default();

    let futs = summaries.into_iter().map(|s| {
        let client = client.clone();
        async move {
            let arn = s
                .get("CertificateArn")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            if arn.is_empty() {
                return None;
            }
            match describe_acm_cert(&client, &arn).await {
                Ok(detail) => Some(detail),
                Err(_) => Some(json!({
                    "arn": arn,
                    "domain_name": s.get("DomainName").and_then(|v| v.as_str()).unwrap_or_default(),
                    "subject_alternative_names": s.get("SubjectAlternativeNameSummaries").cloned().unwrap_or_else(|| json!([])),
                    "status": s.get("Status").and_then(|v| v.as_str()).unwrap_or("UNKNOWN"),
                    "cert_type": s.get("Type").and_then(|v| v.as_str()).unwrap_or("AMAZON_ISSUED"),
                    "created_at": epoch_to_iso(s.get("CreatedAt")),
                    "not_after": epoch_to_iso(s.get("NotAfter")),
                    "in_use": s.get("InUse").and_then(|v| v.as_bool()).unwrap_or(false),
                    "in_use_by": [],
                    "validations": [],
                })),
            }
        }
    });

    let certs: Vec<Value> = join_all(futs).await.into_iter().flatten().collect();
    Ok(Json(json!({ "region": "us-east-1", "certificates": certs })))
}

#[derive(Deserialize)]
pub struct RequestCertReq {
    pub domain_name: String,
    #[serde(default)]
    pub subject_alternative_names: Vec<String>,
}

pub async fn request_certificate(
    State(state): State<AppState>,
    Json(req): Json<RequestCertReq>,
) -> Result<Json<Value>, AppError> {
    let primary_list = normalize_aliases(std::slice::from_ref(&req.domain_name))?;
    let primary = primary_list
        .into_iter()
        .next()
        .ok_or_else(|| AppError::bad_request("主域名不能为空（例如 cdn.example.com 或 *.example.com）"))?;

    let mut sans = normalize_aliases(&req.subject_alternative_names)?;
    sans.retain(|d| d != &primary);

    let (_, client) = state.aws_client()?;
    let mut payload = json!({
        "DomainName": primary,
        "ValidationMethod": "DNS"
    });
    if !sans.is_empty() {
        payload["SubjectAlternativeNames"] = json!(sans);
    }

    let resp = client
        .json_rpc(
            "acm",
            "us-east-1",
            ACM_HOST,
            "CertificateManager.RequestCertificate",
            payload,
            ACM_CONTENT_TYPE,
        )
        .await?;

    let arn = resp
        .get("CertificateArn")
        .and_then(|v| v.as_str())
        .ok_or_else(|| AppError::internal("ACM 未返回 CertificateArn"))?
        .to_string();

    // ACM populates DNS ResourceRecord asynchronously (~1-3s); poll briefly so user gets CNAME immediately
    let mut detail = json!({ "arn": arn, "domain_name": primary, "status": "PENDING_VALIDATION", "validations": [] });
    for attempt in 0..4 {
        tokio::time::sleep(std::time::Duration::from_millis(if attempt == 0 { 1200 } else { 1500 })).await;
        if let Ok(d) = describe_acm_cert(&client, &arn).await {
            let has_record = d
                .get("validations")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .any(|item| item.get("record_name").and_then(|v| v.as_str()).is_some())
                })
                .unwrap_or(false);
            detail = d;
            if has_record {
                break;
            }
        }
    }

    state.store.record_audit(
        "acm:request",
        "us-east-1",
        &primary,
        format!("申请 ACM 免费 SSL 证书 ({primary})"),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "certificate": detail,
    })))
}

#[derive(Deserialize)]
pub struct DeleteCertReq {
    pub arn: String,
}

pub async fn delete_certificate(
    State(state): State<AppState>,
    Json(req): Json<DeleteCertReq>,
) -> Result<Json<Value>, AppError> {
    let arn = req.arn.trim();
    if arn.is_empty() {
        return Err(AppError::bad_request("CertificateArn 不能为空"));
    }
    let (_, client) = state.aws_client()?;
    client
        .json_rpc(
            "acm",
            "us-east-1",
            ACM_HOST,
            "CertificateManager.DeleteCertificate",
            json!({ "CertificateArn": arn }),
            ACM_CONTENT_TYPE,
        )
        .await?;

    state.store.record_audit(
        "acm:delete",
        "us-east-1",
        arn,
        "删除 ACM SSL 证书",
        true,
    );

    Ok(Json(json!({ "ok": true })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_replace_top_level_enabled_ignores_nested_logging_and_signers() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>ref-1</CallerReference>
  <DefaultCacheBehavior>
    <TrustedSigners><Enabled>false</Enabled><Quantity>0</Quantity></TrustedSigners>
  </DefaultCacheBehavior>
  <Logging>
    <Bucket></Bucket>
    <Enabled>false</Enabled>
    <IncludeCookies>false</IncludeCookies>
    <Prefix></Prefix>
  </Logging>
  <Enabled>true</Enabled>
</DistributionConfig>"#;

        let disabled = replace_top_level_enabled(xml, false).unwrap();
        assert!(disabled.contains("<TrustedSigners><Enabled>false</Enabled>"));
        assert!(disabled.contains("<Logging>\n    <Bucket></Bucket>\n    <Enabled>false</Enabled>"));
        assert!(disabled.ends_with("<Enabled>false</Enabled>\n</DistributionConfig>"));

        let reenabled = replace_top_level_enabled(&disabled, true).unwrap();
        assert!(reenabled.contains("<TrustedSigners><Enabled>false</Enabled>"));
        assert!(reenabled.contains("<Logging>\n    <Bucket></Bucket>\n    <Enabled>false</Enabled>"));
        assert!(reenabled.ends_with("<Enabled>true</Enabled>\n</DistributionConfig>"));
    }

    #[test]
    fn test_normalize_origin_and_invalidation_path() {
        assert_eq!(normalize_origin_domain("https://origin.example.com/path"), "origin.example.com");
        assert_eq!(normalize_origin_domain(" http://a.b.c:8080/ "), "a.b.c");
        assert_eq!(normalize_invalidation_path("index.html"), Some("/index.html".into()));
        assert_eq!(normalize_invalidation_path("/*"), Some("/*".into()));
        assert_eq!(normalize_invalidation_path("  "), None);
    }

    #[test]
    fn test_aliases_and_cert_validation() {
        let aliases = normalize_aliases(&[
            "https://CDN.Example.com/".into(),
            "www.example.com, cdn.example.com".into(),
        ])
        .unwrap();
        assert_eq!(aliases, vec!["cdn.example.com", "www.example.com"]);

        // Bare IP rejected
        assert!(normalize_aliases(&["18.220.173.87".into()]).is_err());

        // Aliases without ACM cert rejected
        assert!(validate_cert_for_aliases(&aliases, None).is_err());

        // Wrong region ACM cert rejected
        assert!(validate_cert_for_aliases(
            &aliases,
            Some("arn:aws:acm:ap-southeast-1:123456789012:certificate/abc")
        )
        .is_err());

        // Valid us-east-1 cert accepted
        let valid = "arn:aws:acm:us-east-1:123456789012:certificate/abc";
        assert_eq!(
            validate_cert_for_aliases(&aliases, Some(valid)).unwrap(),
            Some(valid.to_string())
        );
    }

    #[test]
    fn test_patch_distribution_config_aliases_cert_and_host_header() {
        let xml = r#"<?xml version="1.0" encoding="UTF-8"?>
<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>ref-1</CallerReference>
  <Aliases><Quantity>0</Quantity></Aliases>
  <Origins>
    <Quantity>1</Quantity>
    <Items>
      <Origin>
        <Id>origin-1</Id>
        <DomainName>ec2-1-2-3-4.us-east-2.compute.amazonaws.com</DomainName>
        <CustomOriginConfig>
          <HTTPPort>80</HTTPPort>
          <HTTPSPort>443</HTTPSPort>
          <OriginProtocolPolicy>http-only</OriginProtocolPolicy>
        </CustomOriginConfig>
      </Origin>
    </Items>
  </Origins>
  <DefaultCacheBehavior>
    <ViewerProtocolPolicy>redirect-to-https</ViewerProtocolPolicy>
    <ForwardedValues>
      <QueryString>true</QueryString>
      <Headers><Quantity>0</Quantity></Headers>
    </ForwardedValues>
  </DefaultCacheBehavior>
  <Comment>old</Comment>
  <PriceClass>PriceClass_All</PriceClass>
  <Enabled>true</Enabled>
  <ViewerCertificate>
    <CloudFrontDefaultCertificate>true</CloudFrontDefaultCertificate>
  </ViewerCertificate>
</DistributionConfig>"#;

        let req = UpdateDistributionReq {
            id: "E123".into(),
            aliases: Some(vec!["cdn.example.com".into()]),
            acm_certificate_arn: Some("arn:aws:acm:us-east-1:123456789012:certificate/uuid-1".into()),
            origin_domain: None,
            origin_http_port: Some(8080),
            origin_https_port: None,
            origin_protocol_policy: None,
            viewer_protocol_policy: None,
            price_class: Some("PriceClass_200".into()),
            comment: Some("custom domain".into()),
            forward_host_header: Some(true),
        };

        let patched = patch_distribution_config_xml(xml, &req).unwrap();
        let parsed = parse_distribution_config_summary(&patched).unwrap();
        assert_eq!(parsed["aliases"], json!(["cdn.example.com"]));
        assert_eq!(
            parsed["acm_certificate_arn"],
            json!("arn:aws:acm:us-east-1:123456789012:certificate/uuid-1")
        );
        assert_eq!(parsed["origin_http_port"], json!(8080));
        assert_eq!(parsed["price_class"], json!("PriceClass_200"));
        assert_eq!(parsed["comment"], json!("custom domain"));
        assert_eq!(parsed["forward_host_header"], json!(true));
        assert_eq!(parsed["enabled"], json!(true));
        assert!(patched.contains("<SSLSupportMethod>sni-only</SSLSupportMethod>"));
        assert!(!patched.contains("CloudFrontDefaultCertificate"));
    }
}
