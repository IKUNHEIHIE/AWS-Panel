mod addresses;
mod catalog_quota;
mod instances;
mod launch;
mod network;
mod recovery;
pub use recovery::review_launch;

pub use catalog_quota::*;
pub use instances::*;
pub use launch::*;
pub use network::*;

use serde::Deserialize;

pub(super) fn ec2_host(region: &str) -> String {
    format!("ec2.{region}.amazonaws.com")
}

#[derive(Deserialize)]
pub struct RegionReq {
    pub region: String,
}

#[derive(Deserialize)]
pub struct RegionQuery {
    pub region: String,
}

#[derive(Deserialize)]
pub struct CheckInstancesReq {
    pub region: String,
    #[serde(default = "default_true")]
    pub include_traffic: bool,
}

pub(super) fn default_true() -> bool {
    true
}
