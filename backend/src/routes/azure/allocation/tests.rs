use super::*;
use std::sync::{Arc, Mutex};

const BASE: &str = "/subscriptions/sub/resourceGroups/rg/providers/Microsoft.Network";

#[derive(Default)]
struct Cloud {
    vm: Value,
    nic: Value,
    vnet: Value,
    pip: Value,
    writes: Vec<String>,
    failure: Option<&'static str>,
}

fn setup(public_v4: bool) -> (Azure, Target, Arc<Mutex<Cloud>>) {
    let target = Target {
        scope: Scope {
            account_id: "account".into(),
            subscription: "sub".into(),
            operation_id: None,
        },
        group: "rg".into(),
        name: "demo".into(),
        vm_id: Some("vm-id".into()),
    };
    let vm_id = target.path().unwrap();
    let nic_id = format!("{BASE}/networkInterfaces/n");
    let vnet_id = format!("{BASE}/virtualNetworks/v");
    let subnet = format!("{vnet_id}/subnets/default");
    let vm = json!({"id":vm_id,"location":"japaneast","zones":["1"],"properties":{
        "vmId":"vm-id","networkProfile":{"networkInterfaces":[{"id":nic_id}]},
        "provisioningState":"Succeeded","instanceView":{"statuses":[{"code":"PowerState/running"}]}
    }});
    let mut config = json!({"id":format!("{nic_id}/ipConfigurations/ipconfig6"),"name":"ipconfig6",
        "properties":{"privateIPAddress":"10.0.0.5","privateIPAddressVersion":"IPv4",
        "privateIPAllocationMethod":"Static","primary":true,"subnet":{"id":subnet}}});
    if public_v4 {
        config["properties"]["publicIPAddress"] =
            json!({"id":format!("{BASE}/publicIPAddresses/keep"),"deleteOption":"Delete"});
    }
    let nic = json!({"id":nic_id,"location":"japaneast","etag":"nic-1","properties":{
        "virtualMachine":{"id":vm_id},"provisioningState":"Succeeded","ipConfigurations":[config],
        "networkSecurityGroup":{"id":"keep-nsg"},"enableAcceleratedNetworking":true}});
    let vnet = json!({"id":vnet_id,"etag":"vnet-1","properties":{"provisioningState":"Succeeded",
        "addressSpace":{"addressPrefixes":["10.0.0.0/16"]},
        "subnets":[{"id":subnet,"name":"default","etag":"subnet-1","properties":{
            "provisioningState":"Succeeded","addressPrefix":"10.0.0.0/24","routeTable":{"id":"keep-routes"}}},
            {"id":format!("{vnet_id}/subnets/other"),"name":"other","properties":{
                "provisioningState":"Succeeded","addressPrefix":"10.0.1.0/24"}}]}});
    let state = Arc::new(Mutex::new(Cloud {
        vm,
        nic,
        vnet,
        ..Default::default()
    }));
    let store = state.clone();
    let client = Azure::scripted(move |method, url, body| {
        let mut c = store.lock().unwrap();
        let id = url.strip_prefix(ARM).unwrap().split('?').next().unwrap();
        let subnet_id = format!("{vnet_id}/subnets/default");
        if method == Method::GET {
            if id == vm_id {
                return Ok(c.vm.clone());
            }
            if id == nic_id {
                return Ok(c.nic.clone());
            }
            if id == vnet_id {
                return Ok(c.vnet.clone());
            }
            if id == subnet_id {
                return Ok(c.vnet["properties"]["subnets"][0].clone());
            }
            assert!(id.starts_with(&format!("{BASE}/publicIPAddresses/awspanel-ipv")));
            if c.pip.is_null() {
                return Err(AppError::aws(404, "ResourceNotFound", "absent"));
            }
            assert_eq!(c.pip["id"], id);
            return Ok(c.pip.clone());
        }
        if method == Method::DELETE {
            assert_eq!(id, c.pip["id"]);
            assert!(c.pip["properties"]["ipConfiguration"].is_null());
            c.writes.push("release".into());
            c.pip = Value::Null;
            return Ok(Value::Null);
        }
        assert_eq!(method, Method::PUT);
        let mut body = body.unwrap().clone();
        if id == vnet_id {
            c.writes.push("vnet".into());
            if c.failure == Some("lost-range") {
                body["properties"]["subnets"][0]["properties"]["addressPrefixes"]
                    .as_array_mut()
                    .unwrap()
                    .remove(0);
            }
            c.vnet = body;
        } else if id == subnet_id {
            c.writes.push("subnet".into());
            c.vnet["properties"]["subnets"][0] = body;
        } else if id == nic_id {
            c.writes.push("nic".into());
            match c.failure {
                Some("rejected") => return Err(AppError::bad_request("rejected")),
                Some("timeout") => return Err(unconfirmed("timeout")),
                Some("replaced") => {
                    c.pip["properties"]["resourceGuid"] = json!("replaced");
                    return Err(AppError::bad_request("rejected"));
                }
                _ => (),
            }
            let version = c.pip["properties"]["publicIPAddressVersion"].clone();
            let cfg = body["properties"]["ipConfigurations"]
                .as_array_mut()
                .unwrap()
                .iter_mut()
                .find(|v| v["properties"]["privateIPAddressVersion"] == version)
                .unwrap();
            assert_eq!(cfg["properties"]["publicIPAddress"]["id"], c.pip["id"]);
            // Azure can omit primary on the secondary config in the GET after PUT.
            if cfg["properties"]["privateIPAddress"].is_null() {
                assert_eq!(cfg["properties"]["primary"], false);
                cfg["properties"].as_object_mut().unwrap().remove("primary");
            }
            cfg["id"] = json!(format!(
                "{nic_id}/ipConfigurations/{}",
                cfg["name"].as_str().unwrap()
            ));
            if c.failure != Some("no-private") && cfg["properties"]["privateIPAddress"].is_null() {
                cfg["properties"]["privateIPAddress"] = json!("fd01::42");
            }
            if c.failure != Some("no-link") {
                c.pip["properties"]["ipConfiguration"] = json!({"id":cfg["id"]});
            }
            if c.failure == Some("lost-peer") {
                body["properties"]["ipConfigurations"][0]["properties"]["publicIPAddress"] =
                    Value::Null;
            }
            c.nic = body;
        } else {
            let version = body["properties"]["publicIPAddressVersion"]
                .as_str()
                .unwrap();
            assert!(matches!(version, "IPv4" | "IPv6"));
            assert!(id.starts_with(&format!(
                "{BASE}/publicIPAddresses/awspanel-{}-",
                version.to_ascii_lowercase()
            )));
            assert_eq!(body["properties"]["publicIPAllocationMethod"], "Static");
            assert_eq!(body["zones"], json!(["1"]));
            c.writes.push(version.to_ascii_lowercase());
            let ip = if version == "IPv4" {
                "192.0.2.6"
            } else {
                "2001:db8::5"
            };
            body["id"] = json!(id);
            body["etag"] = json!("ip-1");
            body["properties"]["resourceGuid"] = json!("new-ip");
            body["properties"]["ipAddress"] = json!(ip);
            body["properties"]["provisioningState"] = json!("Succeeded");
            c.pip = body;
            if c.failure == Some("concurrent") {
                c.nic["etag"] = json!("other-change");
            }
        }
        Ok(json!({}))
    });
    (client, target, state)
}

