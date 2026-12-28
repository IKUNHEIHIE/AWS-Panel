use super::*;
use std::{
    collections::HashMap,
    sync::{Arc, LazyLock, Mutex},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

#[derive(Clone, Copy, Hash, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum Kind {
    Compute,
    Disk,
    Ip,
}

#[derive(Deserialize)]
pub(super) struct Query {
    #[serde(flatten)]
    scope: Scope,
    region: String,
    kind: Kind,
}

// Only public USD price sheets, never credentials, ARM responses or VM identities.
type Key = (String, Kind, Option<String>);
type Sheet = (Instant, Arc<OnceCell<Value>>);
static CACHE: LazyLock<Mutex<HashMap<Key, Sheet>>> = LazyLock::new(Default::default);
const MAX_AGE: Duration = Duration::from_secs(3600);

fn cached(key: Key) -> Arc<OnceCell<Value>> {
    let mut cache = CACHE.lock().unwrap();
    cache.retain(|_, (time, _)| time.elapsed() < MAX_AGE);
    if cache.len() >= 192 && !cache.contains_key(&key) {
        if let Some(old) = cache
            .iter()
            .min_by_key(|(_, v)| v.0)
            .map(|(k, _)| k.clone())
        {
            cache.remove(&old);
        }
    }
    cache
        .entry(key)
        .or_insert_with(|| (Instant::now(), Arc::new(OnceCell::new())))
        .1
        .clone()
}

pub(super) async fn prices(State(state): State<AppState>, Json(input): Json<Query>) -> Response {
    region(&input.region)?;
    let proxy = input.scope.resolve(&state)?.account.proxy_id;
    let sheet = cached((input.region.clone(), input.kind, proxy.clone()));
    let rates = sheet
        .get_or_try_init(|| async {
            let http = Azure::http_client(&state.store, proxy.as_deref())?;
            tokio::time::timeout(
                Duration::from_secs(70),
                fetch(&http, &input.region, input.kind),
            )
            .await
            .map_err(|_| AppError::internal("Azure 零售价查询超时"))?
        })
        .await?;
    Ok(Json(rates.clone()))
}

// These keys match the public IP retail meters. IPv6 has no address charge.
pub(super) fn ip_meter(v: &Value) -> Option<&'static str> {
    let p = &v["properties"];
    if !p["publicIPPrefix"].is_null() {
        return None;
    }
    match (
        p["publicIPAddressVersion"].as_str()?,
        v["sku"]["name"].as_str()?,
        p["publicIPAllocationMethod"].as_str()?,
    ) {
        ("IPv6", _, _) => Some("IPv6"),
        ("IPv4", "Standard", "Static") if v["sku"]["tier"] == "Global" => {
            Some("Global IPv4 Static Public IP")
        }
        ("IPv4", "Standard", "Static") => Some("Standard IPv4 Static Public IP"),
        ("IPv4", "Basic", "Static") => Some("Basic IPv4 Static Public IP"),
        ("IPv4", "Basic", "Dynamic") => Some("Basic IPv4 Dynamic Public IP"),
        _ => None,
    }
}

fn rate(item: &Value, region: &str, kind: Kind) -> Option<(String, f64)> {
    let price = item["retailPrice"].as_f64()?;
    if item["currencyCode"] != "USD"
        || item["type"] != "Consumption"
        || item["armRegionName"] != region
        || price < 0.0
        || item["tierMinimumUnits"].as_f64().unwrap_or(0.0) != 0.0
    {
        return None;
    }
    let sku = item["skuName"].as_str()?;
    let product = item["productName"].as_str()?;
    let meter = item["meterName"].as_str()?;
    let unit = item["unitOfMeasure"].as_str()?;
    let key = match kind {
        Kind::Compute => {
            if unit != "1 Hour"
                || !product.starts_with("Virtual Machines ")
                || sku.contains("Low Priority")
                || meter.contains("Low Priority")
            {
                return None;
            }
            let name = item["armSkuName"].as_str()?;
            if name.is_empty() || sku.ends_with(" Spot") != meter.ends_with(" Spot") {
                return None;
            }
            let os = if product.contains("Windows") {
                "Windows"
            } else {
                "Linux"
            };
            let mode = if sku.ends_with(" Spot") {
                "spot"
            } else {
                "regular"
            };
            format!("{os}:{mode}:{name}")
        }
        Kind::Disk => {
            let series = match product {
                "Premium SSD Managed Disks" => "P",
                "Standard SSD Managed Disks" => "E",
                "Standard HDD Managed Disks" => "S",
                _ => return None,
            };
            if unit != "1/Month" || !sku.starts_with(series) || meter != format!("{sku} Disk") {
                return None;
            }
            sku.to_owned()
        }
        Kind::Ip => {
            if product != "IP Addresses" || unit != "1 Hour" || !meter.ends_with(" Public IP") {
                return None;
            }
            meter.to_owned()
        }
    };
    Some((key, price))
}

