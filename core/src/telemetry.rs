//! Cross-platform activity telemetry tracker (PC + Android).
//!
//! Collects sanitized, privacy-preserving screen-time, active/open app, and active/open tab
//! sessions with exact hour-boundary splitting, deterministic `event_id` generation for
//! idempotent cloud sync, and bounded offline persistence.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::fs;
use std::io;
use std::path::Path;

pub const TELEMETRY_SCHEMA_VERSION: u32 = 1;
pub const MAX_QUEUED_EVENTS: usize = 5_000;
pub const MAX_SEGMENT_MS: i64 = 15 * 60 * 1_000; // Flush long sessions every 15 minutes
pub const MAX_SAMPLE_GAP_MS: i64 = 90_000; // Treat >90s gap (sleep/suspend) as a new session
const MAX_PATH_CHARS: usize = 256;
const MAX_TITLE_CHARS: usize = 120;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityPlatform {
    Linux,
    Android,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    App,
    Web,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityState {
    Active,
    Open,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TelemetryConfig {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default = "default_true")]
    pub capture_page_titles: bool,
    #[serde(default)]
    pub excluded_domains: BTreeSet<String>,
}

fn default_true() -> bool {
    true
}

impl Default for TelemetryConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        }
    }
}

/// One completed or flushed activity segment ready for BigQuery batch ingestion.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActivityEvent {
    pub event_id: String,
    pub schema_version: u32,
    pub device_id: String,
    pub platform: ActivityPlatform,
    pub kind: ActivityKind,
    pub state: ActivityState,
    pub started_at_ms: i64,
    pub ended_at_ms: i64,
    pub duration_sec: u32,
    pub timezone: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_title: Option<String>,
    #[serde(default = "default_extra")]
    pub extra: Value,
}

