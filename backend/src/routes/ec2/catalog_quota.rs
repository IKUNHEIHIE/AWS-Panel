use super::{default_true, ec2_host, RegionQuery, RegionReq};
use crate::aws_sigv4::{xml_child_text, xml_descendant_text};
use crate::catalog::infer_arch_for_instance_type;
use crate::error::AppError;
use crate::models::{InstanceTypeInfo, LaunchTemplate};
use crate::routes::AppState;
use axum::extract::{Path, Query, State};
use axum::Json;
use chrono::Utc;
use futures::future::join_all;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;


#[derive(Serialize)]
pub struct QuotaItem {
    pub code: String,
    pub name: String,
    pub value: Option<f64>,
    pub unit: String,
    pub error: Option<String>,
}

// Quota codes are AWS identities, independent of the displayed labels.
const INSTANCE_QUOTAS: &[(&str, &str, &str)] = &[
    ("ec2", "L-1216C47A", "按需标准实例 vCPU 配额 (On-Demand Standard A/C/D/H/I/M/R/T/Z)"),
    ("ec2", "L-34B43A08", "Spot 标准实例 vCPU 配额 (All Standard Spot)"),
    ("ec2", "L-DB2E81BA", "按需 G/VT GPU 实例 vCPU 配额 (On-Demand G & VT)"),
    ("ec2", "L-3819A6DF", "Spot G/VT GPU 实例 vCPU 配额 (Spot G & VT)"),
    ("ec2", "L-417A185B", "按需 P 系列 GPU 实例 vCPU 配额 (On-Demand P)"),
    ("ec2", "L-7212CCBC", "Spot P 系列 GPU 实例 vCPU 配额 (Spot P)"),
    ("ec2", "L-74FC7D96", "按需 F 实例 vCPU 配额 (On-Demand F)"),
    ("ec2", "L-0263D0A3", "弹性 IP 数量上限 (EC2-VPC Elastic IPs)"),
];

pub async fn check_quota(
    State(state): State<AppState>,
    Json(req): Json<RegionReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let region = req.region.trim().to_string();
    let sq_host = format!("servicequotas.{region}.amazonaws.com");

    let futs = INSTANCE_QUOTAS.iter().copied().map(|(svc, code, label)| {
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

#[cfg(test)]
mod quota_tests {
    use super::INSTANCE_QUOTAS;
    #[test]
    fn gpu_codes_match_aws_quota_categories() {
        // AWS EC2 On-Demand and Spot quota documentation links.
        let expected = [
            ("L-DB2E81BA", "On-Demand G & VT"),
            ("L-3819A6DF", "Spot G & VT"),
            ("L-417A185B", "On-Demand P"),
            ("L-7212CCBC", "Spot P"),
        ];
        for (code, category) in expected {
            let matches: Vec<_> = INSTANCE_QUOTAS.iter().filter(|(_, id, _)| *id == code).collect();
            assert_eq!(matches.len(), 1, "quota {code} must appear once");
            assert!(matches[0].2.contains(category), "wrong category for {code}");
        }
    }
}

pub async fn list_instance_types(
    State(state): State<AppState>,
    Query(q): Query<RegionQuery>,
) -> Result<Json<Vec<InstanceTypeInfo>>, AppError> {
    let region = q.region.trim();
    let direct = crate::models::ProxyConfig::direct();

    // 1. Primary (IAM-free): AWS public calculator.aws catalog (1 cached request, zero AWS IAM permissions)
    if let Ok(pricing_data) =
        crate::pricing::fetch_ec2_ondemand_pricing(&direct, region, "linux", false).await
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
    let (id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&id, &client.creds.access_key_id);
    regional_keys(&state, &client, &owner, q.region.trim()).await
}

pub(super) async fn regional_keys(
    state: &AppState,
    client: &crate::aws_sigv4::AwsClient,
    owner: &str,
    region: &str,
) -> Result<Json<Value>, AppError> {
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
    if state.store.has_unbound_key(region, None) {
        let verified: Vec<_> = keys.iter().filter_map(|k| {
            Some((k["key_pair_id"].as_str()?.to_owned(), k["key_name"].as_str()?.to_owned()))
        }).collect();
        state.store.bind_verified_keys(owner, region, &verified)
            .map_err(|_| AppError::internal("未能保存托管密钥归属"))?;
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
    let (id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&id, &client.creds.access_key_id);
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
            &owner,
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
        } else if req.save_to_panel {
            "密钥对已创建，但未能托管私钥"
        } else {
            "创建密钥对"
        },
        !req.save_to_panel || managed_id.is_some(),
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
) -> Result<Json<Value>, AppError> {
    let (id, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&id, &client.creds.access_key_id);
    if let Some(region) = q.region.as_deref().filter(|r| !r.is_empty()) {
        if state.store.has_unbound_key(region, None) {
            let _ = regional_keys(&state, &client, &owner, region).await;
        }
    }
    let keys = state.store.list_managed_keys(&owner, q.region.as_deref());
    Ok(Json(json!({ "managed_keys": keys })))
}

pub async fn delete_managed_key(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let (account, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&account, &client.creds.access_key_id);
    state
        .store
        .delete_managed_key(&owner, &id)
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
    let (account, client) = state.aws_client()?;
    let owner = crate::store::vault_owner(&account, &client.creds.access_key_id);
    let key = state
        .store
        .get_managed_key_full(&owner, &id)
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
    State(_state): State<AppState>,
    Json(req): Json<OnDemandPricesReq>,
) -> Result<Json<Value>, AppError> {
    let region = req.region.trim();
    if region.is_empty() {
        return Err(AppError::bad_request("缺少 region 参数"));
    }
    let direct = crate::models::ProxyConfig::direct();
    let (ec2_res, ebs_prices) = tokio::join!(
        crate::pricing::fetch_ec2_ondemand_pricing(&direct, region, &req.product, req.force),
        crate::pricing::fetch_ebs_pricing(&direct, region, req.force)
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


