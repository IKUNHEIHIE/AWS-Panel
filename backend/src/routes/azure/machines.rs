use super::{client::*, *};
use std::collections::HashMap;

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap_or_default().to_lowercase()
}
pub(super) fn power(view: &Value) -> &str {
    view["statuses"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|s| s["code"].as_str()?.strip_prefix("PowerState/"))
        .unwrap_or("unknown")
}

fn summarize(vms: Vec<Value>, states: Vec<Value>, nics: Vec<Value>, ips: Vec<Value>) -> Vec<Value> {
    let index = |items: Vec<Value>| {
        items
            .into_iter()
            .map(|item| (id(&item), item))
            .collect::<HashMap<_, _>>()
    };
    let states = index(states);
    let nics = index(nics);
    let ips = index(ips);
    vms.into_iter().map(|vm| {
        let props = &vm["properties"];
        let group = vm["id"].as_str().and_then(|s| s.split('/').nth(4));
        let state = states.get(&id(&vm))
            .filter(|s| s["properties"]["vmId"].is_null() || s["properties"]["vmId"] == props["vmId"])
            .map(|s| power(&s["properties"]["instanceView"]))
            .unwrap_or("unknown");
        let os = &props["storageProfile"]["osDisk"];
        let disk_type = if os["diffDiskSettings"]["option"] == "Local" {
            Some("Ephemeral")
        } else {
            os["managedDisk"]["storageAccountType"].as_str()
        };
        let mut public = vec![];
        let mut private = vec![];
        let links = props["networkProfile"]["networkInterfaces"].as_array();
        let mut meters = links.map(|_| Vec::new());
        for link in links.into_iter().flatten() {
            let Some(configs) = nics.get(&id(link))
                .and_then(|nic| nic["properties"]["ipConfigurations"].as_array()) else {
                meters = None;
                continue;
            };
            for ip in configs {
                let config = &ip["properties"];
                if let Some(addr) = config["privateIPAddress"].as_str() {
                    private.push(addr);
                }
                let pip = &config["publicIPAddress"];
                if pip.is_null() {
                    continue;
                }
                let address = ips.get(&id(pip));
                if let Some(addr) = address.and_then(|p| p["properties"]["ipAddress"].as_str()) {
                    public.push(addr);
                }
                if let (Some(all), Some(meter)) = (&mut meters, address.and_then(retail::ip_meter)) {
                    all.push(meter);
                } else {
                    meters = None;
                }
            }
        }
        json!({"id":vm["id"],"vm_id":props["vmId"],"name":vm["name"],"region":vm["location"],"group":group,
            "spot":props["priority"]=="Spot","os_disk_gb":os["diskSizeGB"],
            "os_disk_type":disk_type,"ip_meters":meters,
            "size":props["hardwareProfile"]["vmSize"],"os":os["osType"],
            "provisioning":props["provisioningState"],"state":state,"public_ips":public,"private_ips":private})
    }).collect()
}

#[derive(Deserialize)]
pub(super) struct ListRequest {
    #[serde(flatten)]
    scope: Scope,
    #[serde(default)]
    include_idle: bool,
}

pub(super) async fn list(State(state): State<AppState>, Json(input): Json<ListRequest>) -> Response {
    let scope = input.scope;
    let client = scope.connect(&state).await?;
    read_vms(&client, &scope.subscription, input.include_idle).await
}

pub(super) fn free_tier_end(subscription: &Value) -> Option<String> {
    subscription["promotions"]
        .as_array()?
        .iter()
        .filter(|p| {
            p["category"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case("freetier"))
        })
        .filter_map(|p| chrono::DateTime::parse_from_rfc3339(p["endDateTime"].as_str()?).ok())
        .max()
        .map(|d| d.to_utc().to_rfc3339())
}

