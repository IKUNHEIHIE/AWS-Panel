use super::{
    client::*,
    machines::{power, Target},
    *,
};
use reqwest::Method;

fn profile(vm: &Value) -> Result<Value, AppError> {
    let p = &vm["properties"];
    let storage = &p["storageProfile"];
    let os = &storage["osDisk"];
    let login = &p["osProfile"];
    let ssh_only = login["linuxConfiguration"]["disablePasswordAuthentication"] == true;
    let image = &storage["imageReference"];
    let disk = os["managedDisk"]["id"].as_str();
    let action = os["deleteOption"].as_str().unwrap_or("Detach");
    let user = login["adminUsername"].as_str().filter(|s| !s.is_empty());
    let state = power(&p["instanceView"]);
    if p["provisioningState"] != "Succeeded"
        || !matches!(state, "deallocated" | "stopped" | "running")
    {
        return Err(AppError::bad_request("请等待虚拟机进入稳定状态"));
    }
    let disks: Vec<_> = storage["dataDisks"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|d| json!({"name":d["name"],"lun":d["lun"],"id":d["managedDisk"]["id"]}))
        .collect();
    let linux = os["osType"] == "Linux";
    let can_reimage = linux
        && os["createOption"] == "FromImage"
        && disk.is_some()
        && os["diffDiskSettings"].is_null()
        && image["offer"].is_string()
        && user.is_some()
        && matches!(action, "Detach" | "Delete")
        && (!ssh_only
            || login["linuxConfiguration"]["ssh"]["publicKeys"]
                .as_array()
                .is_some_and(|ks| !ks.is_empty()));
    Ok(
        json!({"state":state,"size":p["hardwareProfile"]["vmSize"],"spot":p["priority"]=="Spot",
        "user":user,"ssh_only":ssh_only,"can_reset":linux && user.is_some() && state=="running",
        "can_reimage":can_reimage,"image":image["offer"],"sku":image["sku"],
        "os_disk":disk,"os_action":action,"data_disks":disks}),
    )
}
async fn sizes(client: &Azure, target: &Target) -> Result<Vec<Value>, AppError> {
    let values = client
        .list(&format!("{}/vmSizes?api-version={COMPUTE}", target.path()?))
        .await?;
    Ok(values
        .iter()
        .filter(|v| v["name"].is_string())
        .map(|v| {
            json!({
                "name":v["name"], "cpu":v["numberOfCores"],
                "memory_mb":v["memoryInMB"], "max_disks":v["maxDataDiskCount"]
            })
        })
        .collect())
}
#[derive(Deserialize)]
pub(super) struct Inspect {
    #[serde(flatten)]
    target: Target,
    #[serde(default)]
    resize: bool,
}
pub(super) async fn preview(State(state): State<AppState>, Json(input): Json<Inspect>) -> Response {
    let target = input.target;
    let client = target.scope.connect(&state).await?;
    let vm = target.current(&client).await?;
    let profile = profile(&vm)?;
    let choices = if input.resize {
        sizes(&client, &target).await?
    } else {
        vec![]
    };
    Ok(Json(json!({"profile":profile,"sizes":choices})))
}
#[derive(Deserialize)]
pub(super) struct Change {
    #[serde(flatten)]
    target: Target,
    profile: Value,
    confirm: String,
    password: Option<String>,
    size: Option<String>,
    #[serde(default)]
    acknowledge: bool,
}
impl Change {
    fn validate(&self, vm: &Value) -> Result<(), AppError> {
        if self.confirm != self.target.name
            || self.target.vm_id.is_none()
            || profile(vm)? != self.profile
        {
            return Err(AppError::bad_request("虚拟机名称或配置已变化，请重新确认"));
        }
        Ok(())
    }
    fn password(&self) -> Result<&str, AppError> {
        let s = self.password.as_deref().unwrap_or_default();
        let classes = [
            s.bytes().any(|c| c.is_ascii_lowercase()),
            s.bytes().any(|c| c.is_ascii_uppercase()),
            s.bytes().any(|c| c.is_ascii_digit()),
            s.bytes().any(|c| c.is_ascii_punctuation()),
        ];
        if !(12..=72).contains(&s.len())
            || !s.bytes().all(|c| c.is_ascii_graphic())
            || classes.into_iter().filter(|x| *x).count() < 3
        {
            return Err(AppError::bad_request(
                "密码须为 12–72 位可见 ASCII 字符，包含大小写字母、数字和符号中的至少三类",
            ));
        }
        Ok(s)
    }
}

pub(super) async fn resize(State(state): State<AppState>, Json(input): Json<Change>) -> Response {
    let client = input.target.scope.connect(&state).await?;
    let path = input.target.path()?;
    state.azure_jobs.run(
        &state,
        input.target.scope.clone(),
        path.clone(),
        "Azure.ResizeVM",
        apply_resize(client, input, path),
    )
}

