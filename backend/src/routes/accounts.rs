use crate::aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient};
use crate::error::AppError;
use crate::models::{AccountProfile, AccountSummary, AwsCredentials, InstanceTypeInfo};
use crate::routes::AppState;
use axum::extract::{Path, State};
use axum::Json;
use chrono::Utc;
use futures::future::join_all;
use reqwest::Method;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
pub struct CreateAccountReq {
    pub name: String,
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub default_region: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default = "default_true")]
    pub activate: bool,
    #[serde(default)]
    pub proxy_id: Option<String>,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
pub struct UpdateAccountReq {
    pub name: Option<String>,
    pub default_region: Option<String>,
    pub note: Option<String>,
    pub access_key_id: Option<String>,
    pub secret_access_key: Option<String>,
    pub session_token: Option<String>,
    #[serde(default)]
    pub clear_session_token: bool,
    #[serde(default)]
    pub proxy_id: Option<String>,
}

#[derive(Deserialize)]
pub struct TempAccountReq {
    pub access_key_id: String,
    pub secret_access_key: String,
    pub session_token: Option<String>,
    pub default_region: Option<String>,
    #[serde(default)]
    pub note: String,
    #[serde(default)]
    pub proxy_id: Option<String>,
}

pub async fn list_accounts(State(state): State<AppState>) -> Json<Vec<AccountSummary>> {
    Json(state.store.list_accounts())
}

pub async fn add_account(
    State(state): State<AppState>,
    Json(req): Json<CreateAccountReq>,
) -> Result<Json<AccountSummary>, AppError> {
    if req.name.trim().is_empty()
        || req.access_key_id.trim().is_empty()
        || req.secret_access_key.trim().is_empty()
    {
        return Err(AppError::bad_request(
            "账户名称、Access Key ID 和 Secret Access Key 均为必填项",
        ));
    }
    let clean_ak = req.access_key_id.trim().to_string();
    let clean_token = if clean_ak.starts_with("AKIA") {
        None
    } else {
        req.session_token
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let summary = state
        .store
        .add_account(
            req.name.trim().to_string(),
            clean_ak,
            req.secret_access_key.trim().to_string(),
            clean_token,
            req.default_region
                .unwrap_or_else(|| "ap-southeast-1".to_string()),
            req.note.trim().to_string(),
            req.activate,
            req.proxy_id,
        )
        .map_err(AppError::bad_request)?;
    state.store.record_audit("accounts:add", &summary.default_region, &summary.name, "新增加密保存账户", true);
    // Automatically run minimal low-risk capability probe (2 calls for standard, ~4-5 calls for Free Plan).
    // Never block account creation if IAM permissions are limited or AWS is temporarily unreachable.
    let final_summary = match run_capability_probe(&state, &summary.id, false).await {
        Ok((updated, _, _)) => updated,
        Err(_) => summary,
    };
    Ok(Json(final_summary))
}

pub async fn set_temp_account(
    State(state): State<AppState>,
    Json(req): Json<TempAccountReq>,
) -> Result<Json<AccountSummary>, AppError> {
    if req.access_key_id.trim().is_empty() || req.secret_access_key.trim().is_empty() {
        return Err(AppError::bad_request(
            "Access Key ID 和 Secret Access Key 均为必填项",
        ));
    }
    let clean_ak = req.access_key_id.trim().to_string();
    let clean_token = if clean_ak.starts_with("AKIA") {
        None
    } else {
        req.session_token
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    };
    let summary = state
        .store
        .set_temp_account(
            clean_ak,
            req.secret_access_key.trim().to_string(),
            clean_token,
            req.default_region
                .unwrap_or_else(|| "ap-southeast-1".to_string()),
            req.note.trim().to_string(),
            req.proxy_id,
        )
        .map_err(AppError::bad_request)?;
    state.store.record_audit("accounts:temp", &summary.default_region, &summary.name, "启用临时账户", true);
    let final_summary = match run_capability_probe(&state, &summary.id, false).await {
        Ok((updated, _, _)) => updated,
        Err(_) => summary,
    };
    Ok(Json(final_summary))
}

pub async fn update_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
    Json(req): Json<UpdateAccountReq>,
) -> Result<Json<AccountSummary>, AppError> {
    if let Some(ref ak_raw) = req.access_key_id {
        let ak = ak_raw.trim();
        if !ak.is_empty()
            && (ak.len() < 16 || !ak.chars().all(|c| c.is_ascii_alphanumeric()))
        {
            return Err(AppError::bad_request(
                "Access Key ID 格式无效（应为 16 位以上字母数字，例如 AKIA...），已阻止覆盖原密钥以防浏览器自动填充误改",
            ));
        }
    }
    let summary = state
        .store
        .update_account(
            &id,
            req.name,
            req.default_region,
            req.note,
            req.access_key_id,
            req.secret_access_key,
            req.session_token,
            req.clear_session_token,
            req.proxy_id,
        )
        .map_err(AppError::bad_request)?;
    state.store.record_audit(
        "accounts:edit",
        &summary.default_region,
        &summary.name,
        "更新账户信息或备注",
        true,
    );
    Ok(Json(summary))
}

