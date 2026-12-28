use super::{client::*, *};
use std::collections::HashMap;

fn id(v: &Value) -> String {
    v["id"].as_str().unwrap_or_default().to_lowercase()
}
fn power(view: &Value) -> &str {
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
    vms.into_iter().map(|vm|{
        let props=&vm["properties"];
        let group=vm["id"].as_str().and_then(|s|s.split('/').nth(4));
        let state=states.get(&id(&vm)).map(|s|power(&s["properties"]["instanceView"])).unwrap_or("unknown");
        let mut public=vec![];
        let mut private=vec![];
        for link in props["networkProfile"]["networkInterfaces"].as_array().into_iter().flatten(){
            if let Some(nic)=nics.get(&id(link)){
                for ip in nic["properties"]["ipConfigurations"].as_array().into_iter().flatten(){
                    let config=&ip["properties"];
                    if let Some(addr)=config["privateIPAddress"].as_str(){private.push(addr)}
                    if let Some(addr)=ips.get(&id(&config["publicIPAddress"])).and_then(|p|p["properties"]["ipAddress"].as_str()){public.push(addr)}
                }
            }
        }
        json!({"id":vm["id"],"name":vm["name"],"region":vm["location"],"group":group,
            "size":props["hardwareProfile"]["vmSize"],"os":props["storageProfile"]["osDisk"]["osType"],
            "provisioning":props["provisioningState"],"state":state,"public_ips":public,"private_ips":private})
    }).collect()
}

pub(super) async fn list(State(state): State<AppState>, Json(scope): Json<Scope>) -> Response {
    let client = scope.connect(&state).await?;
    read_vms(&client, &scope.subscription).await
}

async fn read_vms(client: &Azure, subscription: &str) -> Response {
    let base = format!("/subscriptions/{subscription}/providers");
    let path = format!("{base}/Microsoft.Compute/virtualMachines?api-version={COMPUTE}");
    let statuses = format!("{path}&statusOnly=true");
    let interfaces = format!("{base}/Microsoft.Network/networkInterfaces?api-version={NETWORK}");
    let addresses = format!("{base}/Microsoft.Network/publicIPAddresses?api-version={NETWORK}");
    let (vms, states, nics, ips) = tokio::join!(
        client.list(&path),
        client.list(&statuses),
        client.list(&interfaces),
        client.list(&addresses)
    );
    let partial = states.is_err() || nics.is_err() || ips.is_err();
    let items = summarize(
        vms?,
        states.unwrap_or_default(),
        nics.unwrap_or_default(),
        ips.unwrap_or_default(),
    );
    Ok(Json(json!({"vms":items,"partial":partial})))
}

#[derive(Deserialize)]
pub(super) struct Target {
    #[serde(flatten)]
    scope: Scope,
    group: String,
    name: String,
}

fn start_path(path: &str, view: &Value) -> Result<String, AppError> {
    if !matches!(power(view), "stopped" | "deallocated") {
        return Err(AppError::bad_request(
            "仅允许启动已停止或已解除分配的虚拟机，请刷新状态",
        ));
    }
    Ok(format!("{path}/start?api-version={COMPUTE}"))
}

pub(super) async fn start(State(state): State<AppState>, Json(target): Json<Target>) -> Response {
    let client = target.scope.connect(&state).await?;
    let path = format!(
        "{}/providers/Microsoft.Compute/virtualMachines/{}",
        target.scope.group(&target.group)?,
        segment(&target.name)?
    );
    let view = client
        .get(&format!("{path}/instanceView?api-version={COMPUTE}"))
        .await?;
    let action = start_path(&path, &view)?;
    let result = client.submit(reqwest::Method::POST, &action, None).await;
    state.store.record_audit(
        "Azure.StartVM",
        "",
        &path,
        target.scope.account_id,
        result.is_ok(),
    );
    result?;
    Ok(Json(json!({"accepted":true})))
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
            .and_then(|l| l["zones"].as_array());
        items.push(json!({"name":sku["name"],"cpu":cap("vCPUs"),"memory":cap("MemoryGB"),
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
            let view = json!({"statuses":[{"code":format!("PowerState/{state}")}]});
            assert_eq!(start_path("/vm", &view).is_ok(), allowed);
        }
        assert!(start_path("/vm", &Value::Null).is_err());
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
        let Json(result) = read_vms(&client, &id).await.unwrap();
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
    #[test]
    fn merge_by_id_not_order() {
        let rows = summarize(
            vec![
                json!({"id":"/subscriptions/s/resourceGroups/Dev/providers/Microsoft.Compute/virtualMachines/web","properties":{"hardwareProfile":{"vmSize":"Standard_B2s"},"networkProfile":{"networkInterfaces":[{"id":"NIC"}]}}}),
            ],
            vec![
                json!({"id":"other"}),
                json!({"id":"/subscriptions/S/resourcegroups/dev/providers/Microsoft.Compute/virtualMachines/web","properties":{"instanceView":{"statuses":[{"code":"ProvisioningState/succeeded"},{"code":"PowerState/running"}]}}}),
            ],
            vec![
                json!({"id":"nic","properties":{"ipConfigurations":[{"properties":{"publicIPAddress":{"id":"pip"}}}]}}),
            ],
            vec![json!({"id":"PIP","properties":{"ipAddress":"203.0.113.4"}})],
        );
        assert_eq!(rows[0]["group"], "Dev");
        assert_eq!(rows[0]["state"], "running");
        assert_eq!(rows[0]["public_ips"][0], "203.0.113.4");
        assert_eq!(rows[0]["size"], "Standard_B2s");
    }
}
