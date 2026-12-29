use super::{cleanup::resource_path, client::*, machines::Target, *};
use reqwest::Method;
use std::collections::{BTreeMap, BTreeSet};

fn field<'a>(v: &'a Value, key: &str) -> Result<&'a str, AppError> {
    v[key]
        .as_str()
        .filter(|s| !s.is_empty())
        .ok_or_else(|| AppError::bad_request("安全组或网络标识不完整，请刷新"))
}
fn add_group(
    groups: &mut BTreeMap<String, Vec<String>>,
    obj: &Value,
    source: &str,
) -> Result<(), AppError> {
    let link = &obj["properties"]["networkSecurityGroup"];
    if !link.is_null() {
        let id = field(link, "id")?;
        let bindings = groups.entry(id.to_lowercase()).or_default();
        if !bindings.iter().any(|s| s.eq_ignore_ascii_case(source)) {
            bindings.push(source.into())
        }
    }
    Ok(())
}
pub(super) fn subnet_path(sub: &str, id: &str) -> Result<String, AppError> {
    let parts: Vec<_> = id.split('/').collect();
    if parts.len() != 11 || !parts[9].eq_ignore_ascii_case("subnets") {
        return Err(AppError::bad_request("无法核对子网路径"));
    }
    segment(parts[10])?;
    resource_path(&parts[..9].join("/"), sub, "vnet")?;
    Ok(format!("{id}?api-version={NETWORK}"))
}
async fn dependencies(
    client: &Azure,
    target: &Target,
) -> Result<BTreeMap<String, Vec<String>>, AppError> {
    if target.vm_id.is_none() {
        return Err(AppError::bad_request("缺少虚拟机标识"));
    }
    let vm = target.current(client).await?;
    let sub = &target.scope.subscription;
    let mut groups = BTreeMap::new();
    let mut subnets = std::collections::BTreeSet::new();
    for link in vm["properties"]["networkProfile"]["networkInterfaces"]
        .as_array()
        .ok_or_else(|| AppError::bad_request("未找到网卡"))?
    {
        let id = field(link, "id")?;
        let nic = client.get(&resource_path(id, sub, "nic")?).await?;
        if !field(&nic, "id")?.eq_ignore_ascii_case(id)
            || !field(&nic["properties"]["virtualMachine"], "id")?
                .eq_ignore_ascii_case(&target.path()?)
        {
            return Err(AppError::bad_request("网卡归属已变化"));
        }
        add_group(&mut groups, &nic, id)?;
        for config in nic["properties"]["ipConfigurations"]
            .as_array()
            .into_iter()
            .flatten()
        {
            let subnet = &config["properties"]["subnet"];
            if !subnet.is_null() {
                subnets.insert(field(subnet, "id")?.to_owned());
            }
        }
    }
    for id in subnets {
        let subnet = client.get(&subnet_path(sub, &id)?).await?;
        if !field(&subnet, "id")?.eq_ignore_ascii_case(&id) {
            return Err(AppError::bad_request("子网已变化"));
        }
        add_group(&mut groups, &subnet, &id)?;
    }
    Ok(groups)
}
// The first matching inbound rule wins. Never replace an existing rule or
// report success for a new allow that would sit behind a deny.
fn open_all_plan(group: &Value, inbound: &[Value]) -> Value {
    let mut priority = 100;
    for r in inbound.iter().filter(|r| r["default"] == false) {
        let Some(current) = r["priority"].as_u64() else {
            return json!({"state":"blocked"});
        };
        if r["access"] == "Deny" {
            if current <= priority {
                return json!({"state":"blocked"});
            }
            break;
        }
        if r["access"] == "Allow"
            && ["protocol", "ports", "source", "source_ports", "destination"]
                .iter()
                .all(|key| r[*key] == "*")
        {
            return json!({"state":"open"});
        }
        if current == priority {
            priority += 1;
        }
    }
    if priority > 4096 {
        return json!({"state":"blocked"});
    }
    // Outbound names share the namespace but do not consume inbound priorities.
    let names: BTreeSet<_> = group["properties"]["securityRules"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| r["name"].as_str())
        .map(str::to_ascii_lowercase)
        .collect();
    let mut name = "allow-all-inbound".to_owned();
    let mut suffix = 1;
    while names.contains(&name) {
        name = format!("allow-all-inbound-{suffix}");
        suffix += 1;
    }
    json!({"state":"ready","rule":{"name":name,"priority":priority,
        "access":"Allow","protocol":"*","ports":"*","source":"*"}})
}