pub async fn delete_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    state
        .store
        .delete_account(&id)
        .map_err(AppError::bad_request)?;
    state.store.record_audit("accounts:delete", "-", &id, "删除已保存账户", true);
    Ok(Json(json!({ "ok": true })))
}

pub async fn verify_account(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let creds: AwsCredentials = state
        .store
        .get_credentials_by_id(&id)
        .map_err(AppError::not_found)?;
    let proxy = state
        .store
        .get_proxy_for_account(&id)
        .map_err(AppError::bad_request)?;
    let client = AwsClient::new(creds, proxy);

    let xml = client
        .query_xml(
            "sts",
            "us-east-1",
            "sts.amazonaws.com",
            "2011-06-15",
            "GetCallerIdentity",
            &[],
        )
        .await?;

    let doc = roxmltree::Document::parse(&xml)
        .map_err(|e| AppError::internal(format!("解析 STS 响应失败: {e}")))?;
    let root = doc.root_element();
    let account = xml_descendant_text(root, "Account").unwrap_or_default();
    let arn = xml_descendant_text(root, "Arn").unwrap_or_default();
    let user_id = xml_descendant_text(root, "UserId").unwrap_or_default();

    state
        .store
        .update_account_identity(&id, account.clone(), arn.clone());

    Ok(Json(json!({
        "ok": true,
        "account_id": account,
        "arn": arn,
        "user_id": user_id,
    })))
}