#[tokio::test]
async fn ipv6_with_or_without_public_ipv4_keeps_original_config_and_other_subnets() {
    for public_v4 in [false, true] {
        let (client, target, state) = setup(public_v4);
        let (before, plan, _) = inspect(&client, &target).await.unwrap();
        let other = state.lock().unwrap().vnet["properties"]["subnets"][1].clone();
        assert!(state.lock().unwrap().writes.is_empty());
        assert!(plan.network_prefix.as_ref().unwrap().starts_with("fd"));
        assert!(plan.subnet_prefix.as_ref().unwrap().ends_with("/64"));
        let result = perform(&client, &target, plan).await.unwrap();
        assert_eq!(result["ipv6"], "2001:db8::5");
        assert!(inspect(&client, &target).await.is_err());
        let c = state.lock().unwrap();
        assert_eq!(c.writes, ["vnet", "ipv6", "nic"]);
        let configs = &c.nic["properties"]["ipConfigurations"];
        assert_eq!(&configs[0], before.v4());
        assert_eq!(configs[1]["name"], "ipconfig-v6");
        assert!(configs[1]["properties"].get("primary").is_none());
        assert_eq!(
            c.nic["properties"]["networkSecurityGroup"]["id"],
            "keep-nsg"
        );
        let subnets = &c.vnet["properties"]["subnets"];
        assert_eq!(subnets[1], other);
        assert!(subnets[0]["properties"].get("addressPrefix").is_none());
        assert_eq!(
            subnets[0]["properties"]["addressPrefixes"][0],
            "10.0.0.0/24"
        );
        assert_eq!(subnets[0]["properties"]["routeTable"]["id"], "keep-routes");
    }
}