fn default_extra() -> Value {
    Value::Object(serde_json::Map::new())
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSample {
    pub app_id: String,
    #[serde(default)]
    pub app_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSample {
    pub url: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub incognito: bool,
}

/// Periodic point-in-time snapshot reported by the OS host (Desktop Electron/daemon or Android).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct ActivitySample {
    #[serde(default)]
    pub is_user_idle: bool,
    #[serde(default)]
    pub timezone: String,
    #[serde(default)]
    pub active_app: Option<AppSample>,
    #[serde(default)]
    pub open_apps: Vec<AppSample>,
    #[serde(default)]
    pub active_tab: Option<TabSample>,
    #[serde(default)]
    pub open_tabs: Vec<TabSample>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizedWebTarget {
    pub host: String,
    pub path: String,
    pub page_title: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
struct SegmentKey {
    kind: ActivityKind,
    state: ActivityState,
    app_id: Option<String>,
    host: Option<String>,
    path: Option<String>,
}

#[derive(Debug, Clone)]
struct OpenSegment {
    started_at_ms: i64,
    last_seen_ms: i64,
    timezone: String,
    app_label: Option<String>,
    page_title: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedQueue {
    events: VecDeque<ActivityEvent>,
}

/// Coalesces periodic OS/browser samples into clean, sanitized, hour-bounded [ActivityEvent]s
/// stored in a bounded offline ring buffer until acknowledged by the cloud ingestion API.
#[derive(Debug)]
pub struct ActivityTracker {
    device_id: String,
    platform: ActivityPlatform,
    config: TelemetryConfig,
    open_segments: BTreeMap<SegmentKey, OpenSegment>,
    queue: VecDeque<ActivityEvent>,
    last_sample_ms: Option<i64>,
}

impl ActivityTracker {
    pub fn new(device_id: String, platform: ActivityPlatform, config: TelemetryConfig) -> Self {
        Self {
            device_id,
            platform,
            config,
            open_segments: BTreeMap::new(),
            queue: VecDeque::new(),
            last_sample_ms: None,
        }
    }

    pub fn load_queue(&mut self, path: &Path) -> io::Result<()> {
        if !path.exists() {
            return Ok(());
        }
        let raw = fs::read_to_string(path)?;
        if raw.trim().is_empty() {
            return Ok(());
        }
        if let Ok(parsed) = serde_json::from_str::<PersistedQueue>(&raw) {
            self.queue = parsed.events;
            while self.queue.len() > MAX_QUEUED_EVENTS {
                self.queue.pop_front();
            }
        }
        Ok(())
    }

    pub fn save_queue(&self, path: &Path) -> io::Result<()> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        let payload = PersistedQueue {
            events: self.queue.clone(),
        };
        let bytes = serde_json::to_vec(&payload)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        let tmp = path.with_extension("json.tmp");
        fs::write(&tmp, bytes)?;
        fs::rename(&tmp, path)?;
        Ok(())
    }

    pub fn config(&self) -> &TelemetryConfig {
        &self.config
    }

    pub fn set_config(&mut self, config: TelemetryConfig, now_ms: i64) {
        if !config.enabled && self.config.enabled {
            self.flush_all(now_ms);
        }
        self.config = config;
    }

    pub fn queued_count(&self) -> usize {
        self.queue.len()
    }

    /// Returns up to `max` oldest queued events without removing them (for retry-safe sync).
    pub fn peek_batch(&self, max: usize) -> Vec<ActivityEvent> {
        self.queue.iter().take(max).cloned().collect()
    }

    /// Removes acknowledged `event_id`s from the offline queue after successful cloud sync.
    pub fn ack_events(&mut self, event_ids: &[String]) -> usize {
        if event_ids.is_empty() {
            return 0;
        }
        let acked: HashSet<&str> = event_ids.iter().map(String::as_str).collect();
        let before = self.queue.len();
        self.queue.retain(|e| !acked.contains(e.event_id.as_str()));
        before - self.queue.len()
    }

    /// Processes a periodic sample taken at `now_ms`.
    /// Returns the number of newly finalized events appended to the offline queue.
    pub fn record_sample(&mut self, now_ms: i64, sample: &ActivitySample) -> usize {
        if !self.config.enabled {
            return 0;
        }
        let before_queue = self.queue.len();

        // Detect suspend/sleep gap: close stale segments at their last known timestamp first.
        if let Some(prev_ms) = self.last_sample_ms {
            if now_ms - prev_ms > MAX_SAMPLE_GAP_MS || now_ms < prev_ms {
                self.close_all_at_last_seen();
            }
        }
        self.last_sample_ms = Some(now_ms);

        let tz = if sample.timezone.trim().is_empty() {
            "UTC".to_string()
        } else {
            truncate_chars(sample.timezone.trim(), 64)
        };

        let mut present: BTreeMap<SegmentKey, (Option<String>, Option<String>)> = BTreeMap::new();

        // 1. Single active focus invariant (only when user is not idle):
        // At any instant on one device, a human has AT MOST ONE active focus target.
        // If a trackable web tab is active inside TSTF, attribute 100% of that active time
        // to the website (`kind = web`) instead of double-counting it as `app: tstfaasaopwsw`.
        if !sample.is_user_idle {
            let active_web = sample
                .active_tab
                .as_ref()
                .and_then(|tab| sanitize_web_target(tab, &self.config));

            if let Some(target) = active_web {
                let key = SegmentKey {
                    kind: ActivityKind::Web,
                    state: ActivityState::Active,
                    app_id: None,
                    host: Some(target.host),
                    path: Some(target.path),
                };
                present.insert(key, (None, target.page_title));
            } else if let Some(ref app) = sample.active_app {
                if let Some(clean_id) = sanitize_app_id(&app.app_id) {
                    let key = SegmentKey {
                        kind: ActivityKind::App,
                        state: ActivityState::Active,
                        app_id: Some(clean_id),
                        host: None,
                        path: None,
                    };
                    let label = app
                        .app_label
                        .as_deref()
                        .map(|s| truncate_chars(s.trim(), 120))
                        .filter(|s| !s.is_empty());
                    present.insert(key, (label, None));
                }
            }
        }

        // 2. Open apps (background + foreground apps currently running on device).
        for app in &sample.open_apps {
            if let Some(clean_id) = sanitize_app_id(&app.app_id) {
                let key = SegmentKey {
                    kind: ActivityKind::App,
                    state: ActivityState::Open,
                    app_id: Some(clean_id),
                    host: None,
                    path: None,
                };
                let label = app
                    .app_label
                    .as_deref()
                    .map(|s| truncate_chars(s.trim(), 120))
                    .filter(|s| !s.is_empty());
                present.entry(key).or_insert((label, None));
            }
        }

        // 3. All open web tabs (deduplicated per host+path).
        for tab in &sample.open_tabs {
            if let Some(target) = sanitize_web_target(tab, &self.config) {
                let key = SegmentKey {
                    kind: ActivityKind::Web,
                    state: ActivityState::Open,
                    app_id: None,
                    host: Some(target.host),
                    path: Some(target.path),
                };
                present.entry(key).or_insert((None, target.page_title));
            }
        }

        // Finalize segments that disappeared in this sample.
        let disappeared: Vec<SegmentKey> = self
            .open_segments
            .keys()
            .filter(|k| !present.contains_key(*k))
            .cloned()
            .collect();
        for key in disappeared {
            if let Some(seg) = self.open_segments.remove(&key) {
                self.emit_segment(&key, &seg, now_ms);
            }
        }

        // Update continuing segments (splitting cleanly at UTC clock-hour or MAX_SEGMENT_MS)
        // and open new segments for newly present targets.
        for (key, (app_label, page_title)) in present {
            if let Some(seg) = self.open_segments.get_mut(&key) {
                let crossed_hour = hour_bucket(seg.started_at_ms) != hour_bucket(now_ms);
                let reached_cap = now_ms - seg.started_at_ms >= MAX_SEGMENT_MS;
                if crossed_hour || reached_cap {
                    let split_at = if crossed_hour {
                        next_hour_boundary_ms(seg.started_at_ms).min(now_ms)
                    } else {
                        now_ms
                    };
                    let finished = seg.clone();
                    seg.started_at_ms = split_at;
                    seg.last_seen_ms = now_ms;
                    seg.timezone = tz.clone();
                    if app_label.is_some() {
                        seg.app_label = app_label;
                    }
                    if page_title.is_some() {
                        seg.page_title = page_title;
                    }
                    self.emit_segment(&key, &finished, split_at);
                } else {
                    seg.last_seen_ms = now_ms;
                    if app_label.is_some() {
                        seg.app_label = app_label;
                    }
                    if page_title.is_some() {
                        seg.page_title = page_title;
                    }
                }
            } else {
                self.open_segments.insert(
                    key,
                    OpenSegment {
                        started_at_ms: now_ms,
                        last_seen_ms: now_ms,
                        timezone: tz.clone(),
                        app_label,
                        page_title,
                    },
                );
            }
        }

        self.queue.len().saturating_sub(before_queue)
    }

    /// Flushes all open segments up to `now_ms` (e.g. on clean shutdown or sync tick),
    /// clamping across sleep/suspend gaps (> `MAX_SAMPLE_GAP_MS`) so idle sleep never counts.
    pub fn flush_all(&mut self, now_ms: i64) -> usize {
        let before = self.queue.len();
        let keys: Vec<SegmentKey> = self.open_segments.keys().cloned().collect();
        for key in keys {
            if let Some(seg) = self.open_segments.remove(&key) {
                let end =
                    if now_ms - seg.last_seen_ms > MAX_SAMPLE_GAP_MS || now_ms < seg.last_seen_ms {
                        seg.last_seen_ms
                    } else {
                        now_ms
                    };
                self.emit_segment(&key, &seg, end);
            }
        }
        self.queue.len().saturating_sub(before)
    }

    fn close_all_at_last_seen(&mut self) {
        let keys: Vec<SegmentKey> = self.open_segments.keys().cloned().collect();
        for key in keys {
            if let Some(seg) = self.open_segments.remove(&key) {
                self.emit_segment(&key, &seg, seg.last_seen_ms);
            }
        }
    }

    fn emit_segment(&mut self, key: &SegmentKey, seg: &OpenSegment, raw_end_ms: i64) {
        let end_ms = raw_end_ms.max(seg.started_at_ms);
        let duration_ms = end_ms - seg.started_at_ms;
        // Skip zero-duration single-point glimpses (< 1s).
        if duration_ms < 1_000 {
            return;
        }
        // Split across hour boundaries if a long interval spanned >1 hour.
        let mut cursor = seg.started_at_ms;
        while cursor < end_ms {
            let boundary = next_hour_boundary_ms(cursor).min(end_ms);
            let slice_sec = ((boundary - cursor) / 1_000) as u32;
            if slice_sec > 0 {
                let event_id = deterministic_event_id(
                    &self.device_id,
                    cursor,
                    key.kind,
                    key.state,
                    key.app_id.as_deref().unwrap_or(""),
                    key.host.as_deref().unwrap_or(""),
                    key.path.as_deref().unwrap_or(""),
                );
                let event = ActivityEvent {
                    event_id,
                    schema_version: TELEMETRY_SCHEMA_VERSION,
                    device_id: self.device_id.clone(),
                    platform: self.platform,
                    kind: key.kind,
                    state: key.state,
                    started_at_ms: cursor,
                    ended_at_ms: boundary,
                    duration_sec: slice_sec,
                    timezone: seg.timezone.clone(),
                    app_id: key.app_id.clone(),
                    app_label: seg.app_label.clone(),
                    host: key.host.clone(),
                    path: key.path.clone(),
                    page_title: seg.page_title.clone(),
                    extra: default_extra(),
                };
                self.push_event(event);
            }
            cursor = boundary;
        }
    }

    fn push_event(&mut self, event: ActivityEvent) {
        if self.queue.len() >= MAX_QUEUED_EVENTS {
            self.queue.pop_front();
        }
        self.queue.push_back(event);
    }
}

/// Sanitizes a browser tab into `(host, clean_path, optional_title)` or `None` if private/excluded.
///
/// Privacy invariants:
/// - Incognito tabs are NEVER recorded.
/// - Only `http://` and `https://` URLs are recorded (never `tst://`, `file://`, `about:`, `data:`).
/// - Localhost, loopback IPs, `.local` hosts, and user-excluded domains are NEVER recorded.
/// - All query parameters (`?...`) and URL fragments (`#...`) are stripped to prevent secret leakage.
pub fn sanitize_web_target(
    tab: &TabSample,
    config: &TelemetryConfig,
) -> Option<SanitizedWebTarget> {
    if tab.incognito {
        return None;
    }
    let raw = tab.url.trim();
    let rest = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))?;
    if rest.is_empty() {
        return None;
    }

    let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..authority_end];
    // Strip optional userinfo (`user:pass@host`) and port (`host:8080`).
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    let host_raw = if host_port.starts_with('[') {
        host_port
            .split(']')
            .next()
            .unwrap_or("")
            .trim_start_matches('[')
    } else {
        host_port.split(':').next().unwrap_or("")
    };
    let host = host_raw.trim().trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty()
        || is_private_host(&host)
        || is_excluded_host(&host, &config.excluded_domains)
    {
        return None;
    }

    let after_authority = &rest[authority_end..];
    let raw_path = if after_authority.starts_with('/') {
        let path_end = after_authority
            .find(['?', '#'])
            .unwrap_or(after_authority.len());
        &after_authority[..path_end]
    } else {
        "/"
    };
    let clean_path = if raw_path.is_empty() {
        "/".to_string()
    } else {
        truncate_chars(raw_path, MAX_PATH_CHARS)
    };

    let page_title = if config.capture_page_titles {
        tab.title
            .as_deref()
            .map(|t| truncate_chars(t.trim(), MAX_TITLE_CHARS))
            .filter(|t| !t.is_empty())
    } else {
        None
    };

    Some(SanitizedWebTarget {
        host,
        path: clean_path,
        page_title,
    })
}

