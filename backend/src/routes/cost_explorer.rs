use crate::aws_sigv4::xml_descendant_text;
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use chrono::{DateTime, Datelike, Duration, Utc};
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
pub struct CostQueryReq {
    pub start: Option<String>,
    pub end: Option<String>,
    #[serde(default = "default_granularity")]
    pub granularity: String, // "MONTHLY" | "DAILY"
    #[serde(default)]
    pub group_by_service: bool,
}

fn default_granularity() -> String {
    "MONTHLY".into()
}

// Never report page one as the total or issue additional billable requests automatically.
fn complete_cost_page(res: &Value) -> Result<(), AppError> {
    if res.get("NextPageToken").and_then(Value::as_str).is_some_and(|s| !s.is_empty()) {
        return Err(AppError::bad_request(
            "账单结果超过一页，未自动追加付费请求。请缩短日期范围或关闭按服务拆账。"
        ));
    }
    if !res["ResultsByTime"].is_array() {
        return Err(AppError::internal("账单响应缺少时间明细"));
    }
    Ok(())
}

#[test]
fn billing_rejects_partial_or_invalid_pages() {
    assert!(complete_cost_page(&json!({"ResultsByTime": [], "NextPageToken": "more"})).is_err());
    assert!(complete_cost_page(&json!({})).is_err());
    assert!(complete_cost_page(&json!({"ResultsByTime": []})).is_ok());
}

pub async fn query_cost(
    State(state): State<AppState>,
    Json(req): Json<CostQueryReq>,
) -> Result<Json<Value>, AppError> {
    let (_, client) = state.aws_client()?;
    let now = Utc::now().date_naive();
    let default_start = now
        .with_day(1)
        .unwrap_or(now)
        .format("%Y-%m-%d")
        .to_string();
    let default_end = (now + Duration::days(1)).format("%Y-%m-%d").to_string();

    let start = req
        .start
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(default_start);
    let end = req
        .end
        .filter(|s| !s.trim().is_empty())
        .unwrap_or(default_end);
    let granularity = match req.granularity.to_uppercase().as_str() {
        "DAILY" => "DAILY",
        _ => "MONTHLY",
    };

    let mut payload = json!({
        "TimePeriod": { "Start": start, "End": end },
        "Granularity": granularity,
        "Metrics": ["UnblendedCost"]
    });
    if req.group_by_service {
        payload["GroupBy"] = json!([{ "Type": "DIMENSION", "Key": "SERVICE" }]);
    }

    let res = client
        .json_rpc(
            "ce",
            "us-east-1",
            "ce.us-east-1.amazonaws.com",
            "AWSInsightsIndexService.GetCostAndUsage",
            payload,
            "application/x-amz-json-1.1",
        )
        .await?;

    complete_cost_page(&res)?;
    let mut rows = Vec::new();
    let mut service_totals: std::collections::HashMap<String, f64> = std::collections::HashMap::new();
    let mut total: f64 = 0.0;
    let mut unit_name = "USD".to_string();

    if let Some(arr) = res.get("ResultsByTime").and_then(|x| x.as_array()) {
        for item in arr {
            let s = item
                .pointer("/TimePeriod/Start")
                .and_then(|x| x.as_str())
                .unwrap_or("");
            let e = item
                .pointer("/TimePeriod/End")
                .and_then(|x| x.as_str())
                .unwrap_or("");

            if req.group_by_service {
                let mut period_sum: f64 = 0.0;
                if let Some(groups) = item.get("Groups").and_then(|x| x.as_array()) {
                    for g in groups {
                        let svc = g
                            .pointer("/Keys/0")
                            .and_then(|x| x.as_str())
                            .unwrap_or("Other")
                            .to_string();
                        let amt_str = g
                            .pointer("/Metrics/UnblendedCost/Amount")
                            .and_then(|x| x.as_str())
                            .unwrap_or("0");
                        let u = g
                            .pointer("/Metrics/UnblendedCost/Unit")
                            .and_then(|x| x.as_str())
                            .unwrap_or("USD");
                        let amt = amt_str.parse::<f64>().unwrap_or(0.0);
                        unit_name = u.to_string();
                        period_sum += amt;
                        *service_totals.entry(svc).or_insert(0.0) += amt;
                    }
                }
                total += period_sum;
                rows.push(json!({
                    "start": s,
                    "end": e,
                    "amount": format!("{:.4}", period_sum),
                    "amount_num": period_sum,
                    "unit": unit_name,
                }));
            } else {
                let amt_str = item
                    .pointer("/Total/UnblendedCost/Amount")
                    .and_then(|x| x.as_str())
                    .unwrap_or("0");
                let u = item
                    .pointer("/Total/UnblendedCost/Unit")
                    .and_then(|x| x.as_str())
                    .unwrap_or("USD");
                let amt = amt_str.parse::<f64>().unwrap_or(0.0);
                total += amt;
                unit_name = u.to_string();
                rows.push(json!({
                    "start": s,
                    "end": e,
                    "amount": format!("{:.4}", amt),
                    "amount_num": amt,
                    "unit": u,
                }));
            }
        }
    }

    let mut services: Vec<(String, f64)> = service_totals.into_iter().collect();
    services.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    let services_json: Vec<Value> = services
        .into_iter()
        .map(|(svc, amt)| {
            let pct = if total.abs() > 1e-9 {
                ((amt / total) * 1000.0).round() / 10.0
            } else {
                0.0
            };
            json!({
                "service": svc,
                "amount": format!("{:.4}", amt),
                "amount_num": amt,
                "unit": unit_name,
                "pct": pct,
            })
        })
        .collect();

    Ok(Json(json!({
        "start": start,
        "end": end,
        "granularity": granularity,
        "group_by_service": req.group_by_service,
        "total": format!("{:.4}", total),
        "unit": unit_name,
        "rows": rows,
        "services": services_json,
    })))
}