#[tokio::test]
async fn ipv6_uses_free_subnet_inside_existing_range_or_rejects_exhaustion() {
    let (client, target, state) = setup(false);
    {
        let mut c = state.lock().unwrap();
        let props = &mut c.vnet["properties"];
        props["addressSpace"]["addressPrefixes"] = json!(["10.0.0.0/16", "fd01:2::/64"]);
        props["subnets"][1]["properties"] = json!({"provisioningState":"Succeeded","addressPrefixes":["10.0.1.0/24","fd01:2::/64"]});
    }
    assert!(inspect(&client, &target).await.is_err());
    state.lock().unwrap().vnet["properties"]["addressSpace"]["addressPrefixes"][1] =
        json!("fd01:2::/48");
    let (_, plan, _) = inspect(&client, &target).await.unwrap();
    assert_eq!(plan.subnet_prefix.as_deref(), Some("fd01:2:0:1::/64"));
    assert!(plan.network_prefix.is_none());
    perform(&client, &target, plan).await.unwrap();
    assert_eq!(state.lock().unwrap().writes, ["subnet", "ipv6", "nic"]);
}

#[tokio::test]
async fn ipv6_reuses_dual_stack_subnet_and_existing_private_config_in_either_order() {
    for existing in [false, true] {
        let (client, target, state) = setup(true);
        {
            let mut c = state.lock().unwrap();
            c.vnet["properties"]["addressSpace"]["addressPrefixes"] =
                json!(["10.0.0.0/16", "fd01::/48"]);
            c.vnet["properties"]["subnets"][0]["properties"] = json!({"provisioningState":"Succeeded","addressPrefixes":["10.0.0.0/24","fd01::/64"]});
            if existing {
                let configs = c.nic["properties"]["ipConfigurations"]
                    .as_array_mut()
                    .unwrap();
                let subnet = configs[0]["properties"]["subnet"].clone();
                configs.insert(0,json!({"name":"existing","properties":{"subnet":subnet,"privateIPAddressVersion":"IPv6","primary":false,"privateIPAddress":"fd01::8"}}));
            }
        }
        let (_, plan, _) = inspect(&client, &target).await.unwrap();
        assert_eq!(plan.add_config, !existing);
        assert!(plan.subnet_prefix.is_none());
        perform(&client, &target, plan).await.unwrap();
        let c = state.lock().unwrap();
        assert_eq!(c.writes, ["ipv6", "nic"]);
        let configs = &c.nic["properties"]["ipConfigurations"];
        assert_eq!(configs.as_array().unwrap().len(), 2);
        if existing {
            assert_eq!(configs[0]["properties"]["privateIPAddress"], "fd01::8");
        }
    }
}

