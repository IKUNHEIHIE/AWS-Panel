use crate::aws_sigv4::build_http_client;
use crate::catalog::infer_arch_for_instance_type;
use crate::error::AppError;
use crate::models::{InstanceTypeInfo, ProxyConfig};
use chrono::Utc;
use percent_encoding::{utf8_percent_encode, NON_ALPHANUMERIC};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

const CACHE_TTL: Duration = Duration::from_secs(12 * 3600);
pub const HOURS_PER_MONTH: f64 = 730.0;

#[derive(Debug, Clone, Serialize)]
pub struct Ec2OnDemandEntry {
    pub hourly: f64,
    pub monthly: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct EbsStoragePrices {
    pub fallback_types: Vec<&'static str>,
    pub gp3: f64,
    pub gp2: f64,
    pub st1: f64,
    pub sc1: f64,
}

impl Default for EbsStoragePrices {
    fn default() -> Self {
        Self {
            fallback_types: vec!["gp3", "gp2", "st1", "sc1"],
            gp3: 0.08,
            gp2: 0.10,
            st1: 0.045,
            sc1: 0.015,
        }
    }
}

#[derive(Debug)]
pub struct RegionalEc2Pricing {
    pub region: String,
    pub os: String,
    pub fetched_at: String,
    pub prices: HashMap<String, Ec2OnDemandEntry>,
    pub instance_types: Vec<InstanceTypeInfo>,
}

// Keep one copy of each price sheet. Expiry is checked on access, including
// forced updates, without a timer or a lock held during network I/O.
type Sheets<T> = HashMap<String, (Instant, Arc<T>)>;

pub(crate) struct PriceCache<T> {
    ttl: Duration,
    sheets: Mutex<Sheets<T>>,
}

impl<T> PriceCache<T> {
    pub(crate) fn new(ttl: Duration) -> Self {
        Self { ttl, sheets: Mutex::new(HashMap::new()) }
    }

    fn active(&self) -> MutexGuard<'_, Sheets<T>> {
        let mut sheets = self.sheets.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        sheets.retain(|_, (expires, _)| *expires > now);
        sheets
    }

    pub(crate) fn get(&self, key: &str) -> Option<Arc<T>> {
        self.active().get(key).map(|(_, value)| Arc::clone(value))
    }

    pub(crate) fn insert(&self, key: String, value: T) -> Arc<T> {
        let value = Arc::new(value);
        self.active().insert(key, (Instant::now() + self.ttl, Arc::clone(&value)));
        value
    }
}

static EC2_PRICE_CACHE: LazyLock<PriceCache<RegionalEc2Pricing>> =
    LazyLock::new(|| PriceCache::new(CACHE_TTL));
static EBS_PRICE_CACHE: OnceLock<Mutex<Option<(Instant, HashMap<String, EbsStoragePrices>)>>> =
    OnceLock::new();

fn ebs_cache() -> &'static Mutex<Option<(Instant, HashMap<String, EbsStoragePrices>)>> {
    EBS_PRICE_CACHE.get_or_init(|| Mutex::new(None))
}

/// Maps AWS region code (e.g. `eu-west-1`, `sa-east-1`) to the exact location string
/// used by AWS's public `calculator.aws` pricing CDN (zero IAM permissions required).
pub fn calc_region_name(region_code: &str) -> Option<&'static str> {
    match region_code.trim() {
        "us-east-1" => Some("US East (N. Virginia)"),
        "us-east-2" => Some("US East (Ohio)"),
        "us-west-1" => Some("US West (N. California)"),
        "us-west-2" => Some("US West (Oregon)"),
        "ap-southeast-1" => Some("Asia Pacific (Singapore)"),
        "ap-southeast-2" => Some("Asia Pacific (Sydney)"),
        "ap-southeast-3" => Some("Asia Pacific (Jakarta)"),
        "ap-southeast-4" => Some("Asia Pacific (Melbourne)"),
        "ap-southeast-5" => Some("Asia Pacific (Malaysia)"),
        "ap-southeast-6" => Some("Asia Pacific (New Zealand)"),
        "ap-southeast-7" => Some("Asia Pacific (Thailand)"),
        "ap-northeast-1" => Some("Asia Pacific (Tokyo)"),
        "ap-northeast-2" => Some("Asia Pacific (Seoul)"),
        "ap-northeast-3" => Some("Asia Pacific (Osaka)"),
        "ap-east-1" => Some("Asia Pacific (Hong Kong)"),
        "ap-east-2" => Some("Asia Pacific (Taipei)"),
        "ap-south-1" => Some("Asia Pacific (Mumbai)"),
        "ap-south-2" => Some("Asia Pacific (Hyderabad)"),
        "eu-west-1" => Some("EU (Ireland)"),
        "eu-west-2" => Some("EU (London)"),
        "eu-west-3" => Some("EU (Paris)"),
        "eu-central-1" => Some("EU (Frankfurt)"),
        "eu-central-2" => Some("EU (Zurich)"),
        "eu-north-1" => Some("EU (Stockholm)"),
        "eu-south-1" => Some("EU (Milan)"),
        "eu-south-2" => Some("EU (Spain)"),
        "ca-central-1" => Some("Canada (Central)"),
        "ca-west-1" => Some("Canada West (Calgary)"),
        "sa-east-1" => Some("South America (Sao Paulo)"),
        "me-south-1" => Some("Middle East (Bahrain)"),
        "me-central-1" => Some("Middle East (UAE)"),
        "il-central-1" => Some("Israel (Tel Aviv)"),
        "af-south-1" => Some("Africa (Cape Town)"),
        "mx-central-1" => Some("Mexico (Central)"),
        "us-gov-west-1" => Some("AWS GovCloud (US)"),
        "us-gov-east-1" => Some("AWS GovCloud (US-East)"),
        _ => None,
    }
}

