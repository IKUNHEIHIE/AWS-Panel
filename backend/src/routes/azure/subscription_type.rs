use super::{client::Azure, AppState, Response, Scope};
use axum::{extract::State, Json};
use serde::Serialize;
use serde_json::{json, Value};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Kind {
    Student,
    StudentStarter,
    FreeTrial,
    Paid,
    Prepaid,
    Benefit,
    Unknown,
}

pub(super) fn classify(properties: &Value) -> Kind {
    // A paid subscription can retain an AzureForStudents record with LimitRemoved.
    // Neither the subscription's display name nor its free service period identifies its plan.
    let billing = properties["subscriptionBillingType"].as_str();
    match billing {
        Some("Paid") => return Kind::Paid,
        Some("PrePaid") => return Kind::Prepaid,
        Some("Free" | "Benefit") => {}
        _ => return Kind::Unknown,
    }

    if properties["subscriptionBillingStatus"]
        .as_str()
        .is_some_and(|status| status != "Active")
        || properties["billingProfileSpendingLimit"] == "Off"
    {
        return Kind::Unknown;
    }
    let mut current = None;
    for detail in properties["billingProfileSpendingLimitDetails"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|d| d["status"] == "Active")
    {
        let kind = match detail["type"].as_str() {
            Some("AzureForStudents") => Kind::Student,
            Some("AzureForStudentsStarter") => Kind::StudentStarter,
            Some("FreeAccount") => Kind::FreeTrial,
            Some(
                "Sandbox"
                | "AcademicSponsorship"
                | "AzureConsumptionCredit"
                | "AzurePassSponsorship"
                | "MpnSponsorship"
                | "MSDN"
                | "NonProfitSponsorship"
                | "Sponsorship"
                | "StartupSponsorship"
                | "VisualStudio"
                | "Other",
            ) => Kind::Benefit,
            _ => return Kind::Unknown,
        };
        if current.is_some_and(|previous| previous != kind) {
            return Kind::Unknown;
        }
        current = Some(kind);
    }
    current.unwrap_or(if billing == Some("Benefit") {
        Kind::Benefit
    } else {
        Kind::Unknown
    })
}

pub(super) async fn lookup(State(state): State<AppState>, Json(scope): Json<Scope>) -> Response {
    let client = scope.connect(&state).await?;
    read_type(&client, &scope.subscription).await
}

pub(super) async fn properties(
    client: &Azure,
    subscription: &str,
) -> Result<Value, crate::error::AppError> {
    let path = format!(
        "/subscriptions/{subscription}/providers/Microsoft.Billing/billingProperty/default?api-version=2024-04-01"
    );
    let mut data = client.get(&path).await?;
    Ok(data
        .get_mut("properties")
        .map(Value::take)
        .unwrap_or_default())
}

async fn read_type(client: &Azure, subscription: &str) -> Response {
    let data = properties(client, subscription).await?;
    // Keep billing account identifiers, personal details and amounts out of the panel response.
    Ok(Json(json!({"kind": classify(&data)})))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;
    use reqwest::Method;

    fn plan(billing: &str, details: Value) -> Value {
        json!({
            "subscriptionBillingType": billing,
            "subscriptionBillingStatus": "Active",
            "billingProfileSpendingLimitDetails": details
        })
    }

    #[test]
    fn current_billing_takes_precedence_over_historical_student_limits() {
        for (kind, status) in [("None", "None"), ("AzureForStudents", "LimitRemoved")] {
            let mut paid = plan("Paid", json!([{"type":kind,"status":status}]));
            paid["billingProfileSpendingLimit"] = json!("Off");
            assert_eq!(classify(&paid), Kind::Paid);
        }
        let student = json!([{"type":"AzureForStudents","status":"Active"}]);
        assert_eq!(classify(&plan("Free", student.clone())), Kind::Student);
        assert_eq!(classify(&plan("PrePaid", student)), Kind::Prepaid);
    }

    #[test]
    fn reads_active_offers_independently_of_order() {
        for (offer, expected) in [
            ("AzureForStudentsStarter", Kind::StudentStarter),
            ("FreeAccount", Kind::FreeTrial),
            ("AcademicSponsorship", Kind::Benefit),
        ] {
            let mut details = vec![
                json!({"type":"AzureForStudents","status":"Expired"}),
                json!({"type":offer,"status":"Active"}),
            ];
            assert_eq!(classify(&plan("Free", json!(details))), expected);
            details.reverse();
            assert_eq!(classify(&plan("Free", json!(details))), expected);
        }
        assert_eq!(classify(&plan("Benefit", Value::Null)), Kind::Benefit);
    }

    #[test]
    fn missing_inactive_or_ambiguous_offers_do_not_imply_a_student_plan() {
        let active = json!([{"type":"AzureForStudents","status":"Active"}]);
        let mut inactive = plan("Free", active.clone());
        inactive["subscriptionBillingStatus"] = json!("Disabled");
        let mut removed = plan("Free", active.clone());
        removed["billingProfileSpendingLimit"] = json!("Off");
        for data in [
            inactive,
            removed,
            plan("None", active),
            plan("Free", json!([])),
            plan(
                "Free",
                json!([{"type":"AzureForStudents","status":"LimitReached"}]),
            ),
            plan(
                "Free",
                json!([{"type":"AzureForStudents","status":"LimitRemoved"}]),
            ),
            plan(
                "Free",
                json!([{"type":"AzureForStudents","status":"Active"},
                {"type":"FreeAccount","status":"Active"}]),
            ),
            json!({"displayName":"Azure for Students","quotaId":"AzureForStudents_2018-01-01"}),
        ] {
            assert_eq!(classify(&data), Kind::Unknown);
        }
    }

    #[tokio::test]
    async fn reads_only_billing_property_and_exposes_only_the_classification() {
        let client = Azure::scripted(|method, path, body| {
            assert_eq!(method, Method::GET);
            assert!(body.is_none());
            assert_eq!(path, "https://management.azure.com/subscriptions/sub/providers/Microsoft.Billing/billingProperty/default?api-version=2024-04-01");
            Ok(
                json!({"properties":{"billingProfileId":"private","subscriptionBillingType":"Free",
                "billingProfileSpendingLimitDetails":[{"type":"AzureForStudentsStarter","status":"Active"}]}}),
            )
        });
        let Json(result) = read_type(&client, "sub").await.unwrap();
        assert_eq!(result, json!({"kind":"student_starter"}));
        let denied = Azure::scripted(|_, _, _| Err(AppError::bad_request("denied")));
        assert_eq!(
            read_type(&denied, "sub").await.unwrap_err().message,
            "denied"
        );
    }
}