fn summarize(group: &Value, via: &[String]) -> Result<Value, AppError> {
    let p = &group["properties"];
    let mut links = vec![];
    for key in ["networkInterfaces", "subnets"] {
        for v in p[key].as_array().into_iter().flatten() {
            links.push(field(v, "id")?)
        }
    }
    let shared = links.len() != 1
        || !links[0].to_lowercase().contains("/networkinterfaces/")
        || via.len() != 1
        || !via[0].eq_ignore_ascii_case(links[0]);
    let mut rules = vec![];
    for key in ["securityRules", "defaultSecurityRules"] {
        for r in p[key].as_array().into_iter().flatten() {
            let v = &r["properties"];
            if v["direction"] != "Inbound" {
                continue;
            }
            let addresses = |side: &str| {
                let mut values = vec![];
                for suffix in ["AddressPrefixes", "ApplicationSecurityGroups"] {
                    for a in v[format!("{side}{suffix}")]
                        .as_array()
                        .into_iter()
                        .flatten()
                    {
                        values.push(a.as_str().or_else(|| a["id"].as_str()).unwrap_or("?"))
                    }
                }
                if let Some(a) = v[format!("{side}AddressPrefix")].as_str() {
                    values.push(a)
                }
                values.join(", ")
            };
            let ports = |side: &str| {
                v[format!("{side}PortRange")]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| {
                        v[format!("{side}PortRanges")]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
            };
            rules.push(json!({"name":r["name"],"priority":v["priority"],"protocol":v["protocol"],"access":v["access"],
                "source":addresses("source"),"destination":addresses("destination"),"ports":ports("destination"),"source_ports":ports("source"),
                "default":key=="defaultSecurityRules","description":v["description"]}));
        }
    }
    rules.sort_by_key(|v| v["priority"].as_u64());
    Ok(
        json!({"id":field(group,"id")?,"etag":field(group,"etag")?,"name":field(group,"name")?,
            "via":via,"bindings":links,"shared":shared,"rules":rules,"open_all":open_all_plan(group, &rules)}),
    )
}
pub(super) async fn list(State(state): State<AppState>, Json(target): Json<Target>) -> Response {
    let client = target.scope.connect(&state).await?;
    let mut groups = vec![];
    for (id, via) in dependencies(&client, &target).await? {
        let group = client
            .get(&resource_path(&id, &target.scope.subscription, "nsg")?)
            .await?;
        groups.push(summarize(&group, &via)?)
    }
    Ok(Json(json!({"groups":groups})))
}

#[derive(Deserialize)]
struct Rule {
    priority: u16,
    access: String,
    protocol: String,
    ports: String,
    source: String,
}
#[derive(Deserialize)]
pub(super) struct Change {
    #[serde(flatten)]
    target: Target,
    group_id: String,
    etag: String,
    confirm: Option<String>,
    action: String,
    #[serde(rename = "rule_name")]
    name: String,
    rule: Option<Rule>,
}
fn valid_ports(s: &str) -> bool {
    if s == "*" {
        return true;
    }
    let (a, b) = s.split_once('-').unwrap_or((s, s));
    matches!((a.parse::<u16>(),b.parse::<u16>()),(Ok(x),Ok(y)) if x<=y)
}
fn valid_prefix(s: &str) -> bool {
    if s == "*" {
        return true;
    }
    let (ip, mask) = s.split_once('/').map_or((s, None), |(a, b)| (a, Some(b)));
    if let Ok(addr) = ip.parse::<std::net::IpAddr>() {
        return mask.is_none_or(|m| {
            m.parse::<u8>()
                .is_ok_and(|n| if addr.is_ipv4() { n <= 32 } else { n <= 128 })
        });
    }
    s.len() <= 100
        && s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '-')
}
fn body(input: &Change, group: &Value, summary: &Value) -> Result<Option<Value>, AppError> {
    let deny = |msg: &str| AppError::bad_request(msg);
    if summary["etag"] != input.etag
        || input.etag.is_empty()
        || !field(group, "id")?.eq_ignore_ascii_case(&input.group_id)
        || group["properties"]["provisioningState"] != "Succeeded"
        || (summary["shared"] == true && input.confirm.as_deref() != Some(field(group, "name")?))
    {
        return Err(deny("请刷新安全组并确认共享范围"));
    }
    let name = segment(&input.name)?;
    let rules = group["properties"]["securityRules"]
        .as_array()
        .ok_or_else(|| deny("缺少自定义规则列表"))?;
    let existing = rules.iter().find(|r| {
        r["name"]
            .as_str()
            .is_some_and(|n| n.eq_ignore_ascii_case(name))
    });
    let mut p = match (input.action.as_str(), existing) {
        ("create", None) if name.len() <= 80 => {
            json!({"direction":"Inbound","sourcePortRange":"*","destinationAddressPrefix":"*"})
        }
        ("edit" | "delete", Some(r))
            if r["properties"]["direction"] == "Inbound" && r["name"] == name =>
        {
            if input.action == "delete" {
                return Ok(None);
            }
            r["properties"].clone()
        }
        _ => return Err(deny("规则重名、已变化或不是入站规则")),
    };
    let rule = input.rule.as_ref().ok_or_else(|| deny("缺少规则"))?;
    if !(100..=4096).contains(&rule.priority)
        || !matches!(rule.access.as_str(), "Allow" | "Deny")
        || !matches!(
            rule.protocol.as_str(),
            "*" | "Tcp" | "Udp" | "Icmp" | "Ah" | "Esp"
        )
        || rules.iter().any(|other| {
            other["properties"]["direction"] == "Inbound"
                && other["name"] != name
                && other["properties"]["priority"] == rule.priority
        })
    {
        return Err(deny(
            "请检查协议、操作和优先级（100–4096，入站规则不可重复）",
        ));
    }
    let ports = rule.ports.split(',').map(str::trim).collect::<Vec<_>>();
    let sources = rule.source.split(',').map(str::trim).collect::<Vec<_>>();
    let asgs = p["sourceApplicationSecurityGroups"]
        .as_array()
        .is_some_and(|v| !v.is_empty());
    if ports.len() > 100
        || sources.len() > 100
        || !ports.iter().all(|v| valid_ports(v))
        || (ports.len() > 1 && ports.contains(&"*"))
        || (!asgs
            && (!sources.iter().all(|s| valid_prefix(s))
                || sources.len() > 1 && sources.contains(&"*")))
    {
        return Err(deny("请输入有效端口、端口段及来源 IP、CIDR 或服务标记"));
    }
    let fields = p.as_object_mut().ok_or_else(|| deny("规则格式异常"))?;
    fields.remove("provisioningState");
    for (key, items) in [
        ("destinationPortRange", ports),
        ("sourceAddressPrefix", sources),
    ] {
        if asgs && key == "sourceAddressPrefix" {
            continue;
        }
        let plural = if key == "sourceAddressPrefix" {
            "sourceAddressPrefixes"
        } else {
            "destinationPortRanges"
        };
        fields.remove(key);
        fields.remove(plural);
        if items.len() == 1 {
            fields.insert(key.into(), json!(items[0]));
        } else {
            fields.insert(plural.into(), json!(items));
        }
    }
    p["priority"] = json!(rule.priority);
    p["protocol"] = json!(rule.protocol);
    p["access"] = json!(rule.access);
    Ok(Some(json!({"properties":p})))
}