async fn apply_resize(client: Azure, input: Change, path: String) -> Result<Value, AppError> {
    let size = segment(input.size.as_deref().unwrap_or_default())?;
    let available = sizes(&client, &input.target).await?;
    let vm = input.target.current(&client).await?;
    input.validate(&vm)?;
    let disks = input.profile["data_disks"].as_array().map_or(0, Vec::len);
    if input.profile["size"] == size
        || !available.iter().any(|v| {
            v["name"] == size
                && v["max_disks"]
                    .as_u64()
                    .is_none_or(|max| max >= disks as u64)
        })
    {
        return Err(AppError::bad_request(
            "规格不可用或未改变，请重新查询可用规格",
        ));
    }
    client
        .complete(
            Method::PATCH,
            &format!("{path}?api-version={COMPUTE}"),
            Some(&json!({"properties":{"hardwareProfile":{"vmSize":size}}})),
        )
        .await?;
    let current = input.target.current(&client).await?;
    if current["properties"]["hardwareProfile"]["vmSize"] != size
        || current["properties"]["provisioningState"] != "Succeeded"
    {
        return Err(unconfirmed("规格变更尚未确认，请刷新核实"));
    }
    Ok(json!({"state":"Succeeded"}))
}

pub(super) async fn reset(State(state): State<AppState>, Json(input): Json<Change>) -> Response {
    provision(state, input, false).await
}
pub(super) async fn reimage(State(state): State<AppState>, Json(input): Json<Change>) -> Response {
    provision(state, input, true).await
}

