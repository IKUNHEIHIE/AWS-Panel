use crate::aws_sigv4::xml_child_text as field;
use crate::error::AppError;
use crate::models::Ec2Launch;
use crate::routes::AppState;
use axum::{extract::State, Json};
use serde::Deserialize;
use serde_json::{json, Value};

pub(super) fn pending_error() -> AppError {
    AppError::aws(409, "EC2_LAUNCH_PENDING", "创建结果待核查，请勿再次提交")
}

pub(super) fn ids(xml: &str, record: &Ec2Launch, review: bool) -> Result<Vec<String>, AppError> {
    let doc = roxmltree::Document::parse(xml).map_err(|_| pending_error())?;
    let expected = if review {
        "DescribeInstancesResponse"
    } else {
        "RunInstancesResponse"
    };
    if !doc.root_element().has_tag_name(expected)
        || doc
            .descendants()
            .any(|n| n.has_tag_name("nextToken") && n.text().is_some())
    {
        return Err(pending_error());
    }
    let mut ids = Vec::new();
    for item in doc.descendants().filter(|n| {
        n.has_tag_name("item") && n.parent().is_some_and(|p| p.has_tag_name("instancesSet"))
    }) {
        let token = field(item, "clientToken");
        if (review || token.is_some()) && token.as_deref() != Some(record.token.as_str()) {
            return Err(pending_error());
        }
        let id = field(item, "instanceId")
            .filter(|v| v.starts_with("i-") && v.len() > 2)
            .ok_or_else(pending_error)?;
        if ids.contains(&id) {
            return Err(pending_error());
        }
        ids.push(id);
    }
    if review
        && ids.is_empty()
        && doc
            .root_element()
            .children()
            .any(|n| n.has_tag_name("reservationSet") && !n.children().any(|c| c.is_element()))
    {
        return Ok(ids);
    }
    if ids.len() != record.count as usize {
        return Err(pending_error());
    }
    ids.sort();
    Ok(ids)
}

#[derive(Deserialize)]
pub struct Review {
    region: String,
    request_id: String,
    #[serde(default)]
    acknowledge: bool,
}

// Explicit recovery only. This endpoint never calls RunInstances or changes AWS resources.
pub async fn review_launch(
    State(state): State<AppState>,
    Json(req): Json<Review>,
) -> Result<Json<Value>, AppError> {
    let (account, client) = state.aws_client()?;
    let region = req.region.trim();
    let owner = crate::store::vault_owner(&account, &client.creds.access_key_id);
    let Some(record) = state.store.ec2_launch(&owner, region, &req.request_id) else {
        return Ok(Json(json!({"status":"missing"})));
    };
    if let Some(ids) = &record.instance_ids {
        return Ok(Json(
            json!({"status":if ids.is_empty() {"closed"} else {"confirmed"}, "instance_ids":ids}),
        ));
    }
    let xml = client
        .query_xml(
            "ec2",
            region,
            &super::ec2_host(region),
            "2016-11-15",
            "DescribeInstances",
            &[
                ("Filter.1.Name".into(), "client-token".into()),
                ("Filter.1.Value.1".into(), record.token.clone()),
            ],
        )
        .await?;
    let instances = ids(&xml, &record, true)?;
    if instances.is_empty() {
        let can_close = chrono::Utc::now()
            .timestamp()
            .saturating_sub(record.created_at)
            >= 180;
        if !req.acknowledge || !can_close || req.request_id != record.request_id {
            return Ok(Json(
                json!({"status":"pending","request_id":record.request_id,"can_close":can_close}),
            ));
        }
    }
    state
        .store
        .finish_ec2_launch(&record, &instances)
        .map_err(|_| AppError::internal("创建记录未能保存，请保留原请求并重新核查"))?;
    state.store.record_audit(
        "ec2:review_launch",
        region,
        instances.join(", "),
        if instances.is_empty() {
            "用户核查后关闭创建记录"
        } else {
            "已确认创建结果"
        },
        true,
    );
    Ok(Json(
        json!({"status":if instances.is_empty() {"closed"} else {"confirmed"}, "instance_ids":instances}),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_requires_exact_token_complete_batch_and_valid_xml() {
        let record = Ec2Launch {
            account_id: "a".into(),
            region: "r".into(),
            request_id: "req".into(),
            token: "expected".into(),
            created_at: 0,
            count: 2,
            password: String::new(),
            username: String::new(),
            instance_ids: None,
        };
        let sample = r#"<DescribeInstancesResponse xmlns="urn:ec2"><reservationSet><item><instancesSet>
        <item><instanceId>i-a</instanceId><clientToken>expected</clientToken></item>
        <item><instanceId>i-b</instanceId><clientToken>expected</clientToken></item>
        </instancesSet></item></reservationSet></DescribeInstancesResponse>"#;
        assert_eq!(ids(sample, &record, true).unwrap(), ["i-a", "i-b"]);
        assert!(ids(&sample.replace("i-b", "i-a"), &record, true).is_err());
        assert!(ids(&sample.replace("expected", "other"), &record, true).is_err());
        assert!(ids("<RunInstancesResponse/>", &record, false).is_err());
        assert!(ids("<html/>", &record, true).is_err());
        assert!(ids("<DescribeInstancesResponse><reservationSet><item/></reservationSet></DescribeInstancesResponse>", &record, true).is_err());
        assert!(ids(
            "<DescribeInstancesResponse><reservationSet/></DescribeInstancesResponse>",
            &record,
            true
        )
        .unwrap()
        .is_empty());
    }
}