fn sanitize_app_id(raw: &str) -> Option<String> {
    let clean = raw.trim().to_ascii_lowercase();
    if clean.is_empty() {
        None
    } else {
        Some(truncate_chars(&clean, 128))
    }
}

fn is_private_host(host: &str) -> bool {
    if host == "localhost"
        || host == "127.0.0.1"
        || host == "::1"
        || host == "0.0.0.0"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return true;
    }
    // Reject raw IPv4 RFC1918 / loopback addresses (10.x, 192.168.x, 172.16-31.x, 127.x).
    let octets: Vec<u8> = host
        .split('.')
        .filter_map(|p| p.parse::<u8>().ok())
        .collect();
    if octets.len() == 4 {
        return octets[0] == 10
            || octets[0] == 127
            || (octets[0] == 192 && octets[1] == 168)
            || (octets[0] == 172 && (16..=31).contains(&octets[1]));
    }
    false
}

fn is_excluded_host(host: &str, excluded: &BTreeSet<String>) -> bool {
    excluded.iter().any(|rule| {
        let r = rule.trim().trim_start_matches("www.").to_ascii_lowercase();
        !r.is_empty() && (host == r || host.ends_with(&format!(".{r}")))
    })
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    input.chars().take(max_chars).collect()
}

fn hour_bucket(ts_ms: i64) -> i64 {
    ts_ms.div_euclid(3_600_000)
}

