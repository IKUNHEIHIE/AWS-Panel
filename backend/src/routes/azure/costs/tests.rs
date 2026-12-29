use super::*;
use reqwest::Method;

fn now() -> DateTime<Utc> {
    "2026-03-15T12:00:00Z".parse().unwrap()
}
fn month() -> NaiveDate {
    now().date_naive().with_day(1).unwrap()
}
fn properties() -> Value {
    json!({"subscriptionBillingType":"Free","billingProfileSpendingLimit":"On",
        "billingProfileSpendingLimitDetails":[{"type":"AzureForStudents","status":"Active",
            "currency":"USD","amount":50.0,"startDate":"2026-02-11T12:00:00.1234567Z","endDate":"2027-02-10T12:00:00Z"}]})
}
fn data(rows: Value) -> Value {
    json!({"properties":{"columns":[{"name":"Meter"},{"name":"Currency"},{"name":"UsageDate"},
        {"name":"ServiceName"},{"name":"PreTaxCost"}],"rows":rows}})
}

#[tokio::test]
async fn one_paginated_query_covers_the_grant_but_only_returns_monthly_rows() {
    let client = Azure::scripted(|method, url, body| {
        if method == Method::GET {
            return if url.contains("billingProperty") {
                Ok(json!({"properties": properties()}))
            } else {
                Ok(
                    json!({"promotions":[{"category":"freetier","endDateTime":"2027-02-11T00:00:00Z"}]}),
                )
            };
        }
        assert_eq!(method, Method::POST);
        let body = body.unwrap();
        assert_eq!(body["type"], "ActualCost");
        assert_eq!(body["timePeriod"]["from"], "2026-02-11T00:00:00Z");
        assert_eq!(body["timePeriod"]["to"], "2026-03-15T23:59:59Z");
        assert_eq!(body["dataset"]["grouping"][1]["name"], "Meter");
        if url.ends_with("page=2") {
            Ok(data(json!([
                ["SSD", "USD", "20260314", "Storage", 0],
                ["IPv4", "USD", 20260312, "Network", 1.000019]
            ])))
        } else {
            let mut page = data(json!([["DB", "USD", 20260218, "Database", 41.222246]]));
            page["properties"]["nextLink"] = json!(format!("{ARM}{}?page=2", cost_path("sample")));
            Ok(page)
        }
    });
    let Json(result) = report(&client, "sample", month(), false, now())
        .await
        .unwrap();
    assert_eq!(result["kind"], "student");
    assert_eq!(result["rows"].as_array().unwrap().len(), 2);
    assert_eq!(result["grant"]["through"], "2026-03-14");
    assert_eq!(result["grant"]["end"], "2027-02-10T12:00:00Z");
    assert!(result["free_tier_end"]
        .as_str()
        .unwrap()
        .starts_with("2027-02-11"));
    assert!((result["grant"]["remaining"].as_f64().unwrap() - 7.777735).abs() < 1e-9);
}

#[tokio::test]
async fn paid_or_inaccessible_billing_does_not_block_monthly_costs_or_imply_credit() {
    for denied in [true, false] {
        let client = Azure::scripted(move |method, url, body| {
            if method == Method::GET {
                if denied || !url.contains("billingProperty") {
                    return Err(AppError::bad_request("denied"));
                }
                let mut props = properties();
                props["subscriptionBillingType"] = json!("Paid");
                props["billingProfileSpendingLimitDetails"][0]["status"] = json!("LimitRemoved");
                return Ok(json!({"properties":props}));
            }
            assert_eq!(body.unwrap()["timeframe"], "MonthToDate");
            Ok(data(json!([[null, "EUR", 20260310, "IP", 0.11]])))
        });
        let Json(v) = report(&client, "sample", month(), false, now())
            .await
            .unwrap();
        assert!(v["grant"].is_null());
        assert_eq!(v["kind"], if denied { Value::Null } else { json!("paid") });
        assert_eq!(v["rows"][0]["cost"], 0.11);
        assert_eq!(v["subscription_unavailable"], true);
    }
}