fn encode_url_segment(s: &str) -> String {
    // Keep spaces as %20 and preserve parentheses/dots/hyphens as calculator.aws expects
    const SEG_SET: &percent_encoding::AsciiSet = &NON_ALPHANUMERIC
        .remove(b'-')
        .remove(b'_')
        .remove(b'.')
        .remove(b'(')
        .remove(b')');
    utf8_percent_encode(s, SEG_SET).to_string()
}

fn parse_memory_gib(s: &str) -> f64 {
    let cleaned = s
        .split_whitespace()
        .next()
        .unwrap_or("1")
        .replace(',', "");
    cleaned.parse::<f64>().unwrap_or(1.0)
}

fn parse_ec2_pricing_json(
    raw: &Value,
    region_code: &str,
    os: &str,
) -> (HashMap<String, Ec2OnDemandEntry>, Vec<InstanceTypeInfo>) {
    let mut prices: HashMap<String, Ec2OnDemandEntry> = HashMap::new();
    let mut types_map: HashMap<String, InstanceTypeInfo> = HashMap::new();

    let Some(regions_obj) = raw.get("regions").and_then(|v| v.as_object()) else {
        return (prices, Vec::new());
    };
    let Some(entries) = regions_obj.values().next().and_then(|v| v.as_object()) else {
        return (prices, Vec::new());
    };

    for v in entries.values() {
        let Some(itype) = v.get("Instance Type").and_then(|x| x.as_str()) else {
            continue;
        };
        let itype = itype.trim();
        if itype.is_empty() {
            continue;
        }
        // Only plain OS without paid pre-installed SQL/enterprise add-ons
        let pre_sw = v
            .get("Pre Installed S/W")
            .and_then(|x| x.as_str())
            .unwrap_or("NA");
        if !pre_sw.eq_ignore_ascii_case("NA") && !pre_sw.is_empty() {
            continue;
        }
        let hourly = v
            .get("price")
            .and_then(|x| x.as_str())
            .and_then(|s| s.parse::<f64>().ok())
            .unwrap_or(0.0);
        if hourly <= 0.0 {
            continue;
        }
        let monthly = (hourly * HOURS_PER_MONTH * 100.0).round() / 100.0;

        // If multiple entries exist for the same instance type, prefer the lower base On-Demand rate
        let should_update = match prices.get(itype) {
            None => true,
            Some(prev) => hourly < prev.hourly,
        };
        if should_update {
            prices.insert(itype.to_string(), Ec2OnDemandEntry { hourly, monthly });
        }

        types_map.entry(itype.to_string()).or_insert_with(|| {
            let vcpu = v
                .get("vCPU")
                .and_then(|x| x.as_str())
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(1);
            let memory_gib = v
                .get("Memory")
                .and_then(|x| x.as_str())
                .map(parse_memory_gib)
                .unwrap_or(1.0);
            let network = v
                .get("Network Performance")
                .and_then(|x| x.as_str())
                .unwrap_or("Standard")
                .to_string();
            InstanceTypeInfo {
                instance_type: itype.to_string(),
                vcpu,
                memory_gib: (memory_gib * 100.0).round() / 100.0,
                network,
                arch: infer_arch_for_instance_type(itype).to_string(),
            }
        });
    }

    let mut instance_types: Vec<InstanceTypeInfo> = types_map.into_values().collect();
    instance_types.sort_by(|a, b| a.instance_type.cmp(&b.instance_type));

    let _ = (region_code, os);
    (prices, instance_types)
}