async fn read_vms(client: &Azure, subscription: &str, include_idle: bool) -> Response {
    let base = format!("/subscriptions/{subscription}/providers");
    let path = format!("{base}/Microsoft.Compute/virtualMachines?api-version={COMPUTE}");
    let statuses = format!("{path}&statusOnly=true");
    let interfaces = format!("{base}/Microsoft.Network/networkInterfaces?api-version={NETWORK}");
    let addresses = format!("{base}/Microsoft.Network/publicIPAddresses?api-version={NETWORK}");
    let details = format!("/subscriptions/{subscription}?api-version=2022-12-01");
    let inventory = async {
        let vms = client.list(&path).await?;
        let traffic = traffic::fetch(client, subscription, &vms).await;
        Ok::<_, AppError>((vms, traffic))
    };
    let (vms, states, nics, ips, subscription_info, disks) = tokio::join!(
        inventory,
        client.list(&statuses),
        client.list(&interfaces),
        client.list(&addresses),
        client.get(&details),
        async {
            if include_idle {
                Some(idle::disks(client, subscription).await)
            } else {
                None
            }
        }
    );
    let partial = states.is_err() || nics.is_err() || ips.is_err();
    // The VM view already reads all public addresses. Share the same sanitized
    // projection with the IP view. An unavailable list must not look empty.
    let public_ips = ips
        .as_ref()
        .ok()
        .map(|items| items.iter().map(public_ips::summary).collect::<Vec<_>>());
    let (vms, traffic) = vms?;
    let idle_report = disks.map(|volumes| idle::report(Ok(&vms), &states, &ips, &volumes));
    let mut items = summarize(
        vms,
        states.unwrap_or_default(),
        nics.unwrap_or_default(),
        ips.unwrap_or_default(),
    );
    for vm in &mut items {
        if let Some(bytes) = traffic.get(&id(vm)) {
            bytes.apply(vm);
        }
    }
    let mut response = json!({"vms":items,"partial":partial,"public_ips":public_ips,
        "free_tier_end":subscription_info.as_ref().ok().and_then(free_tier_end),
        "subscription_unavailable":subscription_info.is_err()});
    if let Some(report) = idle_report {
        response["idle"] = report;
    }
    Ok(Json(response))
}

#[derive(Deserialize)]
pub(super) struct Target {
    #[serde(flatten)]
    pub scope: Scope,
    pub group: String,
    pub name: String,
    pub vm_id: Option<String>,
}

impl Target {
    pub fn path(&self) -> Result<String, AppError> {
        Ok(format!(
            "{}/providers/Microsoft.Compute/virtualMachines/{}",
            self.scope.group(&self.group)?,
            segment(&self.name)?
        ))
    }

