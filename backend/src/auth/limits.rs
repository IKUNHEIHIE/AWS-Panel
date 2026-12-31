use axum::http::HeaderMap;
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, net::IpAddr};

const WINDOW: i64 = 60;
const GLOBAL_LIMIT: usize = 10;
const SOURCE_LIMIT: usize = 5;
const COOLDOWNS: [i64; 4] = [60, 300, 900, 1800];
const FORGET_AFTER: i64 = 3600;

pub(super) fn source_ip(peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    let peer = peer.to_canonical();
    if !peer.is_loopback() {
        return peer;
    }
    // The local proxy appends its TCP peer to X-Forwarded-For. Never use
    // the client-supplied prefix, or fall back to another untrusted header.
    let mut values = headers.get_all("x-forwarded-for").iter();
    let Some(value) = values.next() else {
        return peer;
    };
    if values.next().is_some() {
        return peer;
    }
    value
        .as_bytes()
        .rsplit(|b| *b == b',')
        .next()
        .and_then(|last| std::str::from_utf8(last).ok())
        .and_then(|last| last.trim().parse::<IpAddr>().ok())
        .map(|ip| ip.to_canonical())
        .unwrap_or(peer)
}

#[derive(Clone, Default, Serialize, Deserialize)]
pub(crate) struct LoginLimits {
    recent: Vec<i64>,
    sources: HashMap<IpAddr, Source>,
}

#[derive(Clone, Default, Serialize, Deserialize)]
struct Source {
    failures: Vec<i64>,
    level: usize,
    until: i64,
}

impl LoginLimits {
    fn global_wait(&self, now: i64) -> i64 {
        if self.recent.len() < GLOBAL_LIMIT {
            return 0;
        }
        (self.recent.iter().min().copied().unwrap() + WINDOW - now).max(0)
    }

    // Rejected requests are read-only. They cannot extend a block, grow
    // the address map, or trigger a write of the encrypted vault.
    pub(crate) fn wait(&self, ip: IpAddr, now: i64) -> i64 {
        let local = self.sources.get(&ip).map_or(0, |s| s.until - now);
        self.global_wait(now).max(local)
    }

    // The login handler serializes the check and the final outcome. The
    // global budget bounds new entries to ten per minute across all IPs.
    pub(crate) fn record(&mut self, ip: IpAddr, now: i64, ok: bool, detail: &mut String) -> i64 {
        self.recent.retain(|t| now - t < WINDOW);
        self.sources.retain(|_, s| {
            s.failures.retain(|t| now - t < WINDOW);
            if s.level > 0 && now >= s.until + FORGET_AFTER {
                s.level = 0;
                s.until = 0;
            }
            s.level > 0 || !s.failures.is_empty()
        });
        if ok {
            self.sources.remove(&ip);
            return 0;
        }
        self.recent.push(now);
        let source = self.sources.entry(ip).or_default();
        source.failures.push(now);
        if source.failures.len() >= SOURCE_LIMIT {
            source.failures.clear();
            source.level = (source.level + 1).min(COOLDOWNS.len());
            let seconds = COOLDOWNS[source.level - 1];
            source.until = now + seconds;
            detail.push_str(&format!("，此 IP 暂停登录 {seconds} 秒"));
        }
        let global = self.global_wait(now);
        if global > 0 {
            detail.push_str(&format!("，全局暂停登录 {global} 秒"));
        }
        self.wait(ip, now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    const ONE: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 7));
    const TWO: IpAddr = IpAddr::V4(std::net::Ipv4Addr::new(192, 0, 2, 8));

    #[test]
    fn proxy_uses_only_the_final_address_from_a_local_peer() {
        let proxy = "::1".parse().unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("x-real-ip", HeaderValue::from_static("192.0.2.8"));
        assert_eq!(source_ip(proxy, &headers), proxy);
        for (value, expected) in [
            ("192.0.2.8, 192.0.2.7", ONE),
            ("::ffff:192.0.2.7", ONE),
            ("2001:db8::1", "2001:db8::1".parse().unwrap()),
            ("192.0.2.7, invalid", proxy),
            ("192.0.2.7,", proxy),
        ] {
            headers.insert("x-forwarded-for", HeaderValue::from_static(value));
            assert_eq!(source_ip(proxy, &headers), expected);
            assert_eq!(source_ip(TWO, &headers), TWO);
            assert_eq!(
                source_ip("::ffff:192.0.2.8".parse().unwrap(), &headers),
                TWO
            );
        }
        headers.append("x-forwarded-for", HeaderValue::from_static("192.0.2.7"));
        assert_eq!(source_ip(proxy, &headers), proxy);
    }

    fn fail(limits: &mut LoginLimits, ip: IpAddr, time: i64) -> i64 {
        assert_eq!(limits.wait(ip, time), 0);
        limits.record(ip, time, false, &mut String::new())
    }

    fn reach_limit(limits: &mut LoginLimits, ip: IpAddr, time: i64) -> i64 {
        for _ in 0..4 {
            assert_eq!(fail(limits, ip, time), 0);
        }
        fail(limits, ip, time)
    }

    #[test]
    fn progressive_blocks_expire_automatically_and_decay_after_one_hour() {
        let mut limits = LoginLimits::default();
        let mut now = 10000;
        for duration in [60, 300, 900, 1800, 1800] {
            assert_eq!(reach_limit(&mut limits, ONE, now), duration);
            assert_eq!(limits.wait(TWO, now), 0);
            assert_eq!(limits.wait(ONE, now + duration - 1), 1);
            now += duration;
            assert_eq!(limits.wait(ONE, now), 0);
        }
        assert_eq!(reach_limit(&mut limits, ONE, now + 3600), 60);
        fail(&mut limits, TWO, now + 7400);
        assert!(!limits.sources.contains_key(&ONE));
    }

    #[test]
    fn rolling_window_preserves_global_budget_after_success() {
        let mut limits = LoginLimits::default();
        for t in 0..4 {
            fail(&mut limits, ONE, t);
        }
        limits.record(ONE, 4, true, &mut String::new());
        assert_eq!(fail(&mut limits, ONE, 5), 0);
        for _ in 0..4 {
            fail(&mut limits, TWO, 6);
        }
        let mut detail = String::new();
        assert_eq!(limits.record(ONE, 7, false, &mut detail), 53);
        assert!(detail.contains("全局"));
        assert_eq!(limits.wait("2001:db8::1".parse().unwrap(), 59), 1);
        assert_eq!(limits.wait(TWO, 60), 0);
        assert_eq!(fail(&mut limits, TWO, 60), 60);
        assert_eq!(limits.wait(ONE, 60), 1);
        assert_eq!(limits.wait(TWO, 61), 59);
    }

    #[test]
    fn success_resets_only_its_source_and_stale_failures_age_out() {
        let mut limits = LoginLimits::default();
        assert_eq!(reach_limit(&mut limits, ONE, 100), 60);
        limits.record(TWO, 110, true, &mut String::new());
        assert_eq!(limits.wait(ONE, 110), 50);
        limits.record(ONE, 160, true, &mut String::new());
        fail(&mut limits, ONE, 161);
        assert_eq!(reach_limit(&mut limits, ONE, 221), 60);
    }
}