fn parse_ebs_pricing_json(raw: &Value) -> HashMap<String, EbsStoragePrices> {
    let mut out = HashMap::new();
    let Some(regions_obj) = raw.get("regions").and_then(|v| v.as_object()) else {
        return out;
    };
    for (region_name, items) in regions_obj {
        let Some(map) = items.as_object() else {
            continue;
        };
        let mut p = EbsStoragePrices::default();
        let pick = |keys: &[&str]| -> Option<f64> {
            for k in keys {
                if let Some(val) = map
                    .get(*k)
                    .and_then(|x| x.get("price"))
                    .and_then(|x| x.as_str())
                    .and_then(|s| s.parse::<f64>().ok())
                {
                    if val > 0.0 {
                        return Some(val);
                    }
                }
            }
            None
        };
        if let Some(v) = pick(&["Storage General Purpose gp3 GB Mo"]) {
            p.gp3 = v;
            p.fallback_types.retain(|t| *t != "gp3");
        }
        if let Some(v) = pick(&[
            "Storage General Purpose gp2 GB Mo",
            "Storage General Purpose GB Mo",
        ]) {
            p.gp2 = v;
            p.fallback_types.retain(|t| *t != "gp2");
        }
        if let Some(v) = pick(&[
            "Storage Throughput Optimized HDD st1 GB Mo",
            "Storage Throughput Optimized HDD GB Mo",
        ]) {
            p.st1 = v;
            p.fallback_types.retain(|t| *t != "st1");
        }
        if let Some(v) = pick(&["Storage Cold HDD sc1 GB Mo", "Storage Cold HDD GB Mo"]) {
            p.sc1 = v;
            p.fallback_types.retain(|t| *t != "sc1");
        }
        if p.fallback_types.len() < 4 {
            out.insert(region_name.clone(), p);
        }
    }
    out
}

/// Fetches AWS official public EC2 On-Demand prices + instance specs for a region & OS
/// (`"linux"` or `"windows"`). Zero AWS IAM permissions required; cached 12 hours in memory.
pub async fn fetch_ec2_ondemand_pricing(
    proxy: &ProxyConfig,
    region_code: &str,
    os_family: &str,
    force: bool,
) -> Result<Arc<RegionalEc2Pricing>, AppError> {
    let region_code = region_code.trim();
    let os_norm = if os_family.eq_ignore_ascii_case("windows") {
        "Windows"
    } else {
        "Linux"
    };
    let os_key = if os_norm == "Windows" {
        "windows"
    } else {
        "linux"
    };
    let cache_key = format!("{region_code}|{os_key}");

    if !force {
        if let Some(cached) = EC2_PRICE_CACHE.get(&cache_key) {
            return Ok(cached);
        }
    }

    let calc_name = calc_region_name(region_code).ok_or_else(|| {
        AppError::bad_request(format!("暂不支持该区域的公开价格映射: {region_code}"))
    })?;
    let url = format!(
        "https://calculator.aws/pricing/2.0/meteredUnitMaps/ec2/USD/current/ec2-ondemand-without-sec-sel/{}/{}/index.json",
        encode_url_segment(calc_name),
        os_norm
    );

    let client = build_http_client(proxy, 20)?;
    let resp = client
        .get(&url)
        .send()
        .await
        .map_err(|e| AppError::internal(format!("拉取 AWS 官方公开价格表失败: {e}")))?;
    if !resp.status().is_success() {
        return Err(AppError::internal(format!(
            "AWS 官方公开价格表返回 HTTP {}",
            resp.status()
        )));
    }
    let raw: Value = resp
        .json()
        .await
        .map_err(|e| AppError::internal(format!("解析 AWS 官方公开价格表失败: {e}")))?;

    let (prices, instance_types) = parse_ec2_pricing_json(&raw, region_code, os_key);
    if prices.is_empty() {
        return Err(AppError::internal("AWS 官方公开价格表为空"));
    }

    let result = RegionalEc2Pricing {
        region: region_code.to_string(),
        os: os_key.to_string(),
        fetched_at: Utc::now().to_rfc3339(),
        prices,
        instance_types,
    };
    Ok(EC2_PRICE_CACHE.insert(cache_key, result))
}

