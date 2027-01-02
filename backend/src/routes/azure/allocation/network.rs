//! IPv6 subnet planning. IPv4 allocations never expand a network.
use super::*;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    net::Ipv6Addr,
    sync::{Arc, LazyLock, Mutex, Weak},
};
use tokio::sync::Mutex as AsyncMutex;

pub(super) fn vnet_id(subnet: &str) -> Result<&str, AppError> {
    subnet.rsplitn(3, '/').nth(2).ok_or_else(unsupported)
}

// Different VM jobs may expand the same VNet. Keep the lock through
// revalidation and verification, without blocking unrelated networks.
pub(super) fn writer(subnet: &str) -> Result<Arc<AsyncMutex<()>>, AppError> {
    type Writers = HashMap<String, Weak<AsyncMutex<()>>>;
    static WRITERS: LazyLock<Mutex<Writers>> = LazyLock::new(Mutex::default);
    let id = vnet_id(subnet)?.to_ascii_lowercase();
    let mut writers = WRITERS.lock().unwrap();
    writers.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = writers.get(&id).and_then(Weak::upgrade) {
        return Ok(lock);
    }
    let lock = Arc::new(AsyncMutex::new(()));
    writers.insert(id, Arc::downgrade(&lock));
    Ok(lock)
}

fn unsupported() -> AppError {
    AppError::bad_request("无法安全扩展此网络，请先在 Azure 中配置双栈子网")
}

fn prefixes(props: &Value) -> Result<Vec<String>, AppError> {
    let mut values = Vec::new();
    if let Some(prefix) = props["addressPrefix"].as_str() {
        values.push(prefix.to_owned());
    }
    if !props["addressPrefixes"].is_null() {
        for item in props["addressPrefixes"]
            .as_array()
            .ok_or_else(unsupported)?
        {
            let prefix = item.as_str().ok_or_else(unsupported)?;
            if !values.iter().any(|v| v == prefix) {
                values.push(prefix.to_owned());
            }
        }
    }
    if values.is_empty() {
        return Err(unsupported());
    }
    Ok(values)
}

fn range(prefix: &str) -> Result<(u64, u64), AppError> {
    let (addr, bits) = prefix.split_once('/').ok_or_else(unsupported)?;
    let addr = u128::from(addr.parse::<Ipv6Addr>().map_err(|_| unsupported())?);
    let bits = bits.parse::<u32>().map_err(|_| unsupported())?;
    if !(1..=64).contains(&bits) || addr << bits != 0 {
        return Err(unsupported());
    }
    let first = (addr >> 64) as u64;
    Ok((first, first | ((1u64 << (64 - bits)) - 1)))
}

// Allocate a stable private /48 only when the VNet has no IPv6 space.
// The preview and the write must independently compute the same prefix.
fn private_prefix(id: &str) -> String {
    let digest = Sha256::digest(id.to_ascii_lowercase().as_bytes());
    let mut bytes = [0u8; 16];
    bytes[0] = 0xfd;
    bytes[1..6].copy_from_slice(&digest[..5]);
    format!("{}/48", Ipv6Addr::from(bytes))
}

fn populated(p: &Value, key: &str) -> bool {
    !p[key].is_null() && !p[key].as_array().is_some_and(Vec::is_empty)
}

pub(super) struct Update {
    pub path: String,
    pub body: Value,
    ranges: Vec<String>,
}

impl Update {
    pub fn applied(&self, subnet: &Value) -> bool {
        prefixes(&subnet["properties"]).is_ok_and(|actual| {
            self.ranges
                .iter()
                .all(|expected| actual.iter().any(|v| v.eq_ignore_ascii_case(expected)))
        })
    }
}

// Keep the original IPv4 ranges, NSGs, routes, other subnets and VNet settings.
// When address space already exists, only PUT the selected subnet.
pub(super) fn plan(
    mut vnet: Value,
    subnet: &str,
    subscription: &str,
    plan: &mut Plan,
) -> Result<Option<Update>, AppError> {
    let subnet_path = firewall::subnet_path(subscription, subnet)?;
    let id = vnet_id(subnet)?;
    let path = resource_path(id, subscription, "vnet")?;
    check_resource(&vnet, id)?;
    let p = &vnet["properties"];
    let subnets = p["subnets"].as_array().ok_or_else(unsupported)?;
    let index = subnets
        .iter()
        .position(|s| same(&s["id"], subnet))
        .ok_or_else(unsupported)?;
    let selected = &subnets[index];
    check_resource(selected, subnet)?;
    let props = &selected["properties"];
    let mut ranges = prefixes(props)?;
    plan.vnet_etag = Some(etag(&vnet)?.into());
    plan.subnet_etag = Some(etag(selected)?.into());
    if ranges.iter().any(|s| s.contains(':')) {
        return Ok(None);
    }
    if [
        "delegations",
        "serviceAssociationLinks",
        "resourceNavigationLinks",
        "ipAllocations",
    ]
    .iter()
    .any(|k| populated(props, k))
        || [
            "GatewaySubnet",
            "AzureBastionSubnet",
            "AzureFirewallSubnet",
            "AzureFirewallManagementSubnet",
            "RouteServerSubnet",
        ]
        .iter()
        .any(|n| {
            selected["name"]
                .as_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(n))
        })
    {
        return Err(unsupported());
    }
    let mut spaces = prefixes(&p["addressSpace"])?;
    let mut used = BTreeSet::new();
    for s in subnets {
        for cidr in prefixes(&s["properties"])?
            .into_iter()
            .filter(|s| s.contains(':'))
        {
            let (first, last) = range(&cidr)?;
            if first != last {
                return Err(unsupported());
            }
            used.insert(first);
        }
    }
    if !spaces.iter().any(|s| s.contains(':')) {
        if !used.is_empty()
            || populated(p, "virtualNetworkPeerings")
            || populated(p, "ipAllocations")
            || subnets.iter().any(|s| {
                populated(&s["properties"], "resourceNavigationLinks")
                    || s["properties"]["provisioningState"] != "Succeeded"
            })
        {
            return Err(unsupported());
        }
        let prefix = private_prefix(id);
        spaces.push(prefix.clone());
        plan.network_prefix = Some(prefix);
    }
    let mut free = None;
    for space in spaces.iter().filter(|s| s.contains(':')) {
        let (first, last) = range(space)?;
        // The first available /64 is at most used.len() slots from the start.
        if let Some(candidate) = (first..=last).find(|n| !used.contains(n)) {
            free = Some(candidate);
            break;
        }
    }
    let first = free.ok_or_else(|| {
        AppError::bad_request("虚拟网络没有可用的 IPv6 /64 子网，请先扩展地址空间")
    })?;
    let prefix = format!("{}/64", Ipv6Addr::from((first as u128) << 64));
    ranges.push(prefix.clone());
    plan.subnet_prefix = Some(prefix);
    let selected = &mut vnet["properties"]["subnets"][index];
    selected["properties"]
        .as_object_mut()
        .ok_or_else(unsupported)?
        .remove("addressPrefix");
    selected["properties"]["addressPrefixes"] = json!(ranges);
    if plan.network_prefix.is_none() {
        return Ok(Some(Update {
            path: subnet_path,
            body: selected.take(),
            ranges,
        }));
    }
    vnet["properties"]["addressSpace"]["addressPrefixes"] = json!(spaces);
    Ok(Some(Update {
        path,
        body: vnet,
        ranges,
    }))
}