#[test]
fn missing_rows_currency_changes_and_invalid_credit_periods_never_produce_fake_balances() {
    let mut props = properties();
    assert!(grant_for(&props, Kind::Paid, now()).is_none());
    for (currency, expected) in [("USD", Some(0.0)), ("EUR", None)] {
        let mut grant = grant_for(&props, Kind::Student, now()).unwrap();
        grant.estimate(&[Row {
            date: month(),
            cost: 55.0,
            currency: currency.into(),
            category: String::new(),
            item: String::new(),
        }]);
        assert_eq!(grant.remaining, expected);
    }
    let mut grant = grant_for(&props, Kind::Student, now()).unwrap();
    grant.estimate(&[]);
    assert!(grant.remaining.is_none());
    props["billingProfileSpendingLimitDetails"][0]["endDate"] = json!("2026-03-15T11:00:00Z");
    assert!(grant_for(&props, Kind::Student, now()).is_none());
    let mut props = properties();
    let details = props["billingProfileSpendingLimitDetails"]
        .as_array_mut()
        .unwrap();
    details.push(details[0].clone());
    assert!(grant_for(&props, Kind::Student, now()).is_none());
}

#[tokio::test]
async fn unsupported_full_period_can_only_fall_back_to_a_month_without_an_estimate() {
    let client = Azure::scripted(|method, _, body| {
        if method == Method::GET {
            return Ok(json!({"properties":properties()}));
        }
        if body.unwrap()["timeframe"] == "Custom" {
            return Err(AppError::bad_request("range unsupported"));
        }
        Ok(data(json!([["IP", "USD", 20260311, "Network", 2.5]])))
    });
    let Json(result) = report(&client, "sample", month(), false, now())
        .await
        .unwrap();
    assert_eq!(result["rows"][0]["cost"], 2.5);
    assert_eq!(result["grant"]["issue"], "range");
    assert!(result["grant"]["remaining"].is_null());
}

#[tokio::test]
async fn malformed_costs_and_untrusted_or_looping_pages_fail_closed() {
    for next in ["https://example.org/query?skip=1", "https://management.azure.com/subscriptions/wrong/providers/Microsoft.CostManagement/query?t=1",
        "https://management.azure.com/subscriptions/sample/providers/Microsoft.CostManagement/query?api-version=2025-03-01"] {
        let client=Azure::scripted(move |_,_,_|{
            let mut page=data(json!([["IPv4","USD",20260301,"Network",1.5]]));
            page["properties"]["nextLink"]=json!(next);
            Ok(page)
        });
        assert!(fetch(&client,&cost_path("sample"),month(),now().date_naive(),true,false).await.is_err());
    }
    for row in [
        json!(["Disk", "USD", 20260314, "Storage", null]),
        json!(["Disk", "EUR", 20260231, "Storage", 3.5]),
        json!([]),
    ] {
        assert!(parse_rows(
            &data(json!([row]))["properties"],
            ["ServiceName", "Meter"],
            month(),
            now().date_naive(),
            &mut vec![]
        )
        .is_err());
    }
}

#[tokio::test]
async fn resource_history_uses_only_a_bounded_utc_month() {
    for bad in ["2026-3", "2026-04", "2025-02", "2026-13", ""] {
        assert!(month_start(bad, now().date_naive()).is_err());
    }
    let client = Azure::scripted(|method, _, body| {
        assert_eq!(method, Method::POST);
        let body = body.unwrap();
        assert_eq!(body["timePeriod"]["to"], "2026-02-28T23:59:59Z");
        assert_eq!(body["dataset"]["grouping"][0]["name"], "ResourceLocation");
        assert_eq!(body["dataset"]["grouping"][1]["name"], "ResourceId");
        Ok(json!({"properties":{"rows":[]}}))
    });
    let Json(v) = report(&client, "sample", month() - Months::new(1), true, now())
        .await
        .unwrap();
    assert_eq!(v["rows"], json!([]));
    assert!(v["grant"].is_null());
}

#[test]
fn limits_use_longest_retry_header_for_this_subscription_only() {
    let mut headers = HeaderMap::new();
    headers.insert("retry-after", "3".parse().unwrap());
    headers.insert(
        "x-ms-ratelimit-microsoft.costmanagement-qpu-retry-after",
        "15".parse().unwrap(),
    );
    let path = cost_path("throttled-test");
    let err = throttled(&format!("{ARM}{path}?test"), &headers);
    assert_eq!(err.status, 429);
    assert!(err.message.contains("15"));
    assert!(check_retry(&path).is_err());
    assert!(check_retry(&cost_path("other")).is_ok());
}