/// Fetches AWS official public EBS per-GB/month prices (`gp3`, `gp2`, `st1`, `sc1`) for a region.
/// Zero IAM permissions required; cached 12 hours in memory. Falls back to US East baseline on error.
pub async fn fetch_ebs_pricing(proxy: &ProxyConfig, region_code: &str, force: bool) -> EbsStoragePrices {
    let Some(calc_name) = calc_region_name(region_code) else {
        return EbsStoragePrices::default();
    };

    if !force {
        if let Ok(guard) = ebs_cache().lock() {
            if let Some((ts, map)) = guard.as_ref() {
                if ts.elapsed() < CACHE_TTL {
                    return map.get(calc_name).cloned().unwrap_or_default();
                }
            }
        }
    }

    let url = "https://calculator.aws/pricing/2.0/meteredUnitMaps/ec2/USD/current/ebs.json";
    if let Ok(client) = build_http_client(proxy, 20) {
        if let Ok(resp) = client.get(url).send().await {
            if resp.status().is_success() {
                if let Ok(raw) = resp.json::<Value>().await {
                    let parsed = parse_ebs_pricing_json(&raw);
                    if !parsed.is_empty() {
                        let res = parsed.get(calc_name).cloned().unwrap_or_default();
                        if let Ok(mut guard) = ebs_cache().lock() {
                            *guard = Some((Instant::now(), parsed));
                        }
                        return res;
                    }
                }
            }
        }
    }

    EbsStoragePrices::default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn price_cache_shares_results_and_replaces_only_the_requested_sheet() {
        let cache = PriceCache::new(Duration::from_secs(600));
        let old = cache.insert("a|east".into(), json!({"price": 1}));
        let other = cache.insert("b|east".into(), json!({"price": 2}));
        assert!(Arc::ptr_eq(&old, &cache.get("a|east").unwrap()));
        let updated = cache.insert("a|east".into(), json!({"price": 3}));
        assert!(Arc::ptr_eq(&updated, &cache.get("a|east").unwrap()));
        assert!(Arc::ptr_eq(&other, &cache.get("b|east").unwrap()));
        assert_eq!(old["price"], 1);
        assert_eq!(Arc::strong_count(&old), 1);
    }

    #[test]
    fn expired_price_sheets_are_released_even_when_another_region_is_requested() {
        let cache = PriceCache::new(Duration::ZERO);
        let expired = Arc::downgrade(&cache.insert("east".into(), 1));
        assert!(cache.get("west").is_none());
        assert!(expired.upgrade().is_none());
        let expired = Arc::downgrade(&cache.insert("north".into(), 2));
        cache.insert("south".into(), 3);
        assert!(expired.upgrade().is_none());
        assert!(cache.get("south").is_none());
    }

    #[test]
    fn test_calc_region_mapping() {
        assert_eq!(calc_region_name("us-east-2"), Some("US East (Ohio)"));
        assert_eq!(
            calc_region_name("ap-southeast-1"),
            Some("Asia Pacific (Singapore)")
        );
        assert_eq!(calc_region_name("eu-west-1"), Some("EU (Ireland)"));
        assert_eq!(
            calc_region_name("sa-east-1"),
            Some("South America (Sao Paulo)")
        );
    }

    #[test]
    fn test_parse_ec2_and_ebs_pricing() {
        let sample_ec2 = json!({
            "regions": {
                "US East (Ohio)": {
                    "t4g micro US East Ohio Linux": {
                        "price": "0.0084000000",
                        "vCPU": "2",
                        "Instance Type": "t4g.micro",
                        "Memory": "1 GiB",
                        "Network Performance": "Up to 5 Gigabit",
                        "Pre Installed S/W": "NA"
                    },
                    "t9g micro US East Ohio Linux": {
                        "price": "0.0104200000",
                        "vCPU": "2",
                        "Instance Type": "t9g.micro",
                        "Memory": "1.0 GiB",
                        "Network Performance": "Up to 7.5 Gigabit",
                        "Pre Installed S/W": "NA"
                    },
                    "t3 micro SQL": {
                        "price": "0.5000000000",
                        "vCPU": "2",
                        "Instance Type": "t3.micro",
                        "Memory": "1 GiB",
                        "Pre Installed S/W": "SQL Std"
                    }
                }
            }
        });
        let (prices, types) = parse_ec2_pricing_json(&sample_ec2, "us-east-2", "linux");
        assert_eq!(prices.len(), 2);
        assert!((prices["t4g.micro"].monthly - 6.13).abs() < 0.02);
        assert!((prices["t9g.micro"].monthly - 7.61).abs() < 0.02);
        assert!(!prices.contains_key("t3.micro"));
        assert_eq!(types.len(), 2);
        assert_eq!(types[0].arch, "arm64");

        let sample_ebs = json!({
            "regions": {
                "Asia Pacific (Singapore)": {
                    "Storage General Purpose gp3 GB Mo": { "price": "0.0960000000" },
                    "Storage Throughput Optimized HDD st1 GB Mo": { "price": "0.0540000000" },
                    "Storage Cold HDD sc1 GB Mo": { "price": "0.0180000000" }
                }
            }
        });
        let ebs_map = parse_ebs_pricing_json(&sample_ebs);
        let sg = &ebs_map["Asia Pacific (Singapore)"];
        assert_eq!(sg.fallback_types, ["gp2"]);
        assert!((sg.gp3 - 0.096).abs() < 1e-6);
        assert!((sg.st1 - 0.054).abs() < 1e-6);
        assert!((sg.sc1 - 0.018).abs() < 1e-6);
    }
}
