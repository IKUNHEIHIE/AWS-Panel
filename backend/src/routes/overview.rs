use crate::aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient};
use crate::error::AppError;
use crate::routes::AppState;
use axum::extract::State;
use axum::Json;
use chrono::{DateTime, Datelike, Duration, Utc};
use futures::future::join_all;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Deserialize, Default)]
pub struct OverviewReq {
    #[serde(default)]
    pub account_ids: Vec<String>,
    #[serde(default)]
    pub include_cost: bool,
}

fn ec2_host(region: &str) -> String {
    format!("ec2.{region}.amazonaws.com")
}

fn lightsail_host(region: &str) -> String {
    format!("lightsail.{region}.amazonaws.com")
}

pub async fn get_overview_summary(
    State(state): State<AppState>,
    body: Option<Json<OverviewReq>>,
) -> Result<Json<Value>, AppError> {
    let req = body.map(|b| b.0).unwrap_or_default();
    let all_accounts = state.store.list_accounts();
    let filter_set: HashSet<String> = req.account_ids.into_iter().collect();
    let target_accounts: Vec<_> = if filter_set.is_empty() {
        all_accounts
    } else {
        all_accounts
            .into_iter()
            .filter(|a| filter_set.contains(&a.id))
            .collect()
    };

    let ls_supported: HashSet<&'static str> = crate::catalog::all_regions()
        .into_iter()
        .filter(|r| r.lightsail)
        .map(|r| r.code)
        .collect();

    let include_cost = req.include_cost;
    let now = Utc::now();
    let mtd_start = format!("{:04}-{:02}-01", now.year(), now.month());
    let mtd_end = (now + chrono::Duration::days(1))
        .format("%Y-%m-%d")
        .to_string();

    let futs = target_accounts.into_iter().map(|acc| {
        let store = state.store.clone();
        let ls_supported = ls_supported.clone();
        let mtd_start = mtd_start.clone();
        let mtd_end = mtd_end.clone();

        async move {
            let region = acc.default_region.clone();
            let mut acc_instances: Vec<Value> = Vec::new();
            let mut acc_idle: Vec<Value> = Vec::new();

            let Ok(creds) = store.get_credentials_by_id(&acc.id) else {
                return (
                    json!({
                        "account_id": acc.id,
                        "account_name": acc.name,
                        "aws_account_id": acc.account_id,
                        "region": region,
                        "error": "无法读取账户凭证",
                    }),
                    acc_instances,
                    acc_idle,
                );
            };

            let proxy = match store.get_proxy_for_account(&acc.id) {
                Ok(p) => p,
                Err(e) => {
                    return (
                        json!({
                            "account_id": acc.id,
                            "account_name": acc.name,
                            "aws_account_id": acc.account_id,
                            "region": region,
                            "error": e,
                        }),
                        acc_instances,
                        acc_idle,
                    );
                }
            };

            let client = AwsClient::new(creds, proxy);
            let e_host = ec2_host(&region);
            let has_ls = ls_supported.contains(region.as_str());

            let ec2_inst_fut =
                client.query_xml("ec2", &region, &e_host, "2016-11-15", "DescribeInstances", &[]);
            let ec2_eip_fut =
                client.query_xml("ec2", &region, &e_host, "2016-11-15", "DescribeAddresses", &[]);
            let vol_params = [
                ("Filter.1.Name".into(), "status".into()),
                ("Filter.1.Value.1".into(), "available".into()),
            ];
            let ec2_vol_fut = client.query_xml(
                "ec2",
                &region,
                &e_host,
                "2016-11-15",
                "DescribeVolumes",
                &vol_params,
            );

            let ls_inst_fut = async {
                if !has_ls {
                    return Err(AppError::bad_request("region has no lightsail"));
                }
                client
                    .json_rpc(
                        "lightsail",
                        &region,
                        &lightsail_host(&region),
                        "Lightsail_20161128.GetInstances",
                        json!({}),
                        "application/x-amz-json-1.1",
                    )
                    .await
            };
            let ls_sip_fut = async {
                if !has_ls {
                    return Err(AppError::bad_request("region has no lightsail"));
                }
                client
                    .json_rpc(
                        "lightsail",
                        &region,
                        &lightsail_host(&region),
                        "Lightsail_20161128.GetStaticIps",
                        json!({}),
                        "application/x-amz-json-1.1",
                    )
                    .await
            };

            let plan_fut = client.json_rpc(
                "freetier",
                "us-east-1",
                "freetier.us-east-1.api.aws",
                "AWSFreeTierService.GetAccountPlanState",
                json!({}),
                "application/x-amz-json-1.0",
            );

            // Free Billing GetCredits API (resolves promotional / new-user credits & expiration for Standard/Paid accounts)
            let cached_aws_id = acc.account_id.clone();
            let now_ts = now.timestamp();
            let start_ts = (now - Duration::days(360)).timestamp();
            let billing_credits_fut = async {
                let aws_acct_id = if let Some(aid) = cached_aws_id.filter(|s| !s.is_empty()) {
                    aid
                } else {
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
                    let doc = roxmltree::Document::parse(&sts_xml)
                        .map_err(|e| AppError::internal(format!("parse STS: {e}")))?;
                    xml_descendant_text(doc.root_element(), "Account")
                        .ok_or_else(|| AppError::internal("missing Account"))?
                };
                client
                    .json_rpc(
                        "billing",
                        "us-east-1",
                        "billing.us-east-1.api.aws",
                        "AWSBilling.GetCredits",
                        json!({
                            "accountId": aws_acct_id,
                            "startDate": start_ts,
                            "endDate": now_ts,
                        }),
                        "application/x-amz-json-1.0",
                    )
                    .await
            };

            let ce_fut = async {
                if !include_cost {
                    return Ok(None);
                }
                let payload = json!({
                    "TimePeriod": { "Start": mtd_start, "End": mtd_end },
                    "Granularity": "MONTHLY",
                    "Metrics": ["UnblendedCost"],
                });
                match client
                    .json_rpc(
                        "ce",
                        "us-east-1",
                        "ce.us-east-1.amazonaws.com",
                        "AWSInsightsIndexService.GetCostAndUsage",
                        payload,
                        "application/x-amz-json-1.1",
                    )
                    .await
                {
                    Ok(v) => {
                        let total: f64 = v
                            .get("ResultsByTime")
                            .and_then(|x| x.as_array())
                            .map(|arr| {
                                arr.iter()
                                    .filter_map(|row| {
                                        row.pointer("/Total/UnblendedCost/Amount")
                                            .and_then(|a| a.as_str())
                                            .and_then(|s| s.parse::<f64>().ok())
                                    })
                                    .sum()
                            })
                            .unwrap_or(0.0);
                        Ok(Some((total * 100.0).round() / 100.0))
                    }
                    Err(e) => Err(e),
                }
            };

            let (
                ec2_inst_res,
                ec2_eip_res,
                ec2_vol_res,
                ls_inst_res,
                ls_sip_res,
                plan_res,
                billing_credits_res,
                ce_res,
            ) = tokio::join!(
                ec2_inst_fut,
                ec2_eip_fut,
                ec2_vol_fut,
                ls_inst_fut,
                ls_sip_fut,
                plan_fut,
                billing_credits_fut,
                ce_fut
            );

            // Unknown coverage must not look like a zero in the cross-cloud summary.
            let mut inventory_sources = 0;
            let mut idle_sources = 0;
            // Parse EC2 instances
            let mut ec2_running = 0usize;
            let mut ec2_stopped = 0usize;
            if let Ok(ixml) = ec2_inst_res {
                if let Ok(idoc) = roxmltree::Document::parse(&ixml) {
                    if !idoc.descendants().any(|n| n.has_tag_name("nextToken")) {
                        inventory_sources += 1;
                    }
                    for item in idoc.descendants().filter(|n| {
                        n.is_element()
                            && n.tag_name().name() == "item"
                            && n.parent()
                                .map(|p| p.tag_name().name() == "instancesSet")
                                .unwrap_or(false)
                    }) {
                        let iid = xml_child_text(item, "instanceId").unwrap_or_default();
                        let st = item
                            .children()
                            .find(|n| n.tag_name().name() == "instanceState")
                            .and_then(|n| xml_child_text(n, "name"))
                            .unwrap_or_default();
                        if iid.is_empty() || st == "terminated" || st == "shutting-down" {
                            continue;
                        }
                        if st == "running" {
                            ec2_running += 1;
                        } else if st == "stopped" {
                            ec2_stopped += 1;
                        }
                        let mut name = String::new();
                        if let Some(tag_set) =
                            item.children().find(|n| n.tag_name().name() == "tagSet")
                        {
                            for t in tag_set.children().filter(|n| n.tag_name().name() == "item") {
                                if xml_child_text(t, "key").as_deref() == Some("Name") {
                                    name = xml_child_text(t, "value").unwrap_or_default();
                                }
                            }
                        }
                        acc_instances.push(json!({
                            "service": "ec2",
                            "account_id": acc.id,
                            "account_name": acc.name,
                            "region": region,
                            "id": iid,
                            "name": name,
                            "state": st,
                            "spec": xml_child_text(item, "instanceType").unwrap_or_default(),
                            "public_ip": xml_child_text(item, "ipAddress").unwrap_or_default(),
                        }));
                    }
                }
            }

            // Parse unassociated EIPs
            let mut idle_eips = 0usize;
            if let Ok(axml) = ec2_eip_res {
                if let Ok(adoc) = roxmltree::Document::parse(&axml) {
                    if !adoc.descendants().any(|n| n.has_tag_name("nextToken")) {
                        idle_sources += 1;
                    }
                    for item in adoc.descendants().filter(|n| {
                        n.is_element()
                            && n.tag_name().name() == "item"
                            && n.parent()
                                .map(|p| p.tag_name().name() == "addressesSet")
                                .unwrap_or(false)
                    }) {
                        let alloc_id = xml_child_text(item, "allocationId").unwrap_or_default();
                        let pub_ip = xml_child_text(item, "publicIp").unwrap_or_default();
                        let assoc_id = xml_child_text(item, "associationId");
                        let eni_id = xml_child_text(item, "networkInterfaceId");
                        if !alloc_id.is_empty() && assoc_id.is_none() && eni_id.is_none() {
                            idle_eips += 1;
                            acc_idle.push(json!({
                                "kind": "ec2_eip",
                                "account_id": acc.id,
                                "account_name": acc.name,
                                "region": region,
                                "resource_id": alloc_id,
                                "label": pub_ip,
                                "est_monthly_usd": 3.65,
                                "detail": "未绑定实例的弹性 IP ($0.005/小时)",
                            }));
                        }
                    }
                }
            }

            // Parse unattached (available) EBS volumes
            let mut orphaned_volumes = 0usize;
            let mut orphaned_volumes_gb = 0u64;
            if let Ok(vxml) = ec2_vol_res {
                if let Ok(vdoc) = roxmltree::Document::parse(&vxml) {
                    if !vdoc.descendants().any(|n| n.has_tag_name("nextToken")) {
                        idle_sources += 1;
                    }
                    for item in vdoc.descendants().filter(|n| {
                        n.is_element()
                            && n.tag_name().name() == "item"
                            && n.parent()
                                .map(|p| p.tag_name().name() == "volumeSet")
                                .unwrap_or(false)
                    }) {
                        let vid = xml_child_text(item, "volumeId").unwrap_or_default();
                        let size_gb = xml_child_text(item, "size")
                            .and_then(|s| s.parse::<u64>().ok())
                            .unwrap_or(0);
                        let vtype = xml_child_text(item, "volumeType").unwrap_or_else(|| "gp3".into());
                        if !vid.is_empty() {
                            orphaned_volumes += 1;
                            orphaned_volumes_gb += size_gb;
                            let per_gb = match vtype.as_str() {
                                "sc1" => 0.015,
                                "st1" => 0.045,
                                "gp2" => 0.10,
                                _ => 0.08,
                            };
                            let est = ((size_gb as f64) * per_gb * 100.0).round() / 100.0;
                            acc_idle.push(json!({
                                "kind": "ebs_volume",
                                "account_id": acc.id,
                                "account_name": acc.name,
                                "region": region,
                                "resource_id": vid,
                                "label": format!("{size_gb} GB ({vtype})"),
                                "est_monthly_usd": est,
                                "detail": "未挂载的孤立 EBS 硬盘 (available)",
                            }));
                        }
                    }
                }
            }

            // Parse Lightsail instances
            let mut ls_running = 0usize;
            let mut ls_stopped = 0usize;
            if let Ok(v) = ls_inst_res {
                if let Some(arr) = v.get("instances").and_then(|x| x.as_array()) {
                    if v["nextPageToken"].is_null() {
                        inventory_sources += 1;
                    }
                    for inst in arr {
                        let name = inst.get("name").and_then(|x| x.as_str()).unwrap_or("");
                        let st = inst
                            .pointer("/state/name")
                            .and_then(|x| x.as_str())
                            .unwrap_or("unknown");
                        if st == "running" {
                            ls_running += 1;
                        } else if st == "stopped" {
                            ls_stopped += 1;
                        }
                        acc_instances.push(json!({
                            "service": "lightsail",
                            "account_id": acc.id,
                            "account_name": acc.name,
                            "region": region,
                            "id": name,
                            "name": name,
                            "state": st,
                            "spec": inst.get("bundleId").and_then(|x| x.as_str()).unwrap_or(""),
                            "public_ip": inst.get("publicIpAddress").and_then(|x| x.as_str()).unwrap_or(""),
                        }));
                    }
                }
            }

            // Parse unattached Lightsail Static IPs
            let mut idle_static_ips = 0usize;
            if let Ok(v) = ls_sip_res {
                if let Some(arr) = v.get("staticIps").and_then(|x| x.as_array()) {
                    if v["nextPageToken"].is_null() {
                        idle_sources += 1;
                    }
                    for sip in arr {
                        let is_att = sip
                            .get("isAttached")
                            .and_then(|x| x.as_bool())
                            .unwrap_or(false);
                        let attached_to = sip
                            .get("attachedTo")
                            .and_then(|x| x.as_str())
                            .unwrap_or("");
                        if !is_att && attached_to.is_empty() {
                            idle_static_ips += 1;
                            let name = sip.get("name").and_then(|x| x.as_str()).unwrap_or("");
                            let ip = sip.get("ipAddress").and_then(|x| x.as_str()).unwrap_or("");
                            acc_idle.push(json!({
                                "kind": "lightsail_static_ip",
                                "account_id": acc.id,
                                "account_name": acc.name,
                                "region": region,
                                "resource_id": name,
                                "label": ip,
                                "est_monthly_usd": 3.65,
                                "detail": "未绑定的 Lightsail 静态 IP ($0.005/小时)",
                            }));
                        }
                    }
                }
            }

            // Parse Free Plan / Credits (merge GetAccountPlanState + Billing GetCredits so both Free Plan & Standard accounts show credits/expiry)
            let (plan_type, mut remaining_credits, mut expiration) = match plan_res {
                Ok(v) => {
                    let pt = v
                        .get("accountPlanType")
                        .and_then(|x| x.as_str())
                        .map(String::from);
                    let rem = v
                        .pointer("/accountPlanRemainingCredits/amount")
                        .and_then(|x| x.as_f64())
                        .map(|x| (x * 100.0).round() / 100.0);
                    let exp = v
                        .get("accountPlanExpirationDate")
                        .and_then(|x| x.as_str())
                        .map(|s| s.split('T').next().unwrap_or(s).to_string());
                    (pt, rem, exp)
                }
                Err(_) => {
                    let prof = acc.profile.as_ref();
                    (
                        prof.map(|p| p.account_type.clone()),
                        prof.and_then(|p| p.plan_remaining_credits),
                        prof.and_then(|p| p.plan_expiration.clone()),
                    )
                }
            };

            if (remaining_credits.is_none() || expiration.is_none())
                && billing_credits_res.is_ok()
            {
                if let Ok(v) = billing_credits_res {
                    let mut sum_rem = 0.0f64;
                    let mut found_active = false;
                    let mut earliest_dt: Option<DateTime<Utc>> = None;
                    if let Some(arr) = v.get("credits").and_then(|x| x.as_array()) {
                        for c in arr {
                            let status = c
                                .get("creditStatus")
                                .and_then(|x| x.as_str())
                                .unwrap_or("");
                            if !status.eq_ignore_ascii_case("ENABLED")
                                && !status.eq_ignore_ascii_case("ACTIVE")
                            {
                                continue;
                            }
                            let parse_amt = |key: &str| -> f64 {
                                c.get(key)
                                    .and_then(|m| {
                                        m.get("currencyAmount")
                                            .or_else(|| m.get("amount"))
                                            .and_then(|a| {
                                                a.as_f64().or_else(|| {
                                                    a.as_str().and_then(|s| s.parse::<f64>().ok())
                                                })
                                            })
                                    })
                                    .unwrap_or(0.0)
                            };
                            let rem_amt = parse_amt("remainingAmount");
                            let est_amt = parse_amt("estimatedAmount");
                            let eff = if est_amt > 0.0 || rem_amt == 0.0 {
                                est_amt
                            } else {
                                rem_amt
                            };
                            found_active = true;
                            sum_rem += eff;
                            if let Some(secs) = c.get("endDate").and_then(|x| {
                                x.as_f64().map(|f| f as i64).or_else(|| x.as_i64())
                            }) {
                                if let Some(dt) = DateTime::from_timestamp(secs, 0) {
                                    if eff > 0.0 || earliest_dt.is_none() {
                                        match earliest_dt {
                                            None => earliest_dt = Some(dt),
                                            Some(prev) if dt < prev => earliest_dt = Some(dt),
                                            _ => {}
                                        }
                                    }
                                }
                            }
                        }
                    }
                    if found_active {
                        if remaining_credits.is_none() {
                            remaining_credits = Some((sum_rem * 100.0).round() / 100.0);
                        }
                        if expiration.is_none() {
                            expiration = earliest_dt.map(|dt| dt.format("%Y-%m-%d").to_string());
                        }
                    }
                }
            }

            let mtd_cost = ce_res.ok().flatten();

            (
                json!({
                    "account_id": acc.id,
                    "account_name": acc.name,
                    "aws_account_id": acc.account_id,
                    "note": acc.note,
                    "region": region,
                    "account_type": acc.profile.as_ref().map(|p| p.account_type.as_str()).unwrap_or("standard"),
                    "plan_type": plan_type,
                    "remaining_credits_usd": remaining_credits,
                    "credits_expiration": expiration,
                    "inventory_complete": inventory_sources == 2,
                    "idle_complete": idle_sources == 3,
                    "mtd_cost_usd": mtd_cost,
                    "ec2_running": ec2_running,
                    "ec2_stopped": ec2_stopped,
                    "lightsail_running": ls_running,
                    "lightsail_stopped": ls_stopped,
                    "idle_eips": idle_eips,
                    "idle_static_ips": idle_static_ips,
                    "orphaned_volumes": orphaned_volumes,
                    "orphaned_volumes_gb": orphaned_volumes_gb,
                }),
                acc_instances,
                acc_idle,
            )
        }
    });

    let results = join_all(futs).await;
    let mut accounts_out = Vec::new();
    let mut all_instances = Vec::new();
    let mut all_idle = Vec::new();

    let mut total_ec2_running = 0usize;
    let mut total_ec2_stopped = 0usize;
    let mut total_ls_running = 0usize;
    let mut total_ls_stopped = 0usize;
    let mut total_idle_eips = 0usize;
    let mut total_idle_sips = 0usize;
    let mut total_orphaned_vols = 0usize;
    let mut total_orphaned_gb = 0u64;
    let mut total_mtd_cost: Option<f64> = None;
    let mut total_credits: Option<f64> = None;

    for (acc_row, insts, idles) in results {
        total_ec2_running += acc_row.get("ec2_running").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_ec2_stopped += acc_row.get("ec2_stopped").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_ls_running += acc_row.get("lightsail_running").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_ls_stopped += acc_row.get("lightsail_stopped").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_idle_eips += acc_row.get("idle_eips").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_idle_sips += acc_row.get("idle_static_ips").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_orphaned_vols += acc_row.get("orphaned_volumes").and_then(|v| v.as_u64()).unwrap_or(0) as usize;
        total_orphaned_gb += acc_row.get("orphaned_volumes_gb").and_then(|v| v.as_u64()).unwrap_or(0);
        if let Some(c) = acc_row.get("mtd_cost_usd").and_then(|v| v.as_f64()) {
            total_mtd_cost = Some(((total_mtd_cost.unwrap_or(0.0) + c) * 100.0).round() / 100.0);
        }
        if let Some(rem) = acc_row.get("remaining_credits_usd").and_then(|v| v.as_f64()) {
            total_credits = Some(((total_credits.unwrap_or(0.0) + rem) * 100.0).round() / 100.0);
        }
        accounts_out.push(acc_row);
        all_instances.extend(insts);
        all_idle.extend(idles);
    }

    Ok(Json(json!({
        "fetched_at": now.to_rfc3339(),
        "include_cost": include_cost,
        "totals": {
            "accounts": accounts_out.len(),
            "ec2_running": total_ec2_running,
            "ec2_stopped": total_ec2_stopped,
            "lightsail_running": total_ls_running,
            "lightsail_stopped": total_ls_stopped,
            "idle_eips": total_idle_eips,
            "idle_static_ips": total_idle_sips,
            "orphaned_volumes": total_orphaned_vols,
            "orphaned_volumes_gb": total_orphaned_gb,
            "idle_total": total_idle_eips + total_idle_sips + total_orphaned_vols,
            "mtd_cost_usd": total_mtd_cost,
            "total_remaining_credits_usd": total_credits,
        },
        "accounts": accounts_out,
        "instances": all_instances,
        "idle_resources": all_idle,
    })))
}