pub async fn check_account_ip(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<Value>, AppError> {
    let proxy = state
        .store
        .get_proxy_for_account(&id)
        .map_err(AppError::bad_request)?;
    let result = crate::routes::settings::probe_egress_ip(&proxy).await?;
    Ok(Json(result))
}

#[derive(Deserialize, Default)]
pub struct ProbeCapabilitiesReq {
    #[serde(default)]
    pub full_region_scan: bool,
}

fn extract_scp_arn(msg: &str) -> Option<String> {
    let marker = "arn:aws:organizations::";
    let start = msg.find(marker)?;
    let rest = &msg[start..];
    let end = rest
        .find(|c: char| c.is_whitespace() || c == '.' || c == '\'' || c == '"' || c == ')')
        .unwrap_or(rest.len());
    Some(rest[..end].to_string())
}

/// Fetches Free-Tier-eligible EC2 instance types actually offered in `region` in just 2 API calls:
/// 1) DescribeInstanceTypeOfferings (filtered to known Free-Tier candidates -> exact subset offered in `region`, 1 call)
/// 2) DescribeInstanceTypes by explicit InstanceType.N (direct lookup, 1 call, zero pagination) filtered by `<freeTierEligible>true</freeTierEligible>`.
async fn fetch_free_tier_instance_types(client: &AwsClient, region: &str) -> Vec<InstanceTypeInfo> {
    let host = format!("ec2.{region}.amazonaws.com");
    let candidates = [
        "t2.micro",
        "t3.micro",
        "t3.small",
        "t4g.micro",
        "t4g.small",
        "t8i.micro",
        "t8i.small",
        "t9g.micro",
        "t9g.small",
        "c7i-flex.large",
        "m7i-flex.large",
    ];

    let mut offer_params: Vec<(String, String)> = vec![
        ("LocationType".into(), "region".into()),
        ("Filter.1.Name".into(), "instance-type".into()),
    ];
    for (idx, itype) in candidates.iter().enumerate() {
        offer_params.push((format!("Filter.1.Value.{}", idx + 1), (*itype).into()));
    }

    let mut offered_types: Vec<String> = Vec::new();
    if let Ok(xml) = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstanceTypeOfferings",
            &offer_params,
        )
        .await
    {
        if let Ok(doc) = roxmltree::Document::parse(&xml) {
            for item in doc.descendants().filter(|n| {
                n.is_element()
                    && n.tag_name().name() == "item"
                    && n.parent()
                        .map(|p| p.tag_name().name() == "instanceTypeOfferingSet")
                        .unwrap_or(false)
            }) {
                if let Some(t) = item
                    .children()
                    .find(|c| c.is_element() && c.tag_name().name() == "instanceType")
                    .and_then(|c| c.text())
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                {
                    if !offered_types.contains(&t) {
                        offered_types.push(t);
                    }
                }
            }
        }
    }

    if offered_types.is_empty() {
        return Vec::new();
    }

    let mut type_params: Vec<(String, String)> = Vec::with_capacity(offered_types.len());
    for (idx, itype) in offered_types.iter().enumerate() {
        type_params.push((format!("InstanceType.{}", idx + 1), itype.clone()));
    }

    let mut items_out: Vec<InstanceTypeInfo> = Vec::new();
    if let Ok(xml) = client
        .query_xml(
            "ec2",
            region,
            &host,
            "2016-11-15",
            "DescribeInstanceTypes",
            &type_params,
        )
        .await
    {
        if let Ok(doc) = roxmltree::Document::parse(&xml) {
            for item in doc.descendants().filter(|n| {
                n.is_element()
                    && n.tag_name().name() == "item"
                    && n.parent()
                        .map(|p| p.tag_name().name() == "instanceTypeSet")
                        .unwrap_or(false)
            }) {
                let is_ft = item
                    .children()
                    .find(|c| c.is_element() && c.tag_name().name() == "freeTierEligible")
                    .and_then(|c| c.text())
                    .map(|s| s.trim().eq_ignore_ascii_case("true"))
                    .unwrap_or(false);
                if !is_ft {
                    continue;
                }
                let itype = item
                    .children()
                    .find(|c| c.is_element() && c.tag_name().name() == "instanceType")
                    .and_then(|c| c.text())
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if itype.is_empty() {
                    continue;
                }
                let vcpu = item
                    .children()
                    .find(|n| n.tag_name().name() == "vCpuInfo")
                    .and_then(|n| xml_descendant_text(n, "defaultVCpus"))
                    .and_then(|s| s.parse::<u32>().ok())
                    .unwrap_or(1);
                let mem_mib = item
                    .children()
                    .find(|n| n.tag_name().name() == "memoryInfo")
                    .and_then(|n| xml_descendant_text(n, "sizeInMiB"))
                    .and_then(|s| s.parse::<f64>().ok())
                    .unwrap_or(1024.0);
                let network = item
                    .children()
                    .find(|n| n.tag_name().name() == "networkInfo")
                    .and_then(|n| xml_descendant_text(n, "networkPerformance"))
                    .unwrap_or_else(|| "Up to 5 Gbps".into());
                let arch = item
                    .children()
                    .find(|n| n.tag_name().name() == "processorInfo")
                    .and_then(|n| xml_descendant_text(n, "item"))
                    .unwrap_or_else(|| {
                        crate::catalog::infer_arch_for_instance_type(&itype).to_string()
                    });
                items_out.push(InstanceTypeInfo {
                    instance_type: itype,
                    vcpu,
                    memory_gib: (mem_mib / 1024.0 * 100.0).round() / 100.0,
                    network,
                    arch,
                });
            }
        }
    }

    items_out.sort_by(|a, b| a.instance_type.cmp(&b.instance_type));
    items_out
}