fn reimage_body(input: &Change) -> Result<Value, AppError> {
    if input.profile["can_reimage"] != true || !input.acknowledge {
        return Err(AppError::bad_request(
            "仅支持从镜像创建的 Linux 托管系统盘，请确认重装影响",
        ));
    }
    if input.profile["ssh_only"] == true {
        Ok(json!({"osProfile":{}}))
    } else {
        Ok(json!({"osProfile":{"adminPassword":input.password()?}}))
    }
}
const PUBLISHER: &str = "Microsoft.OSTCExtensions";
const EXTENSION: &str = "VMAccessForLinux";
fn extension_name(extensions: &[Value]) -> Result<&str, AppError> {
    let mut name = None;
    for ext in extensions {
        let p = &ext["properties"];
        if p["type"] == EXTENSION && p["publisher"] == PUBLISHER {
            if name.is_some() {
                return Err(AppError::bad_request("发现多个 VMAccess 扩展，请先核查"));
            }
            name = Some(segment(ext["name"].as_str().unwrap_or_default())?);
        }
    }
    if name.is_none()
        && extensions.iter().any(|v| {
            v["name"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(EXTENSION))
        })
    {
        return Err(AppError::bad_request("已有同名扩展，无法安全重置"));
    }
    Ok(name.unwrap_or(EXTENSION))
}
async fn provision(state: AppState, input: Change, reinstall: bool) -> Response {
    let client = input.target.scope.connect(&state).await?;
    let path = input.target.path()?;
    let store = state.store.clone();
    let scope = input.target.scope.clone();
    let owner = scope.resolve(&state)?.account;
    let input_scope = scope.clone();
    let audit = if reinstall {
        "Azure.ReimageVM"
    } else {
        "Azure.ResetPassword"
    };
    let operation_path = path.clone();
    let task = async move {
        let vm = input.target.current(&client).await?;
        input.validate(&vm)?;
        let user = input.profile["user"]
            .as_str()
            .ok_or_else(|| AppError::bad_request("缺少管理员用户名"))?;
        let id = input.target.vm_id.as_deref().unwrap();
        let key_only = reinstall && input.profile["ssh_only"] == true;
        if reinstall {
            let body = reimage_body(&input)?;
            client
                .complete(
                    Method::POST,
                    &format!("{path}/reimage?api-version={COMPUTE}"),
                    Some(&body),
                )
                .await?;
            let after = input.target.current(&client).await?;
            let disk =
                after["properties"]["storageProfile"]["osDisk"]["managedDisk"]["id"].as_str();
            if disk.is_none()
                || disk.is_some_and(|id| {
                    id.eq_ignore_ascii_case(input.profile["os_disk"].as_str().unwrap_or_default())
                })
                || after["properties"]["provisioningState"] != "Succeeded"
            {
                return Err(unconfirmed("尚未确认新系统盘，请核对云端磁盘和登录方式"));
            }
        } else {
            if input.profile["can_reset"] != true {
                return Err(AppError::bad_request("请启动 Linux 虚拟机后重置管理员密码"));
            }
            let extensions = client
                .list(&format!("{path}/extensions?api-version={COMPUTE}"))
                .await?;
            let name = extension_name(&extensions)?;
            let ext_path = format!("{path}/extensions/{name}?api-version={COMPUTE}");
            let tag = Uuid::new_v4().to_string();
            let body = json!({"location":vm["location"],"properties":{
                "publisher":PUBLISHER,"type":EXTENSION,"typeHandlerVersion":"1.5","autoUpgradeMinorVersion":true,
                "forceUpdateTag":tag,"protectedSettings":{"username":user,"password":input.password()?}}});
            client.complete(Method::PUT, &ext_path, Some(&body)).await?;
            let ext = client.get(&ext_path).await?;
            if ext["properties"]["provisioningState"] != "Succeeded"
                || ext["properties"]["forceUpdateTag"] != tag
            {
                return Err(unconfirmed("未能确认本次密码重置，未更新托管凭证"));
            }
            input.target.current(&client).await?;
        }
        if !store
            .azure_account(&scope.account_id)
            .is_ok_and(|v| v.account.tenant == owner.tenant && v.account.app_id == owner.app_id)
        {
            return Ok(
                json!({"state":"Partial","error":"云端已完成，但账户已经变化，未同步本地凭证"}),
            );
        }
        let login = if key_only {
            store
                .azure_login(&scope.account_id, &scope.subscription, id)
                .filter(|l| l.kind == "key" && l.username == user)
        } else {
            Some(crate::models::AzureLogin {
                account_id: scope.account_id.clone(),
                subscription: scope.subscription.clone(),
                vm_id: id.into(),
                username: user.into(),
                kind: "password".into(),
                secret: input.password()?.into(),
            })
        };
        if store
            .save_azure_login(&scope.account_id, &scope.subscription, id, &path, login)
            .is_err()
        {
            return Ok(
                json!({"state":"Partial","error":"云端已完成，但托管凭证同步失败，请手动更新"}),
            );
        }
        Ok(json!({"state":"Succeeded"}))
    };
    state
        .azure_jobs
        .run(&state, input_scope, operation_path, audit, task)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::{Arc, Mutex};
    const PATH: &str =
        "/subscriptions/s/resourceGroups/g/providers/Microsoft.Compute/virtualMachines/demo";
    fn vm(size: &str) -> Value {
        json!({"id":PATH,"properties":{"vmId":"one","hardwareProfile":{"vmSize":size},"provisioningState":"Succeeded",
            "instanceView":{"statuses":[{"code":"PowerState/running"}]},
            "osProfile":{"adminUsername":"azureuser"},
            "storageProfile":{"imageReference":{"offer":"linux","sku":"ubuntu"},
                "osDisk":{"managedDisk":{"id":"disk-one"},"osType":"Linux","createOption":"FromImage","deleteOption":"Detach"},
                "dataDisks":[{"lun":1,"name":"data","managedDisk":{"id":"data-one"}}]}}})
    }
    fn input(size: &str, new: &str) -> Change {
        serde_json::from_value(
            json!({"account_id":"a","subscription":"s","group":"g","name":"demo","vm_id":"one",
          "size":new,"confirm":"demo","profile":profile(&vm(size)).unwrap()}),
        )
        .unwrap()
    }
    #[tokio::test]
    async fn resize_both_directions_with_readback_and_stale_guard() {
        for (from, to) in [
            ("Small", "Large"),
            ("Large", "Small"),
            ("Small", "Unavailable"),
        ] {
            let seen = Arc::new(Mutex::new(false));
            let writes = seen.clone();
            let client = Azure::scripted(move |method, url, body| {
                if url.contains("/vmSizes?") {
                    return Ok(json!({"value":[{"name":"Small"},{"name":"Large"}]}));
                }
                assert!(url.contains(PATH));
                let mut changed = writes.lock().unwrap();
                if method == Method::PATCH {
                    assert_eq!(
                        body,
                        Some(&json!({"properties":{"hardwareProfile":{"vmSize":to}}}))
                    );
                    *changed = true;
                    return Ok(json!({}));
                }
                assert_eq!(method, Method::GET);
                Ok(vm(if *changed { to } else { from }))
            });
            let result = apply_resize(client, input(from, to), PATH.into()).await;
            assert_eq!(result.is_ok(), to != "Unavailable");
            assert_eq!(*seen.lock().unwrap(), to != "Unavailable");
        }
        assert!(input("Small", "Large").validate(&vm("Changed")).is_err());
    }
    #[test]
    fn reimage_requires_consent_and_detects_changed_disk_policy() {
        let mut request = input("Small", "Large");
        request.password = Some("Only-for-tests-123".into());
        assert!(reimage_body(&request).is_err());
        request.acknowledge = true;
        let mut observed = vm("Small");
        request.validate(&observed).unwrap();
        assert!(reimage_body(&request).unwrap()["osProfile"]["adminPassword"].is_string());
        observed["properties"]["storageProfile"]["osDisk"]["deleteOption"] = json!("Delete");
        assert!(request.validate(&observed).is_err());
        observed["properties"]["osProfile"]["linuxConfiguration"] =
            json!({"disablePasswordAuthentication":true,"ssh":{"publicKeys":[{"keyData":"demo"}]}});
        request.profile = profile(&observed).unwrap();
        assert!(reimage_body(&request).unwrap()["osProfile"]["adminPassword"].is_null());
    }
    #[test]
    fn refuses_unrelated_vm_extension_collision() {
        assert!(extension_name(&[
            json!({"name":"vmaccessforlinux","properties":{"publisher":"other"}})
        ])
        .is_err());
        assert_eq!(
            extension_name(&[
                json!({"name":"previous","properties":{"publisher":PUBLISHER,"type":EXTENSION}})
            ])
            .unwrap(),
            "previous"
        );
    }
}
