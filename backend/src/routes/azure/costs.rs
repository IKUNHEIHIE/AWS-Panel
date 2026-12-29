use super::{
    client::{Azure, ARM},
    machines::free_tier_end,
    subscription_type::{self, Kind},
    AppState, Response, Scope,
};
use crate::error::AppError;
use axum::{extract::State, Json};
use chrono::{DateTime, Datelike, Months, NaiveDate, Utc};
use reqwest::{header::HeaderMap, StatusCode};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{LazyLock, Mutex},
    time::{Duration, Instant},
};

#[derive(Deserialize)]
pub(super) struct Query {
    #[serde(flatten)]
    scope: Scope,
    month: String,
    #[serde(default)]
    resources: bool,
}

#[derive(Serialize)]
struct Row {
    date: NaiveDate,
    category: String,
    item: String,
    currency: String,
    cost: f64,
}

#[derive(Serialize)]
struct Grant {
    initial: f64,
    currency: String,
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    spent: Option<f64>,
    remaining: Option<f64>,
    through: Option<NaiveDate>,
    issue: Option<&'static str>,
}

// Share only the provider's back-off deadline across tabs. No billing data or tokens.
static RETRIES: LazyLock<Mutex<HashMap<String, Instant>>> = LazyLock::new(Default::default);

fn limited(seconds: u64) -> AppError {
    AppError {
        status: StatusCode::TOO_MANY_REQUESTS,
        code: "CostRateLimited".into(),
        message: format!("Azure 费用查询已限流，请在 {seconds} 秒后重试"),
    }
}

pub(super) fn throttled(url: &str, headers: &HeaderMap) -> AppError {
    let delay = headers
        .iter()
        .filter_map(|(name, value)| {
            let key = name.as_str();
            if key != "retry-after"
                && !(key.starts_with("x-ms-ratelimit-") && key.ends_with("retry-after"))
            {
                return None;
            }
            let raw = value.to_str().ok()?;
            raw.parse::<u64>().ok().or_else(|| {
                let date = DateTime::parse_from_rfc2822(raw).ok()?.to_utc();
                Some((date - Utc::now()).num_seconds().max(0) as u64 + 1)
            })
        })
        .max()
        .unwrap_or(60)
        .clamp(1, 86400);
    let path = url.split('?').next().unwrap_or(url);
    let mut retries = RETRIES.lock().unwrap();
    let until = Instant::now() + Duration::from_secs(delay);
    retries
        .entry(path.into())
        .and_modify(|t| *t = (*t).max(until))
        .or_insert(until);
    limited(delay)
}

fn check_retry(path: &str) -> Result<(), AppError> {
    let now = Instant::now();
    let mut retries = RETRIES.lock().unwrap();
    retries.retain(|_, t| *t > now);
    if let Some(t) = retries.get(&format!("{ARM}{path}")) {
        return Err(limited((*t - now).as_secs() + 1));
    }
    Ok(())
}

fn cost_path(subscription: &str) -> String {
    format!("/subscriptions/{subscription}/providers/Microsoft.CostManagement/query")
}

pub(super) async fn query(State(state): State<AppState>, Json(input): Json<Query>) -> Response {
    let now = Utc::now();
    let month = month_start(&input.month, now.date_naive())?;
    input.scope.resolve(&state)?;
    check_retry(&cost_path(&input.scope.subscription))?;
    tokio::time::timeout(Duration::from_secs(110), async {
        let client = input.scope.connect(&state).await?;
        report(
            &client,
            &input.scope.subscription,
            month,
            input.resources,
            now,
        )
        .await
    })
    .await
    .map_err(|_| AppError::internal("Azure 账单查询超时，请稍后重试"))?
}

fn month_start(month: &str, today: NaiveDate) -> Result<NaiveDate, AppError> {
    let first = today.with_day(1).unwrap();
    NaiveDate::parse_from_str(&format!("{month}-01"), "%Y-%m-%d")
        .ok()
        .filter(|d| {
            d.format("%Y-%m").to_string() == month && *d <= first && *d >= first - Months::new(12)
        })
        .ok_or_else(|| AppError::bad_request("请选择本月或过去 12 个月内的月份"))
}

