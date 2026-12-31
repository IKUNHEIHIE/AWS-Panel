use super::{region, Azure};
use chrono::{DateTime, SecondsFormat, Utc};
use futures::{stream, StreamExt};
use reqwest::StatusCode;
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    time::Duration,
};

#[derive(Default)]
pub(super) struct Traffic {
    incoming: Option<f64>,
    outgoing: Option<f64>,
    billable_only: bool,
}

impl Traffic {
    pub(super) fn apply(&self, vm: &mut Value) {
        vm["traffic_in_bytes"] = json!(self.incoming);
        vm["traffic_out_bytes"] = json!(self.outgoing);
        if self.billable_only {
            vm["traffic_billable_only"] = json!(true);
        }
        // A missing direction is not zero. Don't present a partial sum as a total.
        vm["traffic_total_bytes"] = json!(self.incoming.zip(self.outgoing).map(|(i, o)| i + o));
    }
}

#[derive(Clone, Copy)]
enum Metrics {
    All,
    Billable,
}

impl Metrics {
    fn names(self) -> (&'static str, &'static str) {
        match self {
            Self::All => ("Network In Total", "Network Out Total"),
            Self::Billable => ("Network In", "Network Out"),
        }
    }
}

fn query(subscription: &str, location: &str, end: DateTime<Utc>, metrics: Metrics) -> String {
    let start = end - chrono::Duration::days(30);
    let iso = |time: DateTime<Utc>| time.to_rfc3339_opts(SecondsFormat::Secs, true);
    let (incoming, outgoing) = metrics.names();
    let names = format!("{incoming},{outgoing}").replace(' ', "%20");
    // Splitting on Microsoft.ResourceId is essential: otherwise Monitor returns
    // a single regional sum. FULL gives one total per metric and VM.
    format!(
        "/subscriptions/{subscription}/providers/Microsoft.Insights/metrics?api-version=2021-05-01\
         &region={location}&metricnamespace=microsoft.compute/virtualmachines\
         &metricnames={names}&aggregation=Total\
         &timespan={}/{}&interval=FULL&$filter=Microsoft.ResourceId%20eq%20%27*%27&top=1000",
        iso(start),
        iso(end)
    )
}

fn resource_id(series: &Value) -> Option<String> {
    let metadata = series
        .get("metadatavalues")
        .or_else(|| series.get("metadataValues"))?;
    let item = metadata.as_array()?.iter().find(|m| {
        m["name"]["value"]
            .as_str()
            .is_some_and(|v| v.eq_ignore_ascii_case("Microsoft.ResourceId"))
    })?;
    Some(item["value"].as_str()?.to_lowercase())
}

fn merge(
    response: &Value,
    metrics: Metrics,
    requested: &HashSet<String>,
    results: &mut HashMap<String, Traffic>,
) {
    let (in_name, out_name) = metrics.names();
    for metric in response["value"].as_array().into_iter().flatten() {
        if metric["unit"] != "Bytes" || metric["errorCode"].as_str().is_some_and(|c| c != "Success")
        {
            continue;
        }
        let incoming = match metric["name"]["value"].as_str() {
            Some(name) if name == in_name => true,
            Some(name) if name == out_name => false,
            _ => continue,
        };
        for series in metric["timeseries"].as_array().into_iter().flatten() {
            let Some(id) = resource_id(series).filter(|id| requested.contains(id)) else {
                continue;
            };
            let Some(data) = series["data"].as_array() else {
                continue;
            };
            let [point] = data.as_slice() else { continue };
            let Some(total) = point["total"]
                .as_f64()
                .filter(|n| n.is_finite() && *n >= 0.0)
            else {
                continue;
            };
            let bytes = results.entry(id).or_default();
            bytes.billable_only = matches!(metrics, Metrics::Billable);
            if incoming {
                bytes.incoming = Some(total);
            } else {
                bytes.outgoing = Some(total);
            }
        }
    }
}

