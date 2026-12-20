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
    let (_, xml) = client
        .rest_xml(
            "cloudfront",
            "us-east-1",
            CF_HOST,
            Method::GET,
            "/2020-05-31/distribution",
            &[],
            Vec::new(),
            &[],
        )
        .await?;

    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("parse CloudFront distributions: {e}")))?;

    let mut list = Vec::new();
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

pub async fn create_distribution(
    State(state): State<AppState>,
    Json(req): Json<CreateDistributionReq>,
) -> Result<Json<Value>, AppError> {
    if req.origin_domain.trim().is_empty() {
        return Err(AppError::bad_request("源站域名不能为空"));
    }
    let (_, client) = state.aws_client()?;
    let caller_ref = format!("awspanel-{}", uuid::Uuid::new_v4());
    let origin = xml_escape(req.origin_domain.trim());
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
        <CustomOriginConfig>
          <HTTPPort>80</HTTPPort>
          <HTTPSPort>443</HTTPSPort>
          <OriginProtocolPolicy>{origin_proto}</OriginProtocolPolicy>
          <OriginSslProtocols>
            <Quantity>1</Quantity>
            <Items><SslProtocol>TLSv1.2</SslProtocol></Items>
          </OriginSslProtocols>
        </CustomOriginConfig>
      </Origin>
    </Items>
  </Origins>
  <DefaultCacheBehavior>
    <TargetOriginId>{origin_id}</TargetOriginId>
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
    <Compress>true</Compress>
    <ForwardedValues>
      <QueryString>true</QueryString>
      <Cookies><Forward>all</Forward></Cookies>
    </ForwardedValues>
    <MinTTL>0</MinTTL>
    <DefaultTTL>86400</DefaultTTL>
    <MaxTTL>31536000</MaxTTL>
  </DefaultCacheBehavior>
  <Comment>{comment}</Comment>
  <PriceClass>{price_class}</PriceClass>
  <Enabled>true</Enabled>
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

    let id = xml_descendant_text(root, "Id").unwrap_or_default();
    let domain_name = xml_descendant_text(root, "DomainName").unwrap_or_default();
    state.store.record_audit("cloudfront:create", "global", &id, format!("源站 {}", req.origin_domain), true);

    Ok(Json(json!({
        "ok": true,
        "id": id,
        "domain_name": domain_name,
        "status": xml_descendant_text(root, "Status").unwrap_or_default(),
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

    let updated_xml = if req.enabled {
        config_xml.replacen("<Enabled>false</Enabled>", "<Enabled>true</Enabled>", 1)
    } else {
        config_xml.replacen("<Enabled>true</Enabled>", "<Enabled>false</Enabled>", 1)
    };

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
    let paths: Vec<String> = if req.paths.is_empty() {
        vec!["/*".into()]
    } else {
        req.paths
    };
    let items_xml: String = paths
        .iter()
        .map(|p| format!("<Path>{}</Path>", xml_escape(p.trim())))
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
        .and_then(|d| xml_descendant_text(d.root_element(), "Id"))
        .unwrap_or_default();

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
