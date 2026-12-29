use super::{ec2_host, network::parse_eips_xml};
use crate::{
    aws_sigv4::{xml_child_text, xml_descendant_text, AwsClient},
    error::AppError,
};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
pub(super) struct ConfirmedAddress {
    pub instance_id: String,
    pub allocation_id: String,
    pub association_id: String,
}

pub(super) struct RegionalEc2<'a>(pub &'a AwsClient, pub &'a str);

pub(super) trait Query {
    async fn call(&self, action: &str, params: &[(String, String)]) -> Result<String, AppError>;
}

impl Query for RegionalEc2<'_> {
    async fn call(&self, action: &str, params: &[(String, String)]) -> Result<String, AppError> {
        self.0
            .query_xml(
                "ec2",
                self.1,
                &ec2_host(self.1),
                "2016-11-15",
                action,
                params,
            )
            .await
    }
}

fn changed() -> AppError {
    AppError::bad_request("弹性 IP 的绑定或归属已变化，或无法确认。请刷新后重新核对")
}

async fn current(client: &impl Query, id: &str) -> Result<Value, AppError> {
    if id.trim().is_empty() {
        return Err(changed());
    }
    let xml = client
        .call("DescribeAddresses", &[("AllocationId.1".into(), id.into())])
        .await?;
    let mut items = parse_eips_xml(&xml, &HashMap::new())?;
    if items.len() != 1
        || items[0]["allocation_id"] != id
        || !items[0]["public_ip"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
    {
        return Err(changed());
    }
    Ok(items.remove(0))
}

pub(super) struct Allocation {
    pub id: String,
    pub ip: String,
}

pub(super) async fn allocate(client: &impl Query) -> Result<Allocation, AppError> {
    let xml = client
        .call("AllocateAddress", &[("Domain".into(), "vpc".into())])
        .await?;
    let doc = roxmltree::Document::parse(&xml).ok();
    let root = doc.as_ref().map(|doc| doc.root_element());
    let id = root
        .and_then(|n| xml_descendant_text(n, "allocationId"))
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| {
            AppError::internal("未能确认弹性 IP 分配结果，请先查询地址列表，避免重复申请")
        })?;
    let ip = root
        .and_then(|n| xml_descendant_text(n, "publicIp"))
        .unwrap_or_default();
    Ok(Allocation { id, ip })
}

pub(super) enum Target<'a> {
    Instance(&'a str),
    Interface(&'a str, &'a str),
}

pub(super) async fn associate(
    client: &impl Query,
    id: &str,
    target: Target<'_>,
) -> Result<String, AppError> {
    let mut params = vec![
        ("AllocationId".into(), id.to_owned()),
        // An idle address may have been attached since the list was loaded.
        ("AllowReassociation".into(), "false".into()),
    ];
    match target {
        Target::Instance(instance) => params.push(("InstanceId".into(), instance.into())),
        Target::Interface(eni, ip) => {
            params.push(("NetworkInterfaceId".into(), eni.into()));
            params.push(("PrivateIpAddress".into(), ip.into()));
        }
    }
    let xml = client.call("AssociateAddress", &params).await?;
    roxmltree::Document::parse(&xml)
        .ok()
        .and_then(|d| xml_descendant_text(d.root_element(), "associationId"))
        .filter(|id| !id.trim().is_empty())
        .ok_or_else(changed)
}

impl Allocation {
    pub async fn bind(&self, client: &impl Query, target: Target<'_>) -> Result<String, AppError> {
        associate(client, &self.id, target).await.map_err(|err| {
            AppError::aws(502, "EIP_BIND_UNCONFIRMED", format!(
                "已分配弹性 IP {} ({})，绑定未确认（{}）。地址可能继续计费，请先在 VPC 的弹性 IP 列表核对，避免重复申请。",
                self.ip, self.id, err.code
            ))
        })
    }
}

// ReleaseAddress can implicitly detach an address in the default VPC.
// Never pass it a stale allocation without first verifying it is unbound.
pub(super) async fn release(
    client: &impl Query,
    id: &str,
    association: Option<&str>,
    instance: Option<&str>,
) -> Result<(), AppError> {
    let mut item = current(client, id).await?;
    if let Some(assoc) = association.filter(|a| !a.is_empty()) {
        if item["association_id"] != assoc || instance.is_some_and(|iid| item["instance_id"] != iid)
        {
            return Err(changed());
        }
        client
            .call(
                "DisassociateAddress",
                &[("AssociationId".into(), assoc.into())],
            )
            .await?;
        item = current(client, id).await?;
    }
    if item["is_attached"] != false {
        return Err(changed());
    }
    client
        .call("ReleaseAddress", &[("AllocationId".into(), id.into())])
        .await?;
    Ok(())
}

