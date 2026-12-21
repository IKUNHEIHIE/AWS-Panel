use crate::aws_sigv4::{xml_child_text, xml_descendant_text};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};

const CF_HOST: &str = "cloudfront.amazonaws.com";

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
    let range = enabled_node.range();
    let replacement = if enabled {
        "<Enabled>true</Enabled>"
    } else {
        "<Enabled>false</Enabled>"
    };
    let mut out = String::with_capacity(config_xml.len() + 8);
    out.push_str(&config_xml[..range.start]);
    out.push_str(replacement);
    out.push_str(&config_xml[range.end..]);
    Ok(out)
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
    let (_, client) = state.aws_client()?;
    let caller_ref = format!("awspanel-{}", uuid::Uuid::new_v4());
    let origin = xml_escape(&clean_origin);
    let origin_id = format!("origin-{}", &caller_ref[..14]);
    let comment = xml_escape(req.comment.trim());

    let xml_body = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<DistributionConfig xmlns="http://cloudfront.amazonaws.com/doc/2020-05-31/">
  <CallerReference>{caller_ref}</CallerReference>
  <Aliases><Quantity>0</Quantity></Aliases>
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
          <HTTPPort>80</HTTPPort>
          <HTTPSPort>443</HTTPSPort>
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
      <Headers><Quantity>0</Quantity></Headers>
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
  <ViewerCertificate>
    <CloudFrontDefaultCertificate>true</CloudFrontDefaultCertificate>
  </ViewerCertificate>
  <HttpVersion>http2and3</HttpVersion>
  <IsIPV6Enabled>true</IsIPV6Enabled>
</DistributionConfig>"#,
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
    state.store.record_audit(
        "cloudfront:create",
        "global",
        &id,
        format!("创建 CloudFront 分发 (源站 {clean_origin})"),
        true,
    );

    Ok(Json(json!({
        "ok": true,
        "id": id,
        "domain_name": domain_name,
        "status": status,
    })))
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
}