/// Minimal low-risk capability probe:
/// - Standard / Paid accounts (when !full_region_scan): ONLY 2 API calls total (STS + GetAccountPlanState).
/// - AWS Free Plan accounts (when !full_region_scan): ~4-5 calls total (STS + GetAccountPlanState +
///   sequential early-stop EC2 region check + 1-shot DescribeInstanceTypes/Offerings; zero RunInstances calls).
/// - Manual full_region_scan: gently probes default commercial EC2 & Lightsail regions in paced batches of 3.
pub async fn run_capability_probe(
    state: &AppState,
    id: &str,
    full_region_scan: bool,
) -> Result<(AccountSummary, AccountProfile, Option<String>), AppError> {
    let creds: AwsCredentials = state
        .store
        .get_credentials_by_id(id)
        .map_err(AppError::not_found)?;
    let default_region = creds.default_region.clone();
    let proxy = state
        .store
        .get_proxy_for_account(id)
        .map_err(AppError::bad_request)?;
    let client = AwsClient::new(creds, proxy);

    // Stage 1: STS GetCallerIdentity + FreeTier GetAccountPlanState (2 calls total)
    let (sts_res, plan_res) = tokio::join!(
        client.query_xml(
            "sts",
            "us-east-1",
            "sts.amazonaws.com",
            "2011-06-15",
            "GetCallerIdentity",
            &[],
        ),
        client.json_rpc(
            "freetier",
            "us-east-1",
            "freetier.us-east-1.api.aws",
            "AWSFreeTierService.GetAccountPlanState",
            json!({}),
            "application/x-amz-json-1.0",
        ),
    );

    let sts_xml = sts_res?;
    let sts_doc = roxmltree::Document::parse(&sts_xml)
        .map_err(|e| AppError::internal(format!("parse STS: {e}")))?;
    let account_id = xml_descendant_text(sts_doc.root_element(), "Account").unwrap_or_default();
    let arn = xml_descendant_text(sts_doc.root_element(), "Arn").unwrap_or_default();
    if !account_id.is_empty() && !arn.is_empty() {
        state
            .store
            .update_account_identity(id, account_id, arn);
    }

    let mut scp_arn: Option<String> = None;
    let plan_state = match plan_res {
        Ok(v) => Some(v),
        Err(e) => {
            scp_arn = extract_scp_arn(&e.message);
            None
        }
    };

    let plan_type_raw = plan_state
        .as_ref()
        .and_then(|v| v.get("accountPlanType"))
        .and_then(|s| s.as_str())
        .unwrap_or("");
    let plan_status = plan_state
        .as_ref()
        .and_then(|v| v.get("accountPlanStatus"))
        .and_then(|s| s.as_str())
        .map(String::from);
    let plan_expiration = plan_state
        .as_ref()
        .and_then(|v| v.get("accountPlanExpirationDate"))
        .and_then(|s| s.as_str())
        .map(|s| s.split('T').next().unwrap_or(s).to_string());
    let plan_remaining_credits = plan_state
        .as_ref()
        .and_then(|v| v.pointer("/accountPlanRemainingCredits/amount"))
        .and_then(|x| x.as_f64())
        .map(|x| (x * 100.0).round() / 100.0);

    let is_free_plan = plan_type_raw.eq_ignore_ascii_case("FREE");
    let is_paid_plan = plan_type_raw.eq_ignore_ascii_case("PAID");

    // Fast path for non-FREE accounts when not requesting a manual full region scan:
    // ONLY 2 API calls total (STS + GetAccountPlanState), zero region scans, zero 403s.
    if !is_free_plan && !full_region_scan {
        let profile = AccountProfile {
            account_type: if is_paid_plan {
                "paid_plan".into()
            } else {
                "standard".into()
            },
            plan_status,
            plan_expiration,
            plan_remaining_credits,
            scp_arn,
            restricted_to_free_tier: false,
            spot_allowed: true,
            allowed_ec2_regions: Vec::new(),
            allowed_lightsail_regions: Vec::new(),
            allowed_ec2_instance_types: Vec::new(),
            full_region_scan: false,
            probed_at: Utc::now().to_rfc3339(),
        };
        let summary = state
            .store
            .update_account_profile(id, profile.clone(), None)
            .map_err(AppError::internal)?;
        return Ok((summary, profile, None));
    }

    let ls_supported_set: HashSet<&'static str> = crate::catalog::all_regions()
        .into_iter()
        .filter(|r| r.lightsail)
        .map(|r| r.code)
        .collect();

    let mut allowed_ec2_regions: Vec<String> = Vec::new();
    let mut allowed_lightsail_regions: Vec<String> = Vec::new();
    let mut any_ec2_scp_denied = false;

    if full_region_scan {
        // Gentle, paced scan (batches of 3 with 200ms spacing) across the 17 default-enabled commercial regions
        let ec2_candidates: Vec<&str> = vec![
            "us-east-1",
            "us-east-2",
            "us-west-1",
            "us-west-2",
            "ap-southeast-1",
            "ap-southeast-2",
            "ap-northeast-1",
            "ap-northeast-2",
            "ap-northeast-3",
            "ap-south-1",
            "eu-west-1",
            "eu-west-2",
            "eu-west-3",
            "eu-central-1",
            "eu-north-1",
            "ca-central-1",
            "sa-east-1",
        ];
        for (chunk_idx, chunk) in ec2_candidates.chunks(3).enumerate() {
            if chunk_idx > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            }
            let futs = chunk.iter().map(|&r| {
                let c = client.clone();
                async move {
                    let host = format!("ec2.{r}.amazonaws.com");
                    let res = c
                        .query_xml("ec2", r, &host, "2016-11-15", "DescribeAvailabilityZones", &[])
                        .await;
                    (r.to_string(), res)
                }
            });
            for (r, res) in futures::future::join_all(futs).await {
                match res {
                    Ok(_) => allowed_ec2_regions.push(r),
                    Err(e) => {
                        if scp_arn.is_none() {
                            scp_arn = extract_scp_arn(&e.message);
                        }
                        if e.message.to_lowercase().contains("service control policy")
                            || e.code == "UnauthorizedOperation"
                        {
                            any_ec2_scp_denied = true;
                        }
                    }
                }
            }
        }

        // Gentle, paced scan for Lightsail regions (only if Free Plan or SCP-denied EC2)
        if is_free_plan || any_ec2_scp_denied {
            let ls_candidates: Vec<&str> = crate::catalog::all_regions()
                .into_iter()
                .filter(|r| r.lightsail)
                .map(|r| r.code)
                .collect();
            for (chunk_idx, chunk) in ls_candidates.chunks(3).enumerate() {
                if chunk_idx > 0 {
                    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
                }
                let futs = chunk.iter().map(|&r| {
                    let c = client.clone();
                    async move {
                        let host = format!("lightsail.{r}.amazonaws.com");
                        let res = c
                            .json_rpc(
                                "lightsail",
                                r,
                                &host,
                                "Lightsail_20161128.GetInstances",
                                json!({}),
                                "application/x-amz-json-1.1",
                            )
                            .await;
                        (r.to_string(), res)
                    }
                });
                for (r, res) in futures::future::join_all(futs).await {
                    match res {
                        Ok(_) => allowed_lightsail_regions.push(r),
                        Err(e) => {
                            if scp_arn.is_none() {
                                scp_arn = extract_scp_arn(&e.message);
                            }
                        }
                    }
                }
            }
        } else {
            // Unrestricted account: keep empty to signify all regions allowed
            allowed_ec2_regions.clear();
        }
    } else {
        // Minimal sequential early-stop probe for AWS Free Plan:
        // Test user's default_region first, then tiny ordered shortlist; stop on first 200 OK!
        let mut shortlist: Vec<String> = vec![default_region.clone()];
        for r in ["us-east-2", "us-east-1", "us-west-2", "eu-west-1", "ap-southeast-1"] {
            if !shortlist.iter().any(|x| x == r) {
                shortlist.push(r.to_string());
            }
        }
        for r in shortlist {
            let host = format!("ec2.{r}.amazonaws.com");
            match client
                .query_xml("ec2", &r, &host, "2016-11-15", "DescribeAvailabilityZones", &[])
                .await
            {
                Ok(_) => {
                    allowed_ec2_regions.push(r);
                    break;
                }
                Err(e) => {
                    if scp_arn.is_none() {
                        scp_arn = extract_scp_arn(&e.message);
                    }
                    if e.message.to_lowercase().contains("service control policy")
                        || e.code == "UnauthorizedOperation"
                    {
                        any_ec2_scp_denied = true;
                    }
                }
            }
        }

        // Derive Lightsail regions with 0 extra API calls: [allowed_ec2_region, us-east-1]
        for r in &allowed_ec2_regions {
            if ls_supported_set.contains(r.as_str()) {
                allowed_lightsail_regions.push(r.clone());
            }
        }
        if !allowed_lightsail_regions.iter().any(|x| x == "us-east-1") {
            allowed_lightsail_regions.push("us-east-1".to_string());
        }
    }

    // Auto-fix default_region if current default_region is not in allowed_ec2_regions
    let auto_fix_region = if !allowed_ec2_regions.is_empty()
        && !allowed_ec2_regions.iter().any(|r| r == &default_region)
    {
        Some(allowed_ec2_regions[0].clone())
    } else {
        None
    };

    // Stage 3: For FREE Plan accounts, fetch launchable Free-Tier instance types (1-2 calls, zero RunInstances!)
    let allowed_ec2_instance_types = if is_free_plan {
        let target_reg = auto_fix_region
            .as_deref()
            .or_else(|| allowed_ec2_regions.first().map(String::as_str))
            .unwrap_or(default_region.as_str());
        fetch_free_tier_instance_types(&client, target_reg).await
    } else {
        Vec::new()
    };

    let account_type = if is_free_plan {
        "free_plan".to_string()
    } else if any_ec2_scp_denied {
        "scp_restricted".to_string()
    } else if is_paid_plan {
        "paid_plan".to_string()
    } else {
        "standard".to_string()
    };

    let profile = AccountProfile {
        account_type,
        plan_status,
        plan_expiration,
        plan_remaining_credits,
        scp_arn,
        restricted_to_free_tier: is_free_plan,
        spot_allowed: !is_free_plan,
        allowed_ec2_regions,
        allowed_lightsail_regions,
        allowed_ec2_instance_types,
        full_region_scan,
        probed_at: Utc::now().to_rfc3339(),
    };

    let summary = state
        .store
        .update_account_profile(id, profile.clone(), auto_fix_region.clone())
        .map_err(AppError::internal)?;

    Ok((summary, profile, auto_fix_region))
}