#[tokio::test]
async fn ipv6_rejects_changed_resources_untrusted_plans_and_complex_networks_before_writes() {
    for reason in [
        "nic",
        "vm",
        "extra-nic",
        "peered",
        "delegated",
        "tampered",
        "etag",
        "subscription",
    ] {
        let (client, target, state) = setup(false);
        let (_, mut plan, _) = inspect(&client, &target).await.unwrap();
        {
            let mut c = state.lock().unwrap();
            match reason {
                "nic" => c.nic["etag"] = json!("other"),
                "vm" => c.vm["properties"]["vmId"] = json!("replacement"),
                "extra-nic" => {
                    c.vm["properties"]["networkProfile"]["networkInterfaces"] = json!([{}, {}])
                }
                "peered" => c.vnet["properties"]["virtualNetworkPeerings"] = json!([{}]),
                "delegated" => {
                    c.vnet["properties"]["subnets"][0]["properties"]["delegations"] = json!([{}])
                }
                "tampered" => plan.subnet_prefix = Some("fd00:1::/64".into()),
                "etag" => c.vnet["etag"] = json!("other"),
                "subscription" => {
                    let other = BASE.replace("/sub/", "/other/");
                    c.nic["properties"]["ipConfigurations"][0]["properties"]["subnet"]["id"] =
                        json!(format!("{other}/virtualNetworks/v/subnets/default"));
                }
                _ => unreachable!(),
            }
        }
        assert!(perform(&client, &target, plan).await.is_err(), "{reason}");
        assert!(state.lock().unwrap().writes.is_empty());
    }
}

#[tokio::test]
async fn ipv6_only_cleans_its_own_idle_address_after_definite_failure() {
    for reason in [
        "rejected",
        "replaced",
        "timeout",
        "concurrent",
        "no-link",
        "no-private",
    ] {
        let (client, target, state) = setup(false);
        let (_, plan, _) = inspect(&client, &target).await.unwrap();
        state.lock().unwrap().failure = Some(reason);
        let error = perform(&client, &target, plan).await.unwrap_err();
        let c = state.lock().unwrap();
        let clean = matches!(reason, "concurrent" | "rejected");
        assert_eq!(c.pip.is_null(), clean, "{reason}");
        assert_eq!(error.code == "AzureUnconfirmed", !clean);
        assert_eq!(c.writes.contains(&"release".to_string()), clean);
        assert_eq!(
            c.writes.contains(&"nic".to_string()),
            reason != "concurrent"
        );
        assert!(error.message.contains("网段将保留"));
        if !clean {
            assert!(error.message.contains("awspanel-ipv6-"));
        }
    }
}

#[tokio::test]
async fn ipv6_stops_before_allocation_if_subnet_verification_fails() {
    let (client, target, state) = setup(false);
    let (_, plan, _) = inspect(&client, &target).await.unwrap();
    state.lock().unwrap().failure = Some("lost-range");
    let error = perform(&client, &target, plan).await.unwrap_err();
    assert_eq!(error.code, "AzureUnconfirmed");
    assert_eq!(state.lock().unwrap().writes, ["vnet"]);
}

fn with_public_v6(c: &mut Cloud) -> Value {
    let configs = c.nic["properties"]["ipConfigurations"]
        .as_array_mut()
        .unwrap();
    let subnet = configs[0]["properties"]["subnet"].clone();
    let v6 = json!({"name":"second","properties":{"subnet":subnet,"privateIPAddressVersion":"IPv6",
        "privateIPAddress":"fd01::8","publicIPAddress":{"id":format!("{BASE}/publicIPAddresses/keep-v6"),"properties":{"deleteOption":"Delete"}}}});
    configs.insert(0, v6.clone());
    v6
}

#[tokio::test]
async fn ipv4_uses_primary_config_and_preserves_optional_ipv6_without_network_changes() {
    for dual in [false, true] {
        let (client, target, state) = setup(false);
        let existing = dual.then(|| with_public_v6(&mut state.lock().unwrap()));
        let (before, plan) = inspect_v4(&client, &target).await.unwrap();
        assert!(state.lock().unwrap().writes.is_empty());
        assert_eq!(plan.private_ipv4.to_string(), "10.0.0.5");
        let result = perform_v4(&client, &target, plan).await.unwrap();
        assert_eq!(result, json!({"state":"Succeeded","ipv4":"192.0.2.6"}));
        assert!(inspect_v4(&client, &target).await.is_err());
        let c = state.lock().unwrap();
        assert_eq!(c.writes, ["ipv4", "nic"]);
        let mut expected = before.nic.clone();
        expected["properties"]["ipConfigurations"][before.ipv4]["properties"]["publicIPAddress"] =
            json!({"id":c.pip["id"]});
        assert_eq!(c.nic, expected);
        if let Some(v6) = existing {
            assert_eq!(c.nic["properties"]["ipConfigurations"][0], v6);
        }
    }
}