// Only detach the association returned to this rotation. Without its receipt,
// cleanup is limited to an address that AWS confirms is still idle.
pub(super) async fn rotate_temporary(ec2: &impl Query, iid: &str) -> Result<String, AppError> {
    let temp = allocate(ec2).await?;
    let cleanup = || {
        AppError::aws(
            502,
            "EIP_CLEANUP_UNCONFIRMED",
            format!(
                "临时弹性 IP {} ({}) 的释放未确认，请在 VPC 的弹性 IP 列表核对后再操作。",
                temp.ip, temp.id
            ),
        )
    };
    match associate(ec2, &temp.id, Target::Instance(iid)).await {
        Ok(assoc) => release(ec2, &temp.id, Some(&assoc), Some(iid))
            .await
            .map_err(|_| cleanup())?,
        Err(err) => {
            // A lost acknowledgement may mean it was actually attached.
            release(ec2, &temp.id, None, None)
                .await
                .map_err(|_| cleanup())?;
            return Err(err);
        }
    }
    Ok(temp.ip)
}

pub(super) struct Termination {
    pub confirmed: HashSet<String>,
    pub released: Vec<String>,
    pub unconfirmed: Vec<String>,
}

pub(super) async fn terminate(
    client: &impl Query,
    ids: &[String],
    params: &[(String, String)],
    selected: &[ConfirmedAddress],
) -> Result<Termination, AppError> {
    let mut unique = HashSet::new();
    for eip in selected {
        if !ids.contains(&eip.instance_id)
            || eip.association_id.is_empty()
            || !unique.insert(&eip.allocation_id)
        {
            return Err(changed());
        }
        let item = current(client, &eip.allocation_id).await?;
        if item["instance_id"] != eip.instance_id || item["association_id"] != eip.association_id {
            return Err(changed());
        }
    }
    let xml = client.call("TerminateInstances", params).await?;
    let doc = roxmltree::Document::parse(&xml)
        .map_err(|_| AppError::internal("终止结果未知，请核对实例及地址状态"))?;
    let mut confirmed = HashSet::new();
    for set in doc
        .root_element()
        .children()
        .filter(|n| n.has_tag_name("instancesSet"))
    {
        for item in set.children().filter(|n| n.has_tag_name("item")) {
            let state = item
                .children()
                .find(|n| n.has_tag_name("currentState"))
                .and_then(|n| xml_child_text(n, "name"));
            if matches!(state.as_deref(), Some("shutting-down" | "terminated")) {
                if let Some(id) = xml_child_text(item, "instanceId").filter(|id| ids.contains(id)) {
                    confirmed.insert(id);
                }
            }
        }
    }
    let mut released = Vec::new();
    let mut unconfirmed = Vec::new();
    for eip in selected {
        // Termination detaches the address asynchronously. Never force a detach.
        if confirmed.contains(&eip.instance_id)
            && release(client, &eip.allocation_id, None, None)
                .await
                .is_ok()
        {
            released.push(eip.allocation_id.clone());
        } else {
            unconfirmed.push(eip.allocation_id.clone());
        }
    }
    Ok(Termination {
        confirmed,
        released,
        unconfirmed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;
    struct Script(Mutex<Vec<(&'static str, &'static str)>>);
    const ATTACHED:&str="<r><addressesSet><item><allocationId>alloc</allocationId><publicIp>192.0.2.1</publicIp><associationId>assoc</associationId><instanceId>i</instanceId></item></addressesSet></r>";
    const IDLE:&str="<r><addressesSet><item><allocationId>alloc</allocationId><publicIp>192.0.2.1</publicIp></item></addressesSet></r>";
    const OK:&str="<r><instancesSet><item><instanceId>i</instanceId><currentState><name>shutting-down</name></currentState></item></instancesSet></r>";
    impl Query for Script {
        async fn call(&self, action: &str, _: &[(String, String)]) -> Result<String, AppError> {
            let (expected, result) = self.0.lock().unwrap().remove(0);
            assert_eq!(action, expected);
            if result == "denied" {
                return Err(changed());
            }
            Ok(result.to_owned())
        }
    }
    #[tokio::test]
    async fn allocated_address_survives_a_denied_or_uncertain_binding() {
        for result in ["denied", "<r/>", "incomplete"] {
            let script = Script(Mutex::new(vec![
                (
                    "AllocateAddress",
                    "<r><allocationId>alloc-demo</allocationId><publicIp>192.0.2.7</publicIp></r>",
                ),
                ("AssociateAddress", result),
            ]));
            let address = allocate(&script).await.unwrap();
            let err = address
                .bind(&script, Target::Instance("i"))
                .await
                .unwrap_err();
            assert_eq!(err.code, "EIP_BIND_UNCONFIRMED");
            assert!(err.message.contains("192.0.2.7") && err.message.contains("alloc-demo"));
        }
    }

    #[tokio::test]
    async fn association_rejects_reassignment_and_requires_a_receipt() {
        struct Guard;
        impl Query for Guard {
            async fn call(
                &self,
                action: &str,
                params: &[(String, String)],
            ) -> Result<String, AppError> {
                assert_eq!(action, "AssociateAddress");
                assert!(params.contains(&("AllowReassociation".into(), "false".into())));
                assert!(params.contains(&("AllocationId".into(), "alloc".into())));
                assert!(
                    params.contains(&("InstanceId".into(), "i".into()))
                        || (params.contains(&("NetworkInterfaceId".into(), "eni".into()))
                            && params.contains(&("PrivateIpAddress".into(), "10.0.0.1".into())))
                );
                Ok("<r><associationId>assoc</associationId></r>".to_owned())
            }
        }
        for t in [Target::Instance("i"), Target::Interface("eni", "10.0.0.1")] {
            assert_eq!(associate(&Guard, "alloc", t).await.unwrap(), "assoc");
        }
    }

    #[test]
    fn a_missing_address_list_is_not_an_empty_region() {
        for xml in [
            "truncated",
            "<r/>",
            "<r><addressesSet><item/></addressesSet></r>",
        ] {
            assert!(parse_eips_xml(xml, &HashMap::new()).is_err());
        }
        assert!(parse_eips_xml("<r><addressesSet/></r>", &HashMap::new())
            .unwrap()
            .is_empty());
    }

    #[tokio::test]
    async fn rotation_only_cleans_up_the_verified_temporary_association() {
        const ALLOC: &str = "<r><allocationId>alloc</allocationId><publicIp>192.0.2.1</publicIp></r>";
        const ASSOC: &str = "<r><associationId>assoc</associationId></r>";
        let normal = Script(Mutex::new(vec![
            ("AllocateAddress", ALLOC),
            ("AssociateAddress", ASSOC),
            ("DescribeAddresses", ATTACHED),
            ("DisassociateAddress", "ok"),
            ("DescribeAddresses", IDLE),
            ("ReleaseAddress", "ok"),
        ]));
        assert_eq!(rotate_temporary(&normal, "i").await.unwrap(), "192.0.2.1");
        assert!(normal.0.lock().unwrap().is_empty());
        for (receipt, target) in [("<r/>", "i"), (ASSOC, "another-instance")] {
            let uncertain = Script(Mutex::new(vec![
                ("AllocateAddress", ALLOC),
                ("AssociateAddress", receipt),
                ("DescribeAddresses", ATTACHED),
            ]));
            let err = rotate_temporary(&uncertain, target).await.unwrap_err();
            assert_eq!(err.code, "EIP_CLEANUP_UNCONFIRMED");
            assert!(err.message.contains("192.0.2.1"));
        }
        let denied = Script(Mutex::new(vec![
            ("AllocateAddress", ALLOC),
            ("AssociateAddress", "denied"),
            ("DescribeAddresses", IDLE),
            ("ReleaseAddress", "ok"),
        ]));
        assert!(rotate_temporary(&denied, "i").await.is_err());
        assert!(denied.0.lock().unwrap().is_empty());
    }

    fn target() -> ConfirmedAddress {
        ConfirmedAddress {
            instance_id: "i".into(),
            allocation_id: "alloc".into(),
            association_id: "assoc".into(),
        }
    }
    #[tokio::test]
    async fn protection_and_rebinding_prevent_release() {
        let denied = Script(Mutex::new(vec![
            ("DescribeAddresses", ATTACHED),
            ("TerminateInstances", "denied"),
        ]));
        assert!(terminate(&denied, &["i".into()], &[], &[target()])
            .await
            .is_err());
        let rebound = Script(Mutex::new(vec![
            ("DescribeAddresses", ATTACHED),
            ("TerminateInstances", OK),
            ("DescribeAddresses", ATTACHED),
        ]));
        let result = terminate(&rebound, &["i".into()], &[], &[target()])
            .await
            .unwrap();
        assert_eq!(result.unconfirmed, ["alloc"]);
        assert!(result.released.is_empty());
        let stale = Script(Mutex::new(vec![("DescribeAddresses", IDLE)]));
        assert!(terminate(&stale, &["i".into()], &[], &[target()])
            .await
            .is_err());
    }
    #[tokio::test]
    async fn only_verified_termination_and_detachment_allow_release() {
        let script = Script(Mutex::new(vec![
            ("DescribeAddresses", ATTACHED),
            ("TerminateInstances", OK),
            ("DescribeAddresses", IDLE),
            ("ReleaseAddress", "ok"),
        ]));
        let result = terminate(&script, &["i".into()], &[], &[target()])
            .await
            .unwrap();
        assert_eq!(result.released, ["alloc"]);
        let missing = Script(Mutex::new(vec![
            ("DescribeAddresses", ATTACHED),
            ("TerminateInstances", "<r/>"),
        ]));
        assert_eq!(
            terminate(&missing, &["i".into()], &[], &[target()])
                .await
                .unwrap()
                .unconfirmed,
            ["alloc"]
        );
    }
    #[tokio::test]
    async fn stale_idle_selection_or_failed_detach_cannot_release() {
        for association in [None, Some("old")] {
            let s = Script(Mutex::new(vec![("DescribeAddresses", ATTACHED)]));
            assert!(release(&s, "alloc", association, None).await.is_err());
        }
        let s = Script(Mutex::new(vec![
            ("DescribeAddresses", ATTACHED),
            ("DisassociateAddress", "denied"),
        ]));
        assert!(release(&s, "alloc", Some("assoc"), None).await.is_err());
    }
}