    pub async fn current(&self, client: &Azure) -> Result<Value, AppError> {
        let path = self.path()?;
        let vm = client
            .get(&format!(
                "{path}?api-version={COMPUTE}&$expand=instanceView"
            ))
            .await?;
        let vm_id = vm["properties"]["vmId"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or_else(|| AppError::bad_request("无法确认虚拟机标识"))?;
        if self
            .vm_id
            .as_deref()
            .is_some_and(|expected| expected != vm_id)
            || !id(&vm).eq_ignore_ascii_case(&path)
        {
            return Err(AppError::bad_request("虚拟机已变化，请刷新列表"));
        }
        Ok(vm)
    }
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Power {
    Start,
    PowerOff,
    Restart,
    Deallocate,
}

impl Power {
    fn plan(self, current: &str) -> Result<(&'static str, &'static str, &'static str), AppError> {
        match (self, current) {
            (Self::Start, "stopped" | "deallocated") => Ok(("start", "running", "Azure.StartVM")),
            (Self::Restart, "running") => Ok(("restart", "running", "Azure.RestartVM")),
            (Self::PowerOff, "running") => Ok(("powerOff", "stopped", "Azure.PowerOffVM")),
            (Self::Deallocate, "running" | "stopped") => {
                Ok(("deallocate", "deallocated", "Azure.DeallocateVM"))
            }
            _ => Err(AppError::bad_request("当前状态不支持此操作，请刷新后重试")),
        }
    }
}

#[derive(Deserialize)]
pub(super) struct PowerInput {
    #[serde(flatten)]
    target: Target,
    action: Power,
}

pub(super) async fn power_action(
    State(state): State<AppState>,
    Json(input): Json<PowerInput>,
) -> Response {
    if input.target.vm_id.is_none() {
        return Err(AppError::bad_request("请刷新虚拟机标识"));
    }
    change(state, input.target, input.action, false).await
}

pub(super) async fn start(State(state): State<AppState>, Json(target): Json<Target>) -> Response {
    change(state, target, Power::Start, false).await
}

pub(super) async fn change(
    state: AppState,
    target: Target,
    action: Power,
    stopped_only: bool,
) -> Response {
    let path = target.path()?;
    let client = target.scope.connect(&state).await?;
    let vm = target.current(&client).await?;
    let current = power(&vm["properties"]["instanceView"]);
    if stopped_only && current != "stopped" {
        return Err(AppError::bad_request("虚拟机已不处于关机状态，请重新扫描"));
    }
    let (op, expected, audit) = action.plan(current)?;
    state.azure_jobs.run(
        &state,
        target.scope.clone(),
        path.clone(),
        audit,
        async move {
            client
                .complete(
                    reqwest::Method::POST,
                    &format!("{path}/{op}?api-version={COMPUTE}"),
                    None,
                )
                .await?;
            for _ in 0..18 {
                let current = target.current(&client).await?;
                if power(&current["properties"]["instanceView"]) == expected {
                    return Ok(json!({"state":"Succeeded","power":expected}));
                }
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
            }
            Ok(json!({"state":"Unknown","error":"Azure 操作已返回，尚未确认目标状态，请刷新查看"}))
        },
    )
}

pub(super) async fn catalog(State(state): State<AppState>, Json(scope): Json<Scope>) -> Response {
    let client = scope.connect(&state).await?;
    let groups = format!(
        "/subscriptions/{}/resourcegroups?api-version=2021-04-01",
        scope.subscription
    );
    let locations = format!(
        "/subscriptions/{}/locations?api-version=2022-12-01",
        scope.subscription
    );
    let (groups, locations) = tokio::try_join!(client.list(&groups), client.list(&locations))?;
    let names: Vec<_> = groups.iter().filter_map(|v| v["name"].as_str()).collect();
    let regions: Vec<_> = locations
        .iter()
        .filter(|v| v["metadata"]["regionType"] != "Logical")
        .map(|v| json!({"value":v["name"], "label":v["displayName"]}))
        .collect();
    Ok(Json(json!({"groups":names,"regions":regions})))
}

#[derive(Deserialize)]
pub(super) struct ByRegion {
    #[serde(flatten)]
    scope: Scope,
    region: String,
}

pub(super) async fn sizes(State(state): State<AppState>, Json(input): Json<ByRegion>) -> Response {
    region(&input.region)?;
    let client = input.scope.connect(&state).await?;
    let path=format!("/subscriptions/{}/providers/Microsoft.Compute/skus?api-version=2021-07-01&$filter=location%20eq%20'{}'",input.scope.subscription,input.region);
    let mut items = vec![];
    for sku in client.list(&path).await? {
        if sku["resourceType"] != "virtualMachines"
            || sku["restrictions"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|r| r["type"] == "Location")
        {
            continue;
        }
        let cap = |name: &str| {
            sku["capabilities"]
                .as_array()?
                .iter()
                .find(|v| v["name"] == name)?["value"]
                .as_str()
        };
        if cap("HyperVGenerations") == Some("V1") {
            continue;
        }
        let zones = sku["locationInfo"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|l| l["location"] == input.region)
            .and_then(|l| l["zones"].as_array())
            .map(|zones| {
                zones
                    .iter()
                    .filter(|z| {
                        !sku["restrictions"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .any(|r| {
                                r["type"] == "Zone"
                                    && r["restrictionInfo"]["zones"]
                                        .as_array()
                                        .is_some_and(|blocked| blocked.contains(z))
                            })
                    })
                    .collect::<Vec<_>>()
            });
        items.push(json!({"name":sku["name"],"family":sku["family"],"cpu":cap("vCPUs"),"memory":cap("MemoryGB"),
            "spot":cap("LowPriorityCapable")==Some("True"),"arch":cap("CpuArchitectureType").unwrap_or("x64"),
            "zones":zones,"premium":cap("PremiumIO")==Some("True")}));
    }
    Ok(Json(json!(items)))
}

#[derive(Deserialize)]
pub(super) struct Price {
    #[serde(flatten)]
    scope: Scope,
    region: String,
    size: String,
    spot: bool,
}

fn linux_rate(data: &Value, spot: bool) -> Option<f64> {
    data["Items"].as_array()?.iter().find_map(|item| {
        let sku = item["skuName"].as_str()?;
        if item["type"] != "Consumption"
            || item["currencyCode"] != "USD"
            || item["unitOfMeasure"] != "1 Hour"
            || !item["productName"]
                .as_str()?
                .starts_with("Virtual Machines ")
            || item["productName"].as_str()?.contains("Windows")
            || sku.contains("Low Priority")
            || sku.contains("Spot") != spot
        {
            return None;
        }
        item["retailPrice"].as_f64()
    })
}

pub(super) async fn price(State(state): State<AppState>, Json(input): Json<Price>) -> Response {
    region(&input.region)?;
    segment(&input.size)?;
    let account = input.scope.resolve(&state)?.account;
    let data = Azure::prices(
        &state.store,
        account.proxy_id.as_deref(),
        &input.region,
        &input.size,
    )
    .await?;
    Ok(Json(json!({"hourly":linux_rate(&data,input.spot)})))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ignores_credits_and_invalid_promotion_dates() {
        let mut value = json!({"promotions":[{"category":"credit","endDateTime":"2030-01-10T00:00:00Z"},
            {"category":"freetier","endDateTime":"invalid"}]});
        assert_eq!(free_tier_end(&value), None);
        value["promotions"][1]["endDateTime"] = json!("2028-04-03T12:30:00.1234567Z");
        assert!(free_tier_end(&value)
            .unwrap()
            .starts_with("2028-04-03T12:30"));
    }
    #[test]
    fn start_only_in_stable_stopped_states() {
        for (state, allowed) in [
            ("running", false),
            ("starting", false),
            ("stopping", false),
            ("deallocating", false),
            ("unknown", false),
            ("deallocated", true),
            ("stopped", true),
        ] {
            assert_eq!(Power::Start.plan(state).is_ok(), allowed);
            assert_eq!(Power::PowerOff.plan(state).is_ok(), state == "running");
            assert_eq!(Power::Restart.plan(state).is_ok(), state == "running");
            assert_eq!(
                Power::Deallocate.plan(state).is_ok(),
                matches!(state, "running" | "stopped")
            );
        }
        assert!(Power::Start.plan(power(&Value::Null)).is_err());
    }
    #[test]
    fn price_filters_windows_and_spot() {
        let mut base = json!({"skuName":"B2s","productName":"Virtual Machines B Series","type":"Consumption","currencyCode":"USD","unitOfMeasure":"1 Hour","retailPrice":0.1});
        let mut windows = base.clone();
        windows["productName"] = json!("Virtual Machines B Series Windows");
        windows["retailPrice"] = json!(0.2);
        let mut cloud = windows.clone();
        cloud["productName"] = json!("B Series Cloud Services");
        let regular = base.clone();
        base["skuName"] = json!("B2s Spot");
        base["retailPrice"] = json!(0.03);
        let data = json!({"Items":[cloud,windows,base,regular]});
        assert_eq!(linux_rate(&data, false), Some(0.1));
        assert_eq!(linux_rate(&data, true), Some(0.03));
    }

    #[tokio::test]
    #[ignore = "Requires Azure credentials, GET only after OAuth"]
    async fn live_read_only_inventory() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let store = crate::store::AppStore::init(dir.clone()).unwrap();
        let env = |k| std::env::var(k).unwrap();
        let client = Azure::login(
            &store,
            &guid(&env("AZURE_TENANT_ID")).unwrap(),
            &guid(&env("AZURE_CLIENT_ID")).unwrap(),
            &env("AZURE_CLIENT_SECRET"),
            None,
        )
        .await
        .unwrap();
        std::fs::remove_dir_all(dir).unwrap();
        let subscriptions = client
            .list("/subscriptions?api-version=2022-12-01")
            .await
            .unwrap();
        let sub = subscriptions
            .iter()
            .find(|s| s["state"] == "Enabled")
            .unwrap();
        let id = guid(sub["subscriptionId"].as_str().unwrap()).unwrap();
        let Json(result) = read_vms(&client, &id, false).await.unwrap();
        println!("Partial: {}", result["partial"]);
        for v in result["vms"].as_array().unwrap() {
            println!(
                "{} {} {} public IPs: {}",
                v["region"],
                v["size"],
                v["state"],
                v["public_ips"].as_array().unwrap().len()
            );
        }
        for path in ["resourcegroups?api-version=2021-04-01","locations?api-version=2022-12-01","providers/Microsoft.Compute/skus?api-version=2021-07-01&$filter=location%20eq%20'japaneast'"]{
            let items = client.list(&format!("/subscriptions/{id}/{path}")).await.unwrap();
            println!("{path}: {}",items.len());
        }
    }
    #[tokio::test]
    async fn inventory_merges_traffic_by_resource_id_and_tolerates_missing_regions() {
        use std::sync::{Arc, Mutex};
        let regions = Arc::new(Mutex::new(Vec::new()));
        let seen = regions.clone();
        let client = Azure::scripted(move |method, url, body| {
            assert_eq!(method, reqwest::Method::GET);
            assert!(body.is_none());
            let vm = |group: &str| {
                format!("/subscriptions/s/resourceGroups/{group}/providers/Microsoft.Compute/virtualMachines/web")
            };
            if url.contains("/Microsoft.Compute/virtualMachines?") && !url.contains("statusOnly") {
                return Ok(json!({"value":[
                    {"id":vm("one"), "location":"eastus", "name":"web"},
                    {"id":vm("two"), "location":"EastUS", "name":"web"},
                    {"id":vm("three"), "location":"westus", "name":"web"}
                ]}));
            }
            if url.contains("/Microsoft.Insights/metrics?") {
                let parsed = url::Url::parse(url).unwrap();
                let args: HashMap<_, _> = parsed.query_pairs().into_owned().collect();
                assert_eq!(args["metricnames"], "Network In Total,Network Out Total");
                assert_eq!(args["aggregation"], "Total");
                assert_eq!(args["$filter"], "Microsoft.ResourceId eq '*'");
                let (start, end) = args["timespan"].split_once('/').unwrap();
                let date = |s| chrono::DateTime::parse_from_rfc3339(s).unwrap();
                assert_eq!(date(end) - date(start), chrono::Duration::days(30));
                seen.lock().unwrap().push(args["region"].clone());
                if args["region"] == "westus" {
                    return Err(AppError {
                        status: reqwest::StatusCode::TOO_MANY_REQUESTS,
                        ..AppError::bad_request("monitor unavailable")
                    });
                }
                let series = |group: &str, bytes: i64| json!({
                    "metadatavalues":[{"name":{"value":"Microsoft.ResourceId"},"value":vm(group).to_uppercase()}],
                    "data":[{"total":bytes}]
                });
                return Ok(json!({"value":[
                    {"name":{"value":"Network Out Total"}, "unit":"Bytes",
                        "timeseries":[series("two",0),series("one",34),series("three",500)]},
                    {"name":{"value":"Network In Total"}, "unit":"Bytes", "errorCode":"Success",
                        "timeseries":[series("one",12),series("two",0)]}
                ]}));
            }
            Ok(json!({"value":[]}))
        });
        let Json(result) = read_vms(&client, "s", false).await.unwrap();
        let mut calls = regions.lock().unwrap().clone();
        calls.sort();
        assert_eq!(calls, ["eastus", "westus"]);
        assert_eq!(result["partial"], false);
        assert_eq!(result["public_ips"], json!([]));
        let rows = result["vms"].as_array().unwrap();
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["traffic_in_bytes"], 12.0);
        assert_eq!(rows[0]["traffic_out_bytes"], 34.0);
        assert_eq!(rows[0]["traffic_total_bytes"], 46.0);
        assert_eq!(rows[1]["traffic_total_bytes"], 0.0);
        assert!(rows[2]["traffic_total_bytes"].is_null());
    }

    #[tokio::test]
    async fn overview_shares_vm_status_and_ip_reads_even_if_disk_access_fails() {
        use std::sync::Mutex;
        let seen = Mutex::new(std::collections::HashSet::new());
        let client = Azure::scripted(move |method, url, _| {
            assert_eq!(method, reqwest::Method::GET);
            assert!(seen.lock().unwrap().insert(url.to_owned()), "duplicate read");
            let id = "/subscriptions/s/resourceGroups/group/providers/Microsoft.Compute/virtualMachines/web";
            if url.contains("statusOnly") {
                return Ok(json!({"value":[{"id":id,"properties":{"vmId":"vm1",
                    "instanceView":{"statuses":[{"code":"PowerState/stopped"}]}}}]}));
            }
            if url.contains("/virtualMachines?") {
                return Ok(json!({"value":[{"id":id,"name":"web","properties":{"vmId":"vm1"}}]}));
            }
            if url.contains("/publicIPAddresses?") {
                return Ok(json!({"value":[{"properties":{
                    "publicIPAddressVersion":"IPv4","provisioningState":"Succeeded"}}]}));
            }
            if url.contains("/disks?") {
                return Err(unconfirmed("disks unavailable"));
            }
            Ok(json!({"value":[]}))
        });
        let Json(data) = read_vms(&client, "s", true).await.unwrap();
        assert_eq!(data["partial"], false);
        assert_eq!(data["vms"][0]["state"], "stopped");
        assert_eq!(data["idle"]["machines"][0]["state"], "stopped");
        assert_eq!(data["idle"]["ips"], data["public_ips"]);
        assert_eq!(data["idle"]["ips"].as_array().unwrap().len(), 1);
        assert!(data["idle"]["errors"]["disk"].is_string());
    }

    #[tokio::test]
    async fn inventory_shares_only_confirmed_public_ip_results() {
        for count in [None, Some(0), Some(1)] {
            let client = Azure::scripted(move |method, url, _| {
                assert_eq!(method, reqwest::Method::GET);
                assert!(!url.contains("/disks?"));
                if url.contains("/publicIPAddresses?") {
                    let n = count.ok_or_else(|| unconfirmed("timeout"))?;
                    let item = json!({"name":"test","properties":{"ipAddress":"192.0.2.1","other":"ignored"}});
                    return Ok(json!({"value":vec![item;n]}));
                }
                Ok(json!({"value":[]}))
            });
            let Json(result) = read_vms(&client, "s", false).await.unwrap();
            assert!(result.get("idle").is_none());
            assert_eq!(result["partial"], count.is_none());
            assert_eq!(result["public_ips"].as_array().map(Vec::len), count);
            if count == Some(1) {
                assert_eq!(result["public_ips"][0]["address"], "192.0.2.1");
                assert!(result["public_ips"][0].get("properties").is_none());
            }
        }
    }
    #[test]
    fn merge_by_id_not_order() {
        let rows = summarize(
            vec![
                json!({"id":"/subscriptions/s/resourceGroups/Dev/providers/Microsoft.Compute/virtualMachines/web","properties":{
                    "priority":"Spot","hardwareProfile":{"vmSize":"Standard_B2s"},
                    "storageProfile":{"osDisk":{"managedDisk":{"storageAccountType":"Premium_LRS"},"diskSizeGB":64}},
                    "networkProfile":{"networkInterfaces":[{"id":"NIC"}]}}}),
            ],
            vec![
                json!({"id":"other"}),
                json!({"id":"/subscriptions/S/resourcegroups/dev/providers/Microsoft.Compute/virtualMachines/web","properties":{"instanceView":{"statuses":[{"code":"ProvisioningState/succeeded"},{"code":"PowerState/running"}]}}}),
            ],
            vec![
                json!({"id":"nic","properties":{"ipConfigurations":[{"properties":{"publicIPAddress":{"id":"pip"}}}]}}),
            ],
            vec![
                json!({"id":"PIP","sku":{"name":"Standard"},"properties":{"ipAddress":"203.0.113.4",
                "publicIPAddressVersion":"IPv4","publicIPAllocationMethod":"Static"}}),
            ],
        );
        assert_eq!(rows[0]["group"], "Dev");
        assert_eq!(rows[0]["state"], "running");
        assert_eq!(rows[0]["public_ips"][0], "203.0.113.4");
        assert_eq!(rows[0]["size"], "Standard_B2s");
        assert_eq!(rows[0]["spot"], true);
        assert_eq!(rows[0]["os_disk_type"], "Premium_LRS");
        assert_eq!(rows[0]["os_disk_gb"], 64);
        assert_eq!(
            rows[0]["ip_meters"],
            json!(["Standard IPv4 Static Public IP"])
        );
    }

    #[test]
    fn missing_network_details_do_not_imply_free_ip() {
        let vm = json!({"properties":{"networkProfile":{"networkInterfaces":[{"id":"nic"}]}}});
        let private = json!({"id":"nic","properties":{"ipConfigurations":[{"properties":{}}]}});
        let linked = json!({"id":"nic","properties":{"ipConfigurations":[{"properties":{"publicIPAddress":{"id":"missing"}}}]}});
        let meters =
            |nics| summarize(vec![vm.clone()], vec![], nics, vec![])[0]["ip_meters"].clone();
        assert_eq!(meters(vec![private]), json!([]));
        assert!(meters(vec![linked]).is_null());
        assert!(meters(vec![]).is_null());
    }
}