fn grant_for(properties: &Value, kind: Kind, now: DateTime<Utc>) -> Option<Grant> {
    if kind != Kind::Student {
        return None;
    }
    let mut active = properties["billingProfileSpendingLimitDetails"]
        .as_array()?
        .iter()
        .filter(|d| d["status"] == "Active" && d["type"] == "AzureForStudents");
    let d = active.next()?;
    if active.next().is_some() {
        return None;
    }
    let initial = d["amount"].as_f64()?;
    let currency = d["currency"].as_str()?;
    let start = DateTime::parse_from_rfc3339(d["startDate"].as_str()?)
        .ok()?
        .to_utc();
    let end = DateTime::parse_from_rfc3339(d["endDate"].as_str()?)
        .ok()?
        .to_utc();
    if initial <= 0.0 || !valid_currency(currency) || start > now || end <= now {
        return None;
    }
    Some(Grant {
        initial,
        currency: currency.into(),
        start,
        end,
        spent: None,
        remaining: None,
        through: None,
        issue: None,
    })
}

impl Grant {
    fn estimate(&mut self, rows: &[Row]) {
        if self.issue.is_some() {
            return;
        }
        let mut total = 0.0;
        let mut through = None;
        for row in rows
            .iter()
            .filter(|row| row.date >= self.start.date_naive())
        {
            if row.currency != self.currency {
                self.issue = Some("currency");
                return;
            }
            total += row.cost;
            through = Some(row.date.max(through.unwrap_or(row.date)));
        }
        if through.is_none() || !total.is_finite() || total < 0.0 {
            self.issue = Some("incomplete");
            return;
        }
        // Daily ActualCost is a proxy for grant consumption, not a credit ledger.
        self.spent = Some(total);
        self.remaining = Some((self.initial - total).max(0.0));
        self.through = through;
    }
}

async fn report(
    client: &Azure,
    sub: &str,
    month: NaiveDate,
    resources: bool,
    now: DateTime<Utc>,
) -> Response {
    let today = now.date_naive();
    let current = month == today.with_day(1).unwrap();
    let end = if current {
        today
    } else {
        (month + Months::new(1)).pred_opt().unwrap()
    };
    let mut start = month;
    let mut plan = None;
    let mut grant = None;
    let mut free_end = None;
    let mut subscription_unavailable = false;

    if current && !resources {
        let path = format!("/subscriptions/{sub}?api-version=2022-12-01");
        let (billing, info) = tokio::join!(
            subscription_type::properties(client, sub),
            client.get(&path)
        );
        subscription_unavailable = info.is_err();
        free_end = info.as_ref().ok().and_then(free_tier_end);
        if let Ok(properties) = billing {
            let kind = subscription_type::classify(&properties);
            plan = Some(kind);
            grant = grant_for(&properties, kind, now);
            if let Some(g) = grant.as_mut() {
                if (today - g.start.date_naive()).num_days() >= 366 {
                    g.issue = Some("range");
                } else {
                    start = month.min(g.start.date_naive());
                }
            }
        }
    }

    // One query provides the full grant period and the current month's breakdown.
    let path = cost_path(sub);
    let mut rows = match fetch(
        client,
        &path,
        start,
        end,
        current && start == month,
        resources,
    )
    .await
    {
        Err(e) if start < month && e.status == StatusCode::BAD_REQUEST => {
            if let Some(g) = grant.as_mut() {
                g.issue = Some("range");
            }
            fetch(client, &path, month, end, true, false).await?
        }
        other => other?,
    };
    if let Some(g) = grant.as_mut() {
        g.estimate(&rows);
    }
    rows.retain(|row| row.date >= month);
    Ok(Json(json!({
        "month":month.format("%Y-%m").to_string(), "rows":rows,
        "kind":plan, "grant":grant, "free_tier_end":free_end,
        "subscription_unavailable": subscription_unavailable
    })))
}

fn invalid() -> AppError {
    AppError::internal("Azure 账单数据不完整，无法可靠汇总")
}