fn next_hour_boundary_ms(ts_ms: i64) -> i64 {
    (hour_bucket(ts_ms) + 1) * 3_600_000
}

/// Deterministic 128-bit FNV-1a hex identifier for idempotent BigQuery deduplication.
fn deterministic_event_id(
    device_id: &str,
    started_at_ms: i64,
    kind: ActivityKind,
    state: ActivityState,
    app_id: &str,
    host: &str,
    path: &str,
) -> String {
    const FNV_OFFSET: u128 = 0x6c62272e07bb0142_62b821756295c58d;
    const FNV_PRIME: u128 = 0x0000000001000000_000000000000013b;
    let mut hash = FNV_OFFSET;
    let mut feed = |bytes: &[u8]| {
        for &b in bytes {
            hash ^= b as u128;
            hash = hash.wrapping_mul(FNV_PRIME);
        }
        hash ^= 0x1f;
        hash = hash.wrapping_mul(FNV_PRIME);
    };
    feed(device_id.as_bytes());
    feed(&started_at_ms.to_be_bytes());
    feed(match kind {
        ActivityKind::App => b"app",
        ActivityKind::Web => b"web",
    });
    feed(match state {
        ActivityState::Active => b"active",
        ActivityState::Open => b"open",
    });
    feed(app_id.as_bytes());
    feed(host.as_bytes());
    feed(path.as_bytes());
    format!("{hash:032x}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_urls_and_strips_sensitive_queries_and_private_hosts() {
        let mut cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::from(["mybank.fr".to_string()]),
        };

        let ok = sanitize_web_target(
            &TabSample {
                url: "https://GitHub.com/lakonguina/TSTFAASAOPWSW?token=secret123#readme".into(),
                title: Some("  TSTFAASAOPWSW Repo  ".into()),
                incognito: false,
            },
            &cfg,
        )
        .expect("public https URL should sanitize");
        assert_eq!(ok.host, "github.com");
        assert_eq!(ok.path, "/lakonguina/TSTFAASAOPWSW");
        assert_eq!(ok.page_title.as_deref(), Some("TSTFAASAOPWSW Repo"));

        // Incognito, localhost, private IP, internal schemes, and excluded domains are dropped.
        assert!(sanitize_web_target(
            &TabSample {
                url: "https://github.com/a".into(),
                title: None,
                incognito: true
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "http://localhost:3000/admin".into(),
                title: None,
                incognito: false
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "http://192.168.1.42/router".into(),
                title: None,
                incognito: false
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "https://portal.mybank.fr/accounts".into(),
                title: None,
                incognito: false
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "tst://settings".into(),
                title: None,
                incognito: false
            },
            &cfg
        )
        .is_none());

        // Respect capture_page_titles = false.
        cfg.capture_page_titles = false;
        let no_title = sanitize_web_target(
            &TabSample {
                url: "https://youtube.com/watch?v=abc".into(),
                title: Some("Secret Video".into()),
                incognito: false,
            },
            &cfg,
        )
        .unwrap();
        assert_eq!(no_title.path, "/watch");
        assert_eq!(no_title.page_title, None);
    }

    #[test]
    fn coalesces_active_and_open_targets_and_splits_clock_hours() {
        let cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        };
        let mut tracker = ActivityTracker::new("linux-1".into(), ActivityPlatform::Linux, cfg);

        // 13:59:00 UTC -> 14:01:00 UTC (crosses exact hour boundary at 14:00:00 UTC).
        let t0 = 1_700_000_000_000_i64 - (1_700_000_000_000_i64 % 3_600_000) + 3_540_000;
        let t1 = t0 + 30_000; // 13:59:30
        let t2 = t0 + 90_000; // 14:00:30 (crossed hour boundary!)
        let t3 = t0 + 120_000; // 14:01:00

        let sample = ActivitySample {
            is_user_idle: false,
            timezone: "Europe/Paris".into(),
            active_app: Some(AppSample {
                app_id: "tstfaasaopwsw".into(),
                app_label: Some("TSTFAASAOPWSW".into()),
            }),
            open_apps: vec![
                AppSample {
                    app_id: "tstfaasaopwsw".into(),
                    app_label: Some("TSTFAASAOPWSW".into()),
                },
                AppSample {
                    app_id: "code".into(),
                    app_label: Some("VS Code".into()),
                },
            ],
            active_tab: Some(TabSample {
                url: "https://github.com/lakonguina/TSTFAASAOPWSW".into(),
                title: Some("TSTFAASAOPWSW".into()),
                incognito: false,
            }),
            open_tabs: vec![
                TabSample {
                    url: "https://github.com/lakonguina/TSTFAASAOPWSW".into(),
                    title: Some("TSTFAASAOPWSW".into()),
                    incognito: false,
                },
                TabSample {
                    url: "https://music.youtube.com/watch?v=123".into(),
                    title: Some("Workout Mix".into()),
                    incognito: false,
                },
            ],
        };

        tracker.record_sample(t0, &sample);
        tracker.record_sample(t1, &sample);
        tracker.record_sample(t2, &sample);
        tracker.flush_all(t3);

        let events = tracker.peek_batch(100);
        let active_web: Vec<&ActivityEvent> = events
            .iter()
            .filter(|e| e.kind == ActivityKind::Web && e.state == ActivityState::Active)
            .collect();
        assert_eq!(active_web.len(), 2, "must split cleanly at hour boundary");
        assert_eq!(active_web[0].duration_sec, 60);
        assert_eq!(active_web[1].duration_sec, 60);

        let open_yt: Vec<&ActivityEvent> = events
            .iter()
            .filter(|e| e.host.as_deref() == Some("music.youtube.com"))
            .collect();
        assert_eq!(open_yt.len(), 2);
        assert!(open_yt.iter().all(|e| e.state == ActivityState::Open));

        let open_vscode: Vec<&ActivityEvent> = events
            .iter()
            .filter(|e| e.app_id.as_deref() == Some("code"))
            .collect();
        assert_eq!(open_vscode.len(), 2);
        assert!(open_vscode.iter().all(|e| e.state == ActivityState::Open));

        // Ack removes exactly acknowledged events.
        let ids: Vec<String> = events.iter().take(2).map(|e| e.event_id.clone()).collect();
        assert_eq!(tracker.ack_events(&ids), 2);
        assert_eq!(tracker.queued_count(), events.len() - 2);
    }

    #[test]
    fn user_idle_pauses_active_time_while_keeping_open_apps() {
        let cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        };
        let mut tracker = ActivityTracker::new("linux-1".into(), ActivityPlatform::Linux, cfg);
        let base = 1_700_002_800_000_i64; // aligned on hour boundary

        let active_sample = ActivitySample {
            is_user_idle: false,
            timezone: "Europe/Paris".into(),
            active_app: Some(AppSample {
                app_id: "code".into(),
                app_label: Some("VS Code".into()),
            }),
            open_apps: vec![AppSample {
                app_id: "code".into(),
                app_label: Some("VS Code".into()),
            }],
            active_tab: None,
            open_tabs: vec![],
        };
        let idle_sample = ActivitySample {
            is_user_idle: true,
            ..active_sample.clone()
        };

        tracker.record_sample(base, &active_sample);
        tracker.record_sample(base + 30_000, &idle_sample);
        tracker.flush_all(base + 60_000);

        let events = tracker.peek_batch(50);
        let active_code: u32 = events
            .iter()
            .filter(|e| e.app_id.as_deref() == Some("code") && e.state == ActivityState::Active)
            .map(|e| e.duration_sec)
            .sum();
        let open_code: u32 = events
            .iter()
            .filter(|e| e.app_id.as_deref() == Some("code") && e.state == ActivityState::Open)
            .map(|e| e.duration_sec)
            .sum();
        assert_eq!(active_code, 30);
        assert_eq!(open_code, 60);
    }

    #[test]
    fn active_web_tab_does_not_double_count_browser_app() {
        let cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        };
        let mut tracker = ActivityTracker::new("linux-1".into(), ActivityPlatform::Linux, cfg);
        let base = 1_700_002_800_000_i64;

        let browsing_sample = ActivitySample {
            is_user_idle: false,
            timezone: "Europe/Paris".into(),
            active_app: Some(AppSample {
                app_id: "tstfaasaopwsw".into(),
                app_label: Some("TSTFAASAOPWSW".into()),
            }),
            open_apps: vec![AppSample {
                app_id: "tstfaasaopwsw".into(),
                app_label: Some("TSTFAASAOPWSW".into()),
            }],
            active_tab: Some(TabSample {
                url: "https://youtube.com/watch?v=abc".into(),
                title: Some("Video".into()),
                incognito: false,
            }),
            open_tabs: vec![],
        };
        let internal_sample = ActivitySample {
            active_tab: Some(TabSample {
                url: "tst://settings".into(),
                title: Some("Settings".into()),
                incognito: false,
            }),
            ..browsing_sample.clone()
        };

        tracker.record_sample(base, &browsing_sample);
        tracker.record_sample(base + 30_000, &browsing_sample);
        tracker.record_sample(base + 60_000, &internal_sample);
        tracker.flush_all(base + 90_000);

        let events = tracker.peek_batch(50);
        let active_total: u32 = events
            .iter()
            .filter(|e| e.state == ActivityState::Active)
            .map(|e| e.duration_sec)
            .sum();
        let active_web: u32 = events
            .iter()
            .filter(|e| e.state == ActivityState::Active && e.kind == ActivityKind::Web)
            .map(|e| e.duration_sec)
            .sum();
        let active_app: u32 = events
            .iter()
            .filter(|e| e.state == ActivityState::Active && e.kind == ActivityKind::App)
            .map(|e| e.duration_sec)
            .sum();

        assert_eq!(active_web, 60, "web tab gets the 60s browsing window");
        assert_eq!(
            active_app, 30,
            "browser app only gets the 30s internal-page window"
        );
        assert_eq!(
            active_total, 90,
            "total active time must never exceed elapsed wall time"
        );
    }

    #[test]
    fn flush_all_clamps_long_sleep_gap() {
        let cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        };
        let mut tracker = ActivityTracker::new("linux-1".into(), ActivityPlatform::Linux, cfg);
        let base = 1_700_002_800_000_i64;
        let sample = ActivitySample {
            is_user_idle: false,
            timezone: "Europe/Paris".into(),
            active_app: Some(AppSample {
                app_id: "code".into(),
                app_label: Some("VS Code".into()),
            }),
            open_apps: vec![],
            active_tab: None,
            open_tabs: vec![],
        };

        tracker.record_sample(base, &sample);
        tracker.record_sample(base + 15_000, &sample);
        // Simulate laptop waking up 10 hours later before next sample arrives.
        tracker.flush_all(base + 10 * 3_600_000);

        let events = tracker.peek_batch(50);
        let total: u32 = events.iter().map(|e| e.duration_sec).sum();
        assert_eq!(
            total, 15,
            "flush_all must clamp to last_seen_ms across >90s sleep gap"
        );
    }
}