#[tokio::test]
async fn ipv4_stale_or_occupied_targets_never_create_a_billable_address() {
    let (client, target, _) = setup(true);
    assert!(inspect_v4(&client, &target).await.is_err());
    for reason in ["bound", "missing", "vm", "etag", "multiple", "tampered"] {
        let (client, target, state) = setup(false);
        let (_, mut plan) = inspect_v4(&client, &target).await.unwrap();
        {
            let mut c = state.lock().unwrap();
            let primary = &mut c.nic["properties"]["ipConfigurations"][0]["properties"];
            match reason {
                "bound" => primary["publicIPAddress"] = json!({"id":"already-bound"}),
                "missing" => primary["privateIPAddress"] = Value::Null,
                "vm" => c.vm["properties"]["vmId"] = json!("other-vm"),
                "etag" => c.nic["etag"] = json!("new"),
                "multiple" => {
                    c.vm["properties"]["networkProfile"]["networkInterfaces"] = json!([{}, {}])
                }
                "tampered" => plan.subnet = "other".into(),
                _ => unreachable!(),
            }
        }
        assert!(
            perform_v4(&client, &target, plan).await.is_err(),
            "{reason}"
        );
        assert!(state.lock().unwrap().writes.is_empty());
    }
}

#[tokio::test]
async fn ipv4_cleanup_requires_definite_failure_and_verified_idle_ownership() {
    for reason in [
        "rejected",
        "replaced",
        "timeout",
        "concurrent",
        "no-link",
        "lost-peer",
    ] {
        let (client, target, state) = setup(false);
        with_public_v6(&mut state.lock().unwrap());
        let (_, plan) = inspect_v4(&client, &target).await.unwrap();
        state.lock().unwrap().failure = Some(reason);
        let err = perform_v4(&client, &target, plan).await.unwrap_err();
        let c = state.lock().unwrap();
        let clean = matches!(reason, "rejected" | "concurrent");
        assert_eq!(err.code == "AzureUnconfirmed", !clean, "{reason}");
        assert_eq!(c.pip.is_null(), clean);
        assert_eq!(c.writes.contains(&"release".to_string()), clean);
        if !clean {
            assert!(err.message.contains("awspanel-ipv4-"));
        }
    }
}

#[tokio::test]
async fn ipv4_recovery_accepts_running_vm_with_ready_nic_during_extension_updates() {
    for status in ["Updating", "Failed"] {
        let (client, target, state) = setup(false);
        {
            let mut c = state.lock().unwrap();
            with_public_v6(&mut c);
            c.vm["properties"]["provisioningState"] = json!(status);
            c.vm["properties"]["instanceView"]["vmAgent"]["statuses"] =
                json!([{"code":"ProvisioningState/Unavailable"}]);
        }
        assert!(interface(&client, &target, Family::V6).await.is_err());
        let (_, plan) = inspect_v4(&client, &target).await.unwrap();
        perform_v4(&client, &target, plan).await.unwrap();
        assert_eq!(state.lock().unwrap().writes, ["ipv4", "nic"]);
    }
}

#[tokio::test]
async fn ipv4_recovery_rejects_transitions_and_incomplete_networks() {
    for reason in ["deleting", "stopping", "nic", "config"] {
        let (client, target, state) = setup(false);
        let (_, plan) = inspect_v4(&client, &target).await.unwrap();
        {
            let mut c = state.lock().unwrap();
            c.vm["properties"]["provisioningState"] = json!("Updating");
            match reason {
                "deleting" => c.vm["properties"]["provisioningState"] = json!("Deleting"),
                "stopping" => {
                    c.vm["properties"]["instanceView"]["statuses"][0]["code"] =
                        json!("PowerState/stopping")
                }
                "nic" => c.nic["properties"]["provisioningState"] = json!("Updating"),
                "config" => {
                    c.nic["properties"]["ipConfigurations"][0]["properties"]["provisioningState"] =
                        json!("Updating")
                }
                _ => unreachable!(),
            }
        }
        assert!(
            perform_v4(&client, &target, plan).await.is_err(),
            "{reason}"
        );
        assert!(state.lock().unwrap().writes.is_empty());
    }
}
