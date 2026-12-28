use super::{client::Azure, region, AppState, Response, Scope};
use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) async fn subscription(
    State(state): State<AppState>,
    Json(scope): Json<Scope>,
) -> Response {
    let client = scope.connect(&state).await?;
    read_subscription(&client, &scope.subscription).await
}

async fn read_subscription(client: &Azure, subscription: &str) -> Response {
    let info_path = format!("/subscriptions/{subscription}?api-version=2022-12-01");
    let regions_path = format!("/subscriptions/{subscription}/locations?api-version=2022-12-01");
    let (info, locations) = tokio::join!(client.get(&info_path), client.list(&regions_path));
    let (info, info_error) = match info {
        Ok(value) => (
            json!({
                "name": value["displayName"],
                "state": value["state"],
                "quota_id": value["subscriptionPolicies"]["quotaId"],
                "spending_limit": value["subscriptionPolicies"]["spendingLimit"]
            }),
            None,
        ),
        Err(e) => (Value::Null, Some(e.message)),
    };
    let (regions, regions_error) = match locations {
        Ok(values) => (Some(values.into_iter()
            .filter(|v| v["metadata"]["regionType"] != "Logical")
            .filter_map(|v| {
                let name = v["name"].as_str()?;
                region(name).ok()?;
                Some(json!({"value": name, "label": v["displayName"].as_str().unwrap_or(name)}))
            }).collect::<Vec<_>>()), None),
        Err(e) => (None, Some(e.message)),
    };
    Ok(Json(
        json!({"info":info,"info_error":info_error,"regions":regions,"regions_error":regions_error}),
    ))
}

#[derive(Deserialize)]
pub(super) struct RegionInput {
    #[serde(flatten)]
    scope: Scope,
    region: String,
}

pub(super) async fn quota(
    State(state): State<AppState>,
    Json(input): Json<RegionInput>,
) -> Response {
    region(&input.region)?;
    let client = input.scope.connect(&state).await?;
    read_quota(&client, &input.scope.subscription, &input.region).await
}

async fn read_quota(client: &Azure, subscription: &str, location: &str) -> Response {
    region(location)?;
    let path = format!("/subscriptions/{subscription}/providers/Microsoft.Compute/locations/{location}/usages?api-version=2025-04-01");
    let usage = client.list(&path).await?.into_iter().filter_map(|value| {
        let name = value["name"]["value"].as_str()?.to_owned();
        let label = value["name"]["localizedValue"].as_str().unwrap_or(&name).to_owned();
        let current = value["currentValue"].as_u64();
        let limit = value["limit"].as_u64();
        let remaining = current.zip(limit).map(|(current, limit)| limit.saturating_sub(current));
        Some(json!({"name":name,"label":label,"current":current,"limit":limit,"remaining":remaining}))
    }).collect::<Vec<_>>();
    Ok(Json(json!({"region":location,"usage":usage})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use reqwest::Method;

    #[tokio::test]
    async fn quotas_preserve_unknown_and_validate_region() {
        let client = Azure::scripted(|method, path, _| {
            assert_eq!(method, Method::GET);
            assert!(path.contains("/locations/eastus/usages?"));
            Ok(json!({"value":[
                {"name":{"value":"cores","localizedValue":"Total Regional vCPUs"},"currentValue":3,"limit":10},
                {"name":{"value":"standardBSFamily"},"currentValue":12,"limit":10},
                {"name":{"value":"unknown"},"limit":0},
                {"currentValue":3,"limit":10}
            ]}))
        });
        let Json(v) = read_quota(&client, "sub", "eastus").await.unwrap();
        assert_eq!(v["usage"][0]["remaining"], 7);
        assert_eq!(v["usage"][1]["remaining"], 0);
        assert!(v["usage"][2]["remaining"].is_null());
        assert_eq!(v["usage"].as_array().unwrap().len(), 3);
        assert!(read_quota(&client, "sub", "../other").await.is_err());
    }

    #[tokio::test]
    async fn subscription_keeps_partial_failures_visible() {
        let client = Azure::scripted(|_, path, _| {
            if path.contains("/locations?") {
                Err(AppError::bad_request("locations unavailable"))
            } else {
                Ok(
                    json!({"displayName":"example","state":"Enabled","subscriptionPolicies":{"quotaId":"sample"}}),
                )
            }
        });
        let Json(v) = read_subscription(&client, "sub").await.unwrap();
        assert_eq!(v["info"]["state"], "Enabled");
        assert_eq!(v["regions_error"], "locations unavailable");
        assert!(v["regions"].is_null());
    }
}
