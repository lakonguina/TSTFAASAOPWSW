//! Shared Cloud Account, SSRF guard, and BigQuery stats query helpers
//! reused across Android (`dorabora_core_ffi`) and Linux PC (`dorabora_daemon`).

use std::net::IpAddr;

pub const DEFAULT_CLOUD_API_URL: &str = "https://europe-west1-dorabora.cloudfunctions.net/api";
pub const REQUIRED_TERMS_VERSION: &str = "2026-12-23";
pub const CLOUD_SYNC_BATCH_MAX: u32 = 500;
pub const CLOUD_SYNC_MAX_ROUNDS: u32 = 10;

/// Returns `true` when `hostname` resolves to an empty, loopback, link-local,
/// RFC1918 private, ULA, or mDNS/internal host that must never be fetched.
pub fn is_blocked_ssrf_host(hostname: &str) -> bool {
    let h = hostname
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_ascii_lowercase();
    if h.is_empty()
        || h == "localhost"
        || h.ends_with(".localhost")
        || h.ends_with(".local")
        || h.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = h.parse::<IpAddr>() {
        return is_private_or_loopback_ip(ip);
    }
    false
}

fn is_private_or_loopback_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => {
            let oct = v4.octets();
            oct[0] == 0
                || v4.is_loopback()
                || v4.is_private()
                || v4.is_link_local()
                || v4.is_broadcast()
                || v4.is_multicast()
                || (oct[0] == 100 && (64..=127).contains(&oct[1]))
        }
        IpAddr::V6(v6) => {
            if let Some(mapped) = v6.to_ipv4_mapped() {
                return is_private_or_loopback_ip(IpAddr::V4(mapped));
            }
            let seg0 = v6.segments()[0];
            v6.is_loopback()
                || v6.is_unspecified()
                || v6.is_multicast()
                || (seg0 & 0xffc0) == 0xfe80
                || (seg0 & 0xfe00) == 0xfc00
        }
    }
}

/// Validates a custom or default Cloud API base URL (`""` means use default;
/// non-empty URLs must use `https://` with a public non-SSRF host).
pub fn is_allowed_cloud_api_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return true;
    }
    let Some(rest) = trimmed.strip_prefix("https://") else {
        return false;
    };
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return false;
    }
    let host = if let Some(bracketed) = authority.strip_prefix('[') {
        bracketed.split(']').next().unwrap_or("")
    } else {
        authority.split(':').next().unwrap_or("")
    };
    !host.is_empty() && !is_blocked_ssrf_host(host)
}

/// Normalizes a Cloud API base URL, falling back to [`DEFAULT_CLOUD_API_URL`]
/// if blank or invalid and stripping trailing slashes.
pub fn normalize_cloud_api_url(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() || !is_allowed_cloud_api_url(trimmed) {
        DEFAULT_CLOUD_API_URL.to_string()
    } else {
        trimmed.to_string()
    }
}

/// Builds a canonical URL query string for `GET /v1/stats/overview`.
pub fn build_stats_overview_query(days: i32, platform: &str, state: &str) -> String {
    let clamped_days = days.clamp(1, 365);
    let norm_platform = match platform.trim().to_ascii_lowercase().as_str() {
        "linux" => "linux",
        "android" => "android",
        _ => "all",
    };
    let norm_state = match state.trim().to_ascii_lowercase().as_str() {
        "all" => "all",
        _ => "active",
    };
    format!("days={clamped_days}&platform={norm_platform}&state={norm_state}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_private_loopback_and_metadata_ssrf_hosts() {
        assert!(is_blocked_ssrf_host(""));
        assert!(is_blocked_ssrf_host("localhost"));
        assert!(is_blocked_ssrf_host("router.local"));
        assert!(is_blocked_ssrf_host("metadata.google.internal"));
        assert!(is_blocked_ssrf_host("127.0.0.1"));
        assert!(is_blocked_ssrf_host("10.0.0.5"));
        assert!(is_blocked_ssrf_host("172.16.4.1"));
        assert!(is_blocked_ssrf_host("192.168.1.1"));
        assert!(is_blocked_ssrf_host("169.254.169.254"));
        assert!(is_blocked_ssrf_host("[::1]"));
        assert!(is_blocked_ssrf_host("[::ffff:127.0.0.1]"));
        assert!(is_blocked_ssrf_host("fd00::1"));
        assert!(!is_blocked_ssrf_host("raw.githubusercontent.com"));
        assert!(!is_blocked_ssrf_host(
            "europe-west1-dorabora.cloudfunctions.net"
        ));
    }

    #[test]
    fn normalizes_cloud_api_urls_and_stats_queries() {
        assert!(is_allowed_cloud_api_url(""));
        assert!(is_allowed_cloud_api_url(DEFAULT_CLOUD_API_URL));
        assert!(!is_allowed_cloud_api_url(
            "http://europe-west1-dorabora.cloudfunctions.net/api"
        ));
        assert!(!is_allowed_cloud_api_url("https://127.0.0.1:8080/api"));
        assert!(!is_allowed_cloud_api_url("https://169.254.169.254/latest"));
        assert_eq!(normalize_cloud_api_url(""), DEFAULT_CLOUD_API_URL);
        assert_eq!(
            normalize_cloud_api_url("https://api.dorabora.app/v1///"),
            "https://api.dorabora.app/v1"
        );
        assert_eq!(
            normalize_cloud_api_url("http://insecure.example.com"),
            DEFAULT_CLOUD_API_URL
        );
        assert_eq!(
            build_stats_overview_query(7, "linux", "active"),
            "days=7&platform=linux&state=active"
        );
        assert_eq!(
            build_stats_overview_query(0, "unknown", "weird"),
            "days=1&platform=all&state=active"
        );
    }
}