async fn fetch(
    client: &Azure,
    path: &str,
    from: NaiveDate,
    to: NaiveDate,
    month_to_date: bool,
    resources: bool,
) -> Result<Vec<Row>, AppError> {
    let dimensions = if resources {
        ["ResourceLocation", "ResourceId"]
    } else {
        ["ServiceName", "Meter"]
    };
    let mut body = json!({
        "type":"ActualCost", "timeframe":"MonthToDate",
        "dataset":{"granularity":"Daily","aggregation":{"totalCost":{"name":"PreTaxCost","function":"Sum"}},
            "grouping":[{"type":"Dimension","name":dimensions[0]},{"type":"Dimension","name":dimensions[1]}]}
    });
    if !month_to_date {
        body["timeframe"] = json!("Custom");
        body["timePeriod"] =
            json!({"from":format!("{from}T00:00:00Z"),"to":format!("{to}T23:59:59Z")});
    }
    let mut next = format!("{path}?api-version=2025-03-01");
    let mut visited = HashSet::new();
    let mut rows = Vec::new();
    for page in 0..100 {
        if !visited.insert(next.clone()) {
            return Err(invalid());
        }
        check_retry(path)?;
        let Some(data) = client.cost_page(&next, &body).await? else {
            return if page == 0 { Ok(rows) } else { Err(invalid()) };
        };
        let p = &data["properties"];
        parse_rows(p, dimensions, from, to, &mut rows)?;
        match &p["nextLink"] {
            Value::Null => return Ok(rows),
            Value::String(url) if url.is_empty() => return Ok(rows),
            Value::String(url) => {
                // Only reuse the query string. The host, subscription and operation stay fixed.
                let (base, query) = url.split_once('?').ok_or_else(invalid)?;
                if !base.eq_ignore_ascii_case(&format!("{ARM}{path}"))
                    || query.is_empty()
                    || query.contains('#')
                {
                    return Err(invalid());
                }
                next = format!("{path}?{query}");
            }
            _ => return Err(invalid()),
        }
    }
    Err(invalid())
}

fn valid_currency(currency: &str) -> bool {
    currency.len() == 3 && currency.bytes().all(|c| c.is_ascii_uppercase())
}

fn parse_rows(
    p: &Value,
    dims: [&str; 2],
    from: NaiveDate,
    to: NaiveDate,
    output: &mut Vec<Row>,
) -> Result<(), AppError> {
    let rows = p["rows"].as_array().ok_or_else(invalid)?;
    if rows.is_empty() {
        return Ok(());
    }
    let columns = p["columns"].as_array().ok_or_else(invalid)?;
    let column = |key: &str| {
        let mut matches = columns.iter().enumerate().filter(|(_, c)| {
            c["name"]
                .as_str()
                .is_some_and(|v| v.eq_ignore_ascii_case(key))
        });
        let index = matches.next().ok_or_else(invalid)?.0;
        if matches.next().is_some() {
            return Err(invalid());
        }
        Ok(index)
    };
    let (amount, date, currency) = (
        column("PreTaxCost")?,
        column("UsageDate")?,
        column("Currency")?,
    );
    let (category, item) = (column(dims[0])?, column(dims[1])?);
    for row in rows {
        let values = row
            .as_array()
            .filter(|v| v.len() == columns.len())
            .ok_or_else(invalid)?;
        let raw = &values[date];
        let date = NaiveDate::parse_from_str(
            &raw.as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| raw.to_string()),
            "%Y%m%d",
        )
        .map_err(|_| invalid())?;
        let currency = values[currency]
            .as_str()
            .filter(|s| valid_currency(s))
            .ok_or_else(invalid)?;
        let cost = values[amount].as_f64().ok_or_else(invalid)?;
        if date < from || date > to || output.len() >= 150_000 {
            return Err(invalid());
        }
        let text = |index: usize| match &values[index] {
            Value::Null => Ok(String::new()),
            Value::String(s) => Ok(s.clone()),
            _ => Err(invalid()),
        };
        output.push(Row {
            date,
            currency: currency.into(),
            cost,
            category: text(category)?,
            item: text(item)?,
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests;