#[derive(Deserialize, Default)]
pub struct CreditsQueryReq {
    #[serde(default)]
    pub lang: Option<String>,
}

fn parse_money(v: Option<&Value>) -> (f64, String) {
    let amt = v
        .and_then(|m| m.get("currencyAmount"))
        .and_then(|x| {
            x.as_str()
                .and_then(|s| s.parse::<f64>().ok())
                .or_else(|| x.as_f64())
        })
        .unwrap_or(0.0);
    let code = v
        .and_then(|m| m.get("currencyCode"))
        .and_then(|x| x.as_str())
        .unwrap_or("USD")
        .to_string();
    (amt, code)
}

fn epoch_to_date(val: Option<&Value>) -> Option<(DateTime<Utc>, String)> {
    let secs = val.and_then(|x| x.as_f64().map(|f| f as i64).or_else(|| x.as_i64()))?;
    let dt = DateTime::from_timestamp(secs, 0)?;
    Some((dt, dt.format("%Y-%m-%d").to_string()))
}

pub async fn get_credits(
    State(state): State<AppState>,
    body: Option<Json<CreditsQueryReq>>,
) -> Result<Json<Value>, AppError> {
    let (acc_key_id, client) = state.aws_client()?;
    let lang_code = match body.and_then(|b| b.0.lang).as_deref() {
        Some("en") => "en-US",
        _ => "zh-CN",
    };

    // Resolve 12-digit AWS account ID via STS (free & fast)
    let sts_xml = client
        .query_xml(
            "sts",
            "us-east-1",
            "sts.amazonaws.com",
            "2011-06-15",
            "GetCallerIdentity",
            &[],
        )
        .await?;
    let sts_doc = roxmltree::Document::parse(&sts_xml)
        .map_err(|e| AppError::internal(format!("parse STS response: {e}")))?;
    let account_id = xml_descendant_text(sts_doc.root_element(), "Account")
        .ok_or_else(|| AppError::internal("无法获取 AWS Account ID"))?;
    if let Some(arn) = xml_descendant_text(sts_doc.root_element(), "Arn") {
        state
            .store
            .update_account_identity(&acc_key_id, account_id.clone(), arn);
    }

    let now = Utc::now();
    let now_ts = now.timestamp();
    // Billing GetCredits requires startDate within past 1 year
    let start_ts = (now - Duration::days(360)).timestamp();

    let (credits_res, plan_res, activities_res) = tokio::join!(
        client.json_rpc(
            "billing",
            "us-east-1",
            "billing.us-east-1.api.aws",
            "AWSBilling.GetCredits",
            json!({
                "accountId": account_id,
                "startDate": start_ts,
                "endDate": now_ts,
            }),
            "application/x-amz-json-1.0",
        ),
        client.json_rpc(
            "freetier",
            "us-east-1",
            "freetier.us-east-1.api.aws",
            "AWSFreeTierService.GetAccountPlanState",
            json!({}),
            "application/x-amz-json-1.0",
        ),
        client.json_rpc(
            "freetier",
            "us-east-1",
            "freetier.us-east-1.api.aws",
            "AWSFreeTierService.ListAccountActivities",
            json!({ "maxResults": 50, "languageCode": lang_code }),
            "application/x-amz-json-1.0",
        )
    );

    let mut credits_out = Vec::new();
    let mut total_initial: f64 = 0.0;
    let mut total_remaining: f64 = 0.0;
    let mut total_estimated: f64 = 0.0;
    let mut currency = "USD".to_string();
    let mut active_count: usize = 0;
    let mut earliest_exp_dt: Option<DateTime<Utc>> = None;

    let credits_error: Option<String> = match credits_res {
        Ok(v) => {
            if let Some(arr) = v.get("credits").and_then(|x| x.as_array()) {
                for c in arr {
                    let status = c
                        .get("creditStatus")
                        .and_then(|x| x.as_str())
                        .unwrap_or("UNKNOWN")
                        .to_string();
                    let (init_amt, cur) = parse_money(c.get("initialAmount"));
                    let (rem_amt, _) = parse_money(c.get("remainingAmount"));
                    let (est_amt, _) = parse_money(c.get("estimatedAmount"));
                    let (avail_amt, _) = parse_money(c.get("availableAmount"));
                    let effective_rem = if est_amt > 0.0 || rem_amt == 0.0 {
                        est_amt
                    } else {
                        rem_amt
                    };
                    let used_amt = (init_amt - effective_rem).max(0.0);

                    let start_date = epoch_to_date(c.get("startDate"))
                        .map(|(_, s)| s)
                        .unwrap_or_default();
                    let (end_dt, end_date) = match epoch_to_date(c.get("endDate")) {
                        Some((dt, s)) => (Some(dt), s),
                        None => (None, String::new()),
                    };
                    let days_remaining = end_dt.map(|dt| (dt - now).num_days());

                    let is_active = status.eq_ignore_ascii_case("ENABLED")
                        || status.eq_ignore_ascii_case("ACTIVE");
                    if is_active {
                        active_count += 1;
                        total_initial += init_amt;
                        total_remaining += rem_amt;
                        total_estimated += effective_rem;
                        currency = cur.clone();
                        if let Some(dt) = end_dt {
                            if effective_rem > 0.0 {
                                match earliest_exp_dt {
                                    None => earliest_exp_dt = Some(dt),
                                    Some(prev) if dt < prev => earliest_exp_dt = Some(dt),
                                    _ => {}
                                }
                            }
                        }
                    }

                    let product_count = c
                        .get("applicableProductNames")
                        .and_then(|x| x.as_array())
                        .map(|a| a.len())
                        .unwrap_or(0);

                    credits_out.push(json!({
                        "credit_id": c.get("creditId").and_then(|x| x.as_str()).unwrap_or(""),
                        "description": c.get("description").and_then(|x| x.as_str()).unwrap_or(""),
                        "status": status,
                        "credit_type": c.get("creditType").and_then(|x| x.as_str()).unwrap_or(""),
                        "initial_amount": init_amt,
                        "remaining_amount": rem_amt,
                        "available_amount": avail_amt,
                        "estimated_amount": effective_rem,
                        "used_amount": used_amt,
                        "currency": cur,
                        "start_date": start_date,
                        "end_date": end_date,
                        "days_remaining": days_remaining,
                        "applicable_product_count": product_count,
                    }));
                }
            }
            None
        }
        Err(e) => Some(e.message),
    };

    // Optional Free Plan state (for newer AWS Free Plan accounts)
    let plan_state = match plan_res {
        Ok(v) => {
            if earliest_exp_dt.is_none() {
                if let Some(exp_str) = v.get("accountPlanExpirationDate").and_then(|x| x.as_str()) {
                    if let Ok(dt) = DateTime::parse_from_rfc3339(exp_str) {
                        earliest_exp_dt = Some(dt.with_timezone(&Utc));
                    }
                }
            }
            if active_count == 0 {
                if let Some(amt) = v
                    .pointer("/accountPlanRemainingCredits/amount")
                    .and_then(|x| x.as_f64())
                {
                    total_remaining = amt;
                    total_estimated = amt;
                    if let Some(u) = v
                        .pointer("/accountPlanRemainingCredits/unit")
                        .and_then(|x| x.as_str())
                    {
                        currency = u.to_string();
                    }
                }
            }
            Some(v)
        }
        Err(_) => None,
    };

    let activities = activities_res
        .ok()
        .and_then(|v| v.get("activities").cloned())
        .unwrap_or_else(|| json!([]));

    let earliest_expiration = earliest_exp_dt.map(|dt| dt.format("%Y-%m-%d").to_string());
    let earliest_days_remaining = earliest_exp_dt.map(|dt| (dt - now).num_days());
    let total_used = (total_initial - total_estimated).max(0.0);
    // When GetAccountPlanState succeeded (e.g. AWS Free Plan where billing:GetCredits is SCP-denied),
    // hide the redundant billing:GetCredits error cleanly.
    let effective_credits_error = if plan_state.is_some() {
        None
    } else {
        credits_error
    };

    Ok(Json(json!({
        "account_id": account_id,
        "summary": {
            "total_initial": (total_initial * 100.0).round() / 100.0,
            "total_remaining": (total_remaining * 100.0).round() / 100.0,
            "total_estimated_remaining": (total_estimated * 100.0).round() / 100.0,
            "total_used": (total_used * 100.0).round() / 100.0,
            "currency": currency,
            "active_count": active_count,
            "earliest_expiration": earliest_expiration,
            "earliest_days_remaining": earliest_days_remaining,
        },
        "credits": credits_out,
        "plan_state": plan_state,
        "activities": activities,
        "credits_error": effective_credits_error,
    })))
}