pub(super) async fn change(State(state): State<AppState>, Json(input): Json<Change>) -> Response {
    let client = input.target.scope.connect(&state).await?;
    let gpath = resource_path(&input.group_id, &input.target.scope.subscription, "nsg")?;
    let path = format!(
        "{}/securityRules/{}?api-version={NETWORK}",
        input.group_id,
        segment(&input.name)?
    );
    let audit = match input.action.as_str() {
        "delete" => "Azure.DeleteRule",
        "edit" => "Azure.UpdateRule",
        _ => "Azure.CreateRule",
    };
    state.azure_jobs.run(
        &state,
        input.target.scope.clone(),
        input.group_id.clone(),
        audit,
        async move {
            let deps = dependencies(&client, &input.target).await?;
            let via = deps
                .get(&input.group_id.to_lowercase())
                .ok_or_else(|| AppError::bad_request("安全组已不属于此虚拟机"))?;
            let group = client.get(&gpath).await?;
            let summary = summarize(&group, via)?;
            let data = body(&input, &group, &summary)?;
            let method = if data.is_some() {
                Method::PUT
            } else {
                Method::DELETE
            };
            client.complete(method, &path, data.as_ref()).await?;
            Ok(json!({"state":"Succeeded"}))
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn open_all_uses_a_new_inbound_rule_and_preserves_shared_group_checks() {
        let mut group = json!({"id":"group","name":"shared","etag":"rev","properties":{
            "provisioningState":"Succeeded","subnets":[{"id":"subnet"}],
            "securityRules":[
                {"name":"ALLOW-ALL-Inbound","properties":{"direction":"Outbound","priority":101}},
                {"name":"ssh","properties":{"direction":"Inbound","access":"Allow","priority":100,
                    "protocol":"Tcp","sourcePortRange":"*","destinationPortRange":"22",
                    "sourceAddressPrefix":"*","destinationAddressPrefix":"*"}}
            ],
            "defaultSecurityRules":[{"name":"DenyAllInBound","properties":{
                "direction":"Inbound","priority":65500,"access":"Deny"}}]
        }});
        let summary = summarize(&group, &[]).unwrap();
        let plan = &summary["open_all"];
        assert_eq!(plan["state"], "ready");
        let rule = &plan["rule"];
        assert_eq!(rule["priority"], 101);
        assert_eq!(rule["name"], "allow-all-inbound-1");
        let mut request: Change = serde_json::from_value(json!({
            "account_id":"a","subscription":"s","group":"rg","name":"vm","vm_id":"one",
            "group_id":"group","etag":"rev","action":"create","rule_name":rule["name"],"rule":rule
        }))
        .unwrap();
        assert!(body(&request, &group, &summary).is_err());
        request.confirm = Some("shared".into());
        let mut created = body(&request, &group, &summary).unwrap().unwrap();
        assert_eq!(
            created["properties"],
            json!({"direction":"Inbound","priority":101,
            "access":"Allow","protocol":"*","sourceAddressPrefix":"*","sourcePortRange":"*",
            "destinationAddressPrefix":"*","destinationPortRange":"*"})
        );
        created["name"] = rule["name"].clone();
        group["properties"]["securityRules"]
            .as_array_mut()
            .unwrap()
            .push(created);
        let refreshed = summarize(&group, &[]).unwrap();
        assert_eq!(refreshed["open_all"]["state"], "open");
        assert!(body(&request, &group, &refreshed).is_err());
        group["properties"]["securityRules"][1]["properties"]["access"] = json!("Deny");
        assert_eq!(
            summarize(&group, &[]).unwrap()["open_all"]["state"],
            "blocked"
        );
    }

    #[test]
    fn shared_group_and_destination_constraints_survive_edit() {
        let nic =
            "/subscriptions/s/resourceGroups/g/providers/Microsoft.Network/networkInterfaces/n1";
        let group = json!({"name":"shared","id":"group","etag":"ver","properties":{"provisioningState":"Succeeded","networkInterfaces":[{"id":nic},{"id":"other"}],
    "securityRules":[{"name":"web","properties":{"direction":"Inbound","protocol":"Tcp","priority":200,"access":"Allow","sourcePortRange":"1024-65535",
    "sourceAddressPrefix":"*","destinationAddressPrefix":"10.0.0.1","destinationPortRange":"80"}},
    {"name":"taken","properties":{"direction":"Inbound","priority":100}}]}});
        let summary = summarize(&group, &[nic.into()]).unwrap();
        assert_eq!(summary["shared"], true);
        let mut request:Change=serde_json::from_value(json!({"account_id":"a","subscription":"s","group":"rg","name":"vm","vm_id":"one",
        "group_id":"group","etag":"ver","action":"edit","rule_name":"web","rule":{"source":"192.0.2.1/32","protocol":"Tcp","ports":"80,443,8000-8080","priority":200,"access":"Allow"}})).unwrap();
        assert!(body(&request, &group, &summary).is_err());
        request.confirm = Some("shared".into());
        let p = &body(&request, &group, &summary).unwrap().unwrap()["properties"];
        assert_eq!(p["sourcePortRange"], "1024-65535");
        assert_eq!(p["destinationAddressPrefix"], "10.0.0.1");
        assert_eq!(
            p["destinationPortRanges"],
            json!(["80", "443", "8000-8080"])
        );
        assert!(p["destinationPortRange"].is_null());
        request.rule.as_mut().unwrap().priority = 100;
        assert!(body(&request, &group, &summary).is_err());
        request.action = "delete".into();
        request.etag = "old".into();
        assert!(body(&request, &group, &summary).is_err());
        assert!(!valid_ports("8080-80") && !valid_ports("65536") && !valid_prefix("10.1.1.2/33"));
    }
}