pub(super) async fn fetch(
    client: &Azure,
    subscription: &str,
    vms: &[Value],
) -> HashMap<String, Traffic> {
    let mut regions: BTreeMap<String, HashSet<String>> = BTreeMap::new();
    let prefix = format!("/subscriptions/{subscription}/resourcegroups/");
    for vm in vms {
        let (Some(location), Some(id)) = (vm["location"].as_str(), vm["id"].as_str()) else {
            continue;
        };
        let location = location.to_ascii_lowercase();
        let id = id.to_lowercase();
        if region(&location).is_ok() && id.starts_with(&prefix) {
            regions.entry(location).or_default().insert(id);
        }
    }
    let end = Utc::now();
    let mut results = HashMap::new();
    let mut requests = stream::iter(regions)
        .map(|(location, ids)| async move {
            let read = |metrics| query(subscription, &location, end, metrics);
            let response = client.get(&read(Metrics::All)).await;
            // Some Azure regions/subscriptions expose only the legacy billable
            // metrics. Never mix the two, or retry throttling/permission errors.
            match response {
                Err(e) if matches!(e.status, StatusCode::BAD_REQUEST | StatusCode::NOT_FOUND) => (
                    ids,
                    Metrics::Billable,
                    client.get(&read(Metrics::Billable)).await,
                ),
                _ => (ids, Metrics::All, response),
            }
        })
        .buffer_unordered(4);
    // One deadline for the whole inventory, not a separate wait per region.
    // Keep completed regions if another is slow, throttled or inaccessible.
    let _ = tokio::time::timeout(Duration::from_secs(5), async {
        while let Some((ids, metrics, response)) = requests.next().await {
            if let Ok(data) = response {
                merge(&data, metrics, &ids, &mut results);
            }
        }
    })
    .await;
    results
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::error::AppError;

    const VM: &str =
        "/subscriptions/s/resourcegroups/one/providers/microsoft.compute/virtualmachines/vm";

    fn metric(name: &str, total: Value) -> Value {
        json!({
            "name": {"value": name},
            "unit": "Bytes",
            "timeseries": [{
                "metadataValues": [{"name": {"value": "microsoft.resourceid"}, "value": VM}],
                "data": [{"total": total}]
            }]
        })
    }

    #[test]
    fn missing_or_invalid_direction_never_becomes_a_total() {
        let outbound = metric("Network Out Total", json!(20));
        let mut failed = outbound.clone();
        failed["errorCode"] = json!("BadRequest");
        let mut regional = outbound.clone();
        regional["timeseries"][0]["metadataValues"] = json!([]);
        let mut wrong_unit = outbound.clone();
        wrong_unit["unit"] = json!("Count");
        let mut ambiguous = outbound;
        ambiguous["timeseries"][0]["data"] = json!([{"total":3},{"total":4}]);
        let response = json!({"value":[
            metric("Network In Total", json!(0)), failed, regional, wrong_unit, ambiguous,
            metric("Network Out Total", Value::Null), metric("Network Out Total", json!(-1)),
            metric("Network Out", json!(9))
        ]});
        let mut results = HashMap::new();
        merge(
            &response,
            Metrics::All,
            &HashSet::from([VM.into()]),
            &mut results,
        );
        let mut row = json!({});
        results[VM].apply(&mut row);
        assert_eq!(row["traffic_in_bytes"], 0.0);
        assert!(row["traffic_out_bytes"].is_null());
        assert!(row["traffic_total_bytes"].is_null());
        assert!(row.get("traffic_billable_only").is_none());
    }

    #[tokio::test]
    async fn unsupported_metrics_use_a_labeled_billable_pair_for_the_same_window() {
        use std::sync::Mutex;
        let span = Mutex::new(None);
        let client = Azure::scripted(move |_, url, _| {
            let parsed = url::Url::parse(url).unwrap();
            let args: HashMap<_, _> = parsed.query_pairs().into_owned().collect();
            assert_eq!(args["interval"], "FULL");
            let mut first = span.lock().unwrap();
            if first.is_none() {
                assert_eq!(args["metricnames"], "Network In Total,Network Out Total");
                *first = Some(args["timespan"].clone());
                return Err(AppError::bad_request("Unsupported metrics"));
            }
            assert_eq!(first.as_ref().unwrap(), &args["timespan"]);
            assert_eq!(args["metricnames"], "Network In,Network Out");
            Ok(
                json!({"value":[metric("Network In",json!(12)),metric("Network Out",json!(5)),
                metric("Network Out Total",json!(24))]}),
            )
        });
        let results = fetch(&client, "s", &[json!({"id":VM,"location":"eastus"})]).await;
        let mut row = json!({});
        results[VM].apply(&mut row);
        assert_eq!(row["traffic_billable_only"], true);
        assert_eq!(row["traffic_total_bytes"], 17.0);
    }

    #[tokio::test]
    async fn no_monitor_calls_for_empty_or_out_of_scope_rows() {
        let client = Azure::scripted(|_, _, _| panic!("unexpected monitor request"));
        assert!(fetch(&client, "s", &[]).await.is_empty());
        let invalid = [
            json!({"id":VM, "location":"eastus&region=westus"}),
            json!({"id":VM.replace("/s/","/other/"),"location":"eastus"}),
        ];
        assert!(fetch(&client, "s", &invalid).await.is_empty());
    }
}
