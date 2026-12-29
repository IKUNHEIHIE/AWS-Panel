use super::{client::ARM, *};
use chrono::{NaiveDate, Utc};
use std::collections::{BTreeMap, HashSet};

#[derive(Default)]
struct Usage {
    totals: BTreeMap<(&'static str, String, String), f64>,
    from: Option<NaiveDate>,
    through: Option<NaiveDate>,
    skipped: usize,
}

impl Usage {
    fn add(&mut self, p: &Value, today: NaiveDate) -> Option<()> {
        let date = p["date"].as_str().or_else(|| p["usageStart"].as_str())?;
        let day = NaiveDate::parse_from_str(date.get(..10)?, "%Y-%m-%d").ok()?;
        if day > today || day.format("%Y-%m").to_string() != today.format("%Y-%m").to_string() {
            return Some(());
        }
        self.from = Some(self.from.unwrap_or(day).min(day));
        self.through = Some(self.through.unwrap_or(day).max(day));
        let details = &p["meterDetails"];
        let meter = p["meterName"]
            .as_str()
            .or_else(|| details["meterName"].as_str())?
            .trim();
        let lower = meter.to_ascii_lowercase();
        if !lower.ends_with("- free") {
            return Some(());
        }
        let category = p["meterCategory"]
            .as_str()
            .or_else(|| details["meterCategory"].as_str())
            .unwrap_or_default();
        let kind = if lower.contains("disk") {
            "disk"
        } else if category.eq_ignore_ascii_case("Virtual Machines")
            || (category.is_empty()
                && lower.starts_with('b')
                && lower.as_bytes().get(1).is_some_and(u8::is_ascii_digit))
        {
            "vm"
        } else {
            return Some(());
        };
        let unit = p["unitOfMeasure"]
            .as_str()
            .or_else(|| details["unitOfMeasure"].as_str())
            .filter(|v| !v.trim().is_empty())?;
        let quantity = p["quantity"]
            .as_f64()
            .or_else(|| p["usageQuantity"].as_f64())?;
        *self
            .totals
            .entry((kind, meter.to_owned(), unit.to_owned()))
            .or_default() += quantity;
        Some(())
    }
}

async fn collect(client: &Azure, sub: &str, today: NaiveDate) -> Result<Value, AppError> {
    // Consumption can return a billing period crossing UTC months. Keep only posted usage in this month.
    let path = format!("/subscriptions/{sub}/providers/Microsoft.Consumption/usageDetails");
    let mut url = format!("{path}?api-version=2024-08-01&$top=1000");
    let mut seen = HashSet::new();
    let mut usage = Usage::default();
    loop {
        if seen.len() >= 100 || !seen.insert(url.clone()) {
            return Err(AppError::internal("Azure 用量分页异常或超出限制"));
        }
        let page = client.get(&url).await?;
        for entry in page["value"]
            .as_array()
            .ok_or_else(|| AppError::internal("Azure 用量列表格式异常"))?
        {
            if usage.add(&entry["properties"], today).is_none() {
                usage.skipped += 1;
            }
        }
        if page["nextLink"].is_null() || page["nextLink"] == "" {
            break;
        }
        let invalid = || AppError::internal("Azure 用量分页地址不匹配");
        let link = page["nextLink"]
            .as_str()
            .and_then(|s| s.strip_prefix(ARM))
            .ok_or_else(invalid)?;
        if !link
            .split('?')
            .next()
            .is_some_and(|p| p.eq_ignore_ascii_case(&path))
        {
            return Err(invalid());
        }
        url = link.to_owned();
    }
    let rows: Vec<_> = usage
        .totals
        .into_iter()
        .map(|((kind, meter, unit), quantity)| {
            json!({"kind":kind,"meter":meter,"unit":unit,"quantity":quantity})
        })
        .collect();
    Ok(
        json!({"month":today.format("%Y-%m").to_string(),"from":usage.from,"through":usage.through,"skipped":usage.skipped,"rows":rows}),
    )
}

pub(super) async fn query(State(state): State<AppState>, Json(scope): Json<Scope>) -> Response {
    let client = scope.connect(&state).await?;
    let data = tokio::time::timeout(
        std::time::Duration::from_secs(105),
        collect(&client, &scope.subscription, Utc::now().date_naive()),
    )
    .await
    .map_err(|_| AppError::internal("Azure 用量查询超时"))??;
    Ok(Json(data))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn only_explicit_free_meters_in_month_grouped_by_unit() {
        let c = Azure::scripted(|method, url, _| {
            assert_eq!(method, reqwest::Method::GET);
            if url.ends_with("page=2") {
                return Ok(json!({"value":[
                    {"properties":{"usageStart":"2026-05-06","meterDetails":{"meterName":"P6 LRS Disk - Free","unitOfMeasure":"1/Month"},"usageQuantity":0.5}},
                    {"properties":{"date":"2026-05-01","meterName":"B2ats v2 - Free","quantity":2,"unitOfMeasure":"1 Hour"}},
                    {"properties":{"date":"2026-05-02","meterName":"B2ats v2 - Free","quantity":0.1,"unitOfMeasure":"1 Day"}}
                ]}));
            }
            Ok(json!({"value":[
                {"properties":{"date":"2026-05-02T00:00:00Z","meterCategory":"Virtual Machines","meterName":"B2ats v2 - Free","quantity":3,"unitOfMeasure":"1 Hour"}},
                {"properties":{"date":"2026-05-03","meterName":"B2ats v2","costInBillingCurrency":0,"quantity":20,"unitOfMeasure":"1 Hour"}},
                {"properties":{"date":"2026-04-30","meterName":"B2ats v2 - Free","quantity":5,"unitOfMeasure":"1 Hour"}},
                {"properties":{"date":"2026-05-30","meterName":"B2ats v2 - Free","quantity":5,"unitOfMeasure":"1 Hour"}},
                {"properties":{"date":"2026-05-03","meterName":"P6 LRS Disk - Free"}}
            ],"nextLink":format!("{ARM}/subscriptions/sub/providers/Microsoft.Consumption/usageDetails?page=2")}))
        });
        let data = collect(&c, "sub", NaiveDate::from_ymd_opt(2026, 5, 8).unwrap())
            .await
            .unwrap();
        assert_eq!(data["rows"].as_array().unwrap().len(), 3);
        assert_eq!(data["rows"][0]["quantity"], 0.5);
        assert_eq!(data["rows"][2]["quantity"], 5.0);
        assert_eq!(data["through"], "2026-05-06");
        assert_eq!(data["skipped"], 1);
    }
    #[tokio::test]
    async fn rejects_out_of_scope_or_cyclic_pagination() {
        for sub in ["other", "sub"] {
            let c = Azure::scripted(move |_, _, _| {
                Ok(
                    json!({"value":[],"nextLink":format!("{ARM}/subscriptions/{sub}/providers/Microsoft.Consumption/usageDetails?page=2")}),
                )
            });
            assert!(collect(&c, "sub", Utc::now().date_naive()).await.is_err());
        }
    }
}