fn next_url(next: &str) -> Result<reqwest::Url, AppError> {
    reqwest::Url::parse(next)
        .ok()
        .filter(|u| {
            u.scheme() == "https"
                && u.host_str() == Some("prices.azure.com")
                && u.port_or_known_default() == Some(443)
                && u.path() == "/api/retail/prices"
                && u.username().is_empty()
                && u.password().is_none()
        })
        .ok_or_else(|| AppError::internal("Azure 零售价分页地址无效"))
}

async fn fetch(http: &reqwest::Client, region: &str, kind: Kind) -> Result<Value, AppError> {
    let filter = match kind {
        Kind::Compute => {
            "serviceName eq 'Virtual Machines' and contains(productName, 'Virtual Machines')"
        }
        Kind::Disk => "serviceName eq 'Storage' and contains(productName, 'Managed Disks')",
        Kind::Ip => "productName eq 'IP Addresses'",
    };
    let filter = format!("armRegionName eq '{region}' and priceType eq 'Consumption' and {filter}");
    let mut request = http
        .get("https://prices.azure.com/api/retail/prices")
        .query(&[
            ("api-version", "2023-01-01-preview"),
            ("$filter", filter.as_str()),
        ]);
    let mut rates = HashMap::new();
    let failed = |_: reqwest::Error| AppError::internal("无法获取 Azure 零售价");
    for _ in 0..24 {
        let page = request
            .send()
            .await
            .map_err(failed)?
            .error_for_status()
            .map_err(failed)?
            .json::<Value>()
            .await
            .map_err(failed)?;
        let items = page["Items"]
            .as_array()
            .ok_or_else(|| AppError::internal("Azure 零售价格式无效"))?;
        for item in items {
            if let Some((key, price)) = rate(item, region, kind) {
                rates.insert(key, price);
            }
        }
        match page["NextPageLink"].as_str().filter(|s| !s.is_empty()) {
            Some(next) => request = http.get(next_url(next)?),
            None => return Ok(json!(rates)),
        }
    }
    Err(AppError::internal("Azure 零售价分页超出限制"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn meters_do_not_mix_spot_windows_disk_mount_or_ip_prefix() {
        let mut row = json!({"type":"Consumption","currencyCode":"USD","armRegionName":"eastus","productName":"Virtual Machines Basv2 Series",
        "skuName":"B2ats v2 Spot","meterName":"B2ats v2 Spot","armSkuName":"Standard_B2ats_v2","unitOfMeasure":"1 Hour","retailPrice":0.009});
        let key = |v: &Value, k: Kind| rate(v, "eastus", k).map(|r| r.0);
        assert_eq!(
            key(&row, Kind::Compute).unwrap(),
            "Linux:spot:Standard_B2ats_v2"
        );
        row["productName"] = json!("Virtual Machines Basv2 Series Windows");
        assert_eq!(
            key(&row, Kind::Compute).unwrap(),
            "Windows:spot:Standard_B2ats_v2"
        );
        row["skuName"] = json!("B2ats v2 Low Priority");
        assert!(key(&row, Kind::Compute).is_none());
        row["productName"] = json!("Public IP Prefix");
        row["meterName"] = json!("Standard IPv4 Static Public IP");
        assert!(key(&row, Kind::Ip).is_none());
        row["productName"] = json!("IP Addresses");
        assert_eq!(
            key(&row, Kind::Ip).unwrap(),
            "Standard IPv4 Static Public IP"
        );
        row["unitOfMeasure"] = json!("1/Month");
        row["productName"] = json!("Premium SSD Managed Disks");
        row["skuName"] = json!("P6 LRS");
        row["meterName"] = json!("P6 LRS Disk Mount");
        assert!(key(&row, Kind::Disk).is_none());
        row["meterName"] = json!("P6 LRS Disk");
        assert_eq!(key(&row, Kind::Disk).unwrap(), "P6 LRS");
        assert!(rate(&row, "westus", Kind::Disk).is_none());
        assert!(next_url("https://prices.azure.com:443/api/retail/prices?$skip=1000").is_ok());
        assert!(next_url("https://prices.azure.com.other.test/api/retail/prices").is_err());
    }

    #[tokio::test]
    #[ignore = "Reads public prices only"]
    async fn live_retail_sheet() {
        let http = reqwest::Client::new();
        let (vm, disk, ip) = tokio::join!(
            fetch(&http, "japaneast", Kind::Compute),
            fetch(&http, "japaneast", Kind::Disk),
            fetch(&http, "japaneast", Kind::Ip)
        );
        let vm = vm.unwrap();
        let disk = disk.unwrap();
        let ip = ip.unwrap();
        for (sheet, key) in [
            (&vm, "Linux:regular:Standard_B2ats_v2"),
            (&vm, "Linux:spot:Standard_B2ats_v2"),
            (&disk, "P6 LRS"),
            (&ip, "Standard IPv4 Static Public IP"),
        ] {
            println!(
                "{} rates, {} = {}",
                sheet.as_object().unwrap().len(),
                key,
                sheet[key]
            );
            assert!(sheet[key].is_number());
        }
    }
}