pub async fn probe_capabilities(
    State(state): State<AppState>,
    Path(id): Path<String>,
    body: Option<Json<ProbeCapabilitiesReq>>,
) -> Result<Json<Value>, AppError> {
    let full_region_scan = body.map(|b| b.0.full_region_scan).unwrap_or(false);
    let (account, profile, auto_fixed_region) =
        run_capability_probe(&state, &id, full_region_scan).await?;
    state.store.record_audit(
        "accounts:probe",
        &account.default_region,
        &account.name,
        if full_region_scan {
            format!("完整地区与能力检测: {}", profile.account_type)
        } else {
            format!("快速能力检测: {}", profile.account_type)
        },
        true,
    );
    Ok(Json(json!({
        "ok": true,
        "account": account,
        "profile": profile,
        "auto_fixed_region": auto_fixed_region,
    })))
}

#[derive(Deserialize, Default)]
pub struct ActiveServicesReq {
    #[serde(default)]
    pub account_ids: Vec<String>,
}

/// Lightweight, strictly per-account proxy-isolated check of actual running cloud resources
/// (EC2 instances in default_region, Lightsail instances & S3 buckets in default_region, and
/// global CloudFront enabled distributions) for one or all saved AWS accounts.
pub async fn check_active_services(
    State(state): State<AppState>,
    body: axum::body::Bytes,
) -> Result<Json<Value>, AppError> {
    let req: ActiveServicesReq = if body.iter().all(|b| b.is_ascii_whitespace()) {
        ActiveServicesReq::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|e| AppError::bad_request(format!("请求参数解析失败: {e}")))?
    };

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

    let checked_at = Utc::now().to_rfc3339();

    let futs = target_accounts.into_iter().map(|acc| {
        let store = state.store.clone();
        let ls_supported = ls_supported.clone();
        let checked_at = checked_at.clone();

        async move {
            let region = acc.default_region.clone();
            let acc_id = acc.id.clone();

            let creds = match store.get_credentials_by_id(&acc_id) {
                Ok(c) => c,
                Err(e) => {
                    return (
                        acc_id,
                        json!({
                            "region": region,
                            "ec2_running": 0,
                            "ec2_stopped": 0,
                            "lightsail_running": 0,
                            "lightsail_stopped": 0,
                            "lightsail_buckets": 0,
                            "cloudfront_enabled": 0,
                            "cloudfront_total": 0,
                            "checked_at": checked_at,
                            "error": e,
                        }),
                    );
                }
            };

            let proxy = match store.get_proxy_for_account(&acc_id) {
                Ok(p) => p,
                Err(e) => {
                    return (
                        acc_id,
                        json!({
                            "region": region,
                            "ec2_running": 0,
                            "ec2_stopped": 0,
                            "lightsail_running": 0,
                            "lightsail_stopped": 0,
                            "lightsail_buckets": 0,
                            "cloudfront_enabled": 0,
                            "cloudfront_total": 0,
                            "checked_at": checked_at,
                            "error": e,
                        }),
                    );
                }
            };

            let client = AwsClient::new(creds, proxy);
            let e_host = format!("ec2.{region}.amazonaws.com");
            let has_ls = ls_supported.contains(region.as_str());

            let ec2_fut =
                client.query_xml("ec2", &region, &e_host, "2016-11-15", "DescribeInstances", &[]);

            let ls_inst_fut = async {
                if !has_ls {
                    return Ok(None);
                }
                let host = format!("lightsail.{region}.amazonaws.com");
                client
                    .json_rpc(
                        "lightsail",
                        &region,
                        &host,
                        "Lightsail_20161128.GetInstances",
                        json!({}),
                        "application/x-amz-json-1.1",
                    )
                    .await
                    .map(Some)
            };

            let ls_buckets_fut = async {
                if !has_ls {
                    return Ok(None);
                }
                let host = format!("lightsail.{region}.amazonaws.com");
                client
                    .json_rpc(
                        "lightsail",
                        &region,
                        &host,
                        "Lightsail_20161128.GetBuckets",
                        json!({}),
                        "application/x-amz-json-1.1",
                    )
                    .await
                    .map(Some)
            };

            let cf_fut = async {
                let mut enabled = 0usize;
                let mut total = 0usize;
                let mut marker: Option<String> = None;
                for _ in 0..5 {
                    let query: Vec<(String, String)> = match &marker {
                        Some(m) => vec![("Marker".into(), m.clone())],
                        None => Vec::new(),
                    };
                    let (_, xml) = client
                        .rest_xml(
                            "cloudfront",
                            "us-east-1",
                            "cloudfront.amazonaws.com",
                            Method::GET,
                            "/2020-05-31/distribution",
                            &query,
                            Vec::new(),
                            &[],
                        )
                        .await?;
                    let doc = roxmltree::Document::parse(&xml).map_err(|e| {
                        AppError::internal(format!("parse CloudFront distributions: {e}"))
                    })?;
                    for item in doc
                        .descendants()
                        .filter(|n| n.is_element() && n.tag_name().name() == "DistributionSummary")
                    {
                        total += 1;
                        if xml_child_text(item, "Enabled").as_deref() == Some("true") {
                            enabled += 1;
                        }
                    }
                    let is_truncated =
                        xml_child_text(doc.root_element(), "IsTruncated").as_deref()
                            == Some("true");
                    let next_marker = xml_child_text(doc.root_element(), "NextMarker")
                        .filter(|s| !s.is_empty());
                    if is_truncated && next_marker.is_some() {
                        marker = next_marker;
                    } else {
                        break;
                    }
                }
                Ok::<(usize, usize), AppError>((enabled, total))
            };

            let (ec2_res, ls_inst_res, ls_buckets_res, cf_res) =
                tokio::join!(ec2_fut, ls_inst_fut, ls_buckets_fut, cf_fut);

            let mut succeeded_any = false;
            let mut first_err: Option<String> = None;

            let mut ec2_running = 0usize;
            let mut ec2_stopped = 0usize;
            match ec2_res {
                Ok(ixml) => {
                    succeeded_any = true;
                    if let Ok(idoc) = roxmltree::Document::parse(&ixml) {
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
                        }
                    }
                }
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e.message);
                    }
                }
            }

            let mut lightsail_running = 0usize;
            let mut lightsail_stopped = 0usize;
            match ls_inst_res {
                Ok(Some(v)) => {
                    succeeded_any = true;
                    if let Some(arr) = v.get("instances").and_then(|x| x.as_array()) {
                        for inst in arr {
                            let st = inst
                                .pointer("/state/name")
                                .and_then(|s| s.as_str())
                                .unwrap_or("");
                            if st == "running" {
                                lightsail_running += 1;
                            } else if st == "stopped" {
                                lightsail_stopped += 1;
                            }
                        }
                    }
                }
                Ok(None) => {}
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e.message);
                    }
                }
            }

            let mut lightsail_buckets = 0usize;
            match ls_buckets_res {
                Ok(Some(v)) => {
                    succeeded_any = true;
                    if let Some(arr) = v.get("buckets").and_then(|x| x.as_array()) {
                        lightsail_buckets = arr.len();
                    }
                }
                Ok(None) => {}
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e.message);
                    }
                }
            }

            let (cloudfront_enabled, cloudfront_total) = match cf_res {
                Ok((en, tot)) => {
                    succeeded_any = true;
                    (en, tot)
                }
                Err(e) => {
                    if first_err.is_none() {
                        first_err = Some(e.message);
                    }
                    (0, 0)
                }
            };

            let error = if succeeded_any { None } else { first_err };

            (
                acc_id,
                json!({
                    "region": region,
                    "ec2_running": ec2_running,
                    "ec2_stopped": ec2_stopped,
                    "lightsail_running": lightsail_running,
                    "lightsail_stopped": lightsail_stopped,
                    "lightsail_buckets": lightsail_buckets,
                    "cloudfront_enabled": cloudfront_enabled,
                    "cloudfront_total": cloudfront_total,
                    "checked_at": checked_at,
                    "error": error,
                }),
            )
        }
    });

    let results: HashMap<String, Value> = join_all(futs).await.into_iter().collect();

    Ok(Json(json!({
        "checked_at": checked_at,
        "accounts": results,
    })))
}
