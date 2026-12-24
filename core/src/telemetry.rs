//! Cross-platform activity telemetry tracker (PC + Android).
//!
//! Collects sanitized, privacy-preserving screen-time, active/open app, and active/open tab
//! sessions with exact hour-boundary splitting, deterministic `event_id` generation for
//! idempotent cloud sync, and bounded offline persistence.

use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet, HashSet, VecDeque};
use std::fs;
use std::io;
use std::net::IpAddr;
use std::path::Path;

use crate::model::{PendingAction, PendingKind};
use crate::rpc::CoreRpcRequest;
use crate::store::{schedule_key_of, schedule_target_of};

pub const TELEMETRY_SCHEMA_VERSION: u32 = 2;
pub const MAX_QUEUED_EVENTS: usize = 5_000;
pub const MAX_SEGMENT_MS: i64 = 15 * 60 * 1_000; // Flush long sessions every 15 minutes
pub const MAX_SAMPLE_GAP_MS: i64 = 90_000; // Treat >90s gap (sleep/suspend) as a new session
const MAX_PATH_CHARS: usize = 256;
const MAX_TITLE_CHARS: usize = 120;
const MAX_CONTEXT_JSON_BYTES: usize = 2048;
const MAX_RECENT_DEDUPS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityPlatform {
    Linux,
    Android,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    App,
    Web,
    RuleChange,
    BlockHit,
    Unlock,
    Notification,
    ProposalDecision,
}

impl ActivityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ActivityKind::App => "app",
            ActivityKind::Web => "web",
            ActivityKind::RuleChange => "rule_change",
            ActivityKind::BlockHit => "block_hit",
            ActivityKind::Unlock => "unlock",
            ActivityKind::Notification => "notification",
            ActivityKind::ProposalDecision => "proposal_decision",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityState {
    Active,
    Open,
    Event,
}

impl ActivityState {
    pub fn as_str(self) -> &'static str {
        match self {
            ActivityState::Active => "active",
            ActivityState::Open => "open",
            ActivityState::Event => "event",
        }
    }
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

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TabSample {
    pub url: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub incognito: bool,
    /// Origin host of the navigation (e.g. `google.com`) or `"direct"` when typed/bookmarked.
    #[serde(default)]
    pub referrer_host: Option<String>,
    /// True while audio/video is actively playing in this tab.
    #[serde(default)]
    pub audible: bool,
}

/// Periodic point-in-time snapshot reported by the OS host (Desktop Electron/daemon or Android).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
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
    /// Canonical device context snapshot (`network`, `power`, `audio`, `location`, `workspace`).
    #[serde(default)]
    pub context: Option<Value>,
}

/// Zero-duration instant behavioral event (`rule_change`, `block_hit`, `unlock`, `notification`,
/// or `proposal_decision`) emitted into the same append-only BigQuery log.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InstantEventInput {
    pub kind: ActivityKind,
    #[serde(default)]
    pub timezone: String,
    #[serde(default)]
    pub app_id: Option<String>,
    #[serde(default)]
    pub app_label: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub path: Option<String>,
    #[serde(default = "default_extra")]
    pub extra: Value,
    #[serde(default)]
    pub dedup_key: Option<String>,
    #[serde(default)]
    pub dedup_window_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SanitizedWebTarget {
    pub host: String,
    pub path: String,
    pub page_title: Option<String>,
    pub referrer_host: Option<String>,
    pub audible: bool,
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
    referrer_host: Option<String>,
    audible: bool,
    context: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedQueue {
    events: VecDeque<ActivityEvent>,
}

/// Coalesces periodic OS/browser samples and instant behavioral events into clean, sanitized,
/// hour-bounded [ActivityEvent]s stored in a bounded offline ring buffer until acknowledged.
#[derive(Debug)]
pub struct ActivityTracker {
    device_id: String,
    platform: ActivityPlatform,
    config: TelemetryConfig,
    open_segments: BTreeMap<SegmentKey, OpenSegment>,
    queue: VecDeque<ActivityEvent>,
    last_sample_ms: Option<i64>,
    recent_dedups: BTreeMap<String, i64>,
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
            recent_dedups: BTreeMap::new(),
        }
    }

    pub fn device_id(&self) -> &str {
        &self.device_id
    }

    pub fn set_device_id(&mut self, device_id: String) {
        if !device_id.trim().is_empty() {
            self.device_id = device_id.trim().to_string();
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
        let sanitized_ctx = sample.context.as_ref().and_then(sanitize_context_value);

        struct PresentMeta {
            app_label: Option<String>,
            page_title: Option<String>,
            referrer_host: Option<String>,
            audible: bool,
        }

        let mut present: BTreeMap<SegmentKey, PresentMeta> = BTreeMap::new();

        // 1. Single active focus invariant (only when user is not idle):
        // At any instant on one device, a human has AT MOST ONE active focus target.
        // If a trackable web tab is active inside Dorabora, attribute 100% of that active time
        // to the website (`kind = web`) instead of double-counting it as `app: dorabora`.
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
                present.insert(
                    key,
                    PresentMeta {
                        app_label: None,
                        page_title: target.page_title,
                        referrer_host: target.referrer_host,
                        audible: target.audible,
                    },
                );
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
                    present.insert(
                        key,
                        PresentMeta {
                            app_label: label,
                            page_title: None,
                            referrer_host: None,
                            audible: false,
                        },
                    );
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
                present.entry(key).or_insert(PresentMeta {
                    app_label: label,
                    page_title: None,
                    referrer_host: None,
                    audible: false,
                });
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
                present.entry(key).or_insert(PresentMeta {
                    app_label: None,
                    page_title: target.page_title,
                    referrer_host: target.referrer_host,
                    audible: target.audible,
                });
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
        for (key, meta) in present {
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
                    if meta.app_label.is_some() {
                        seg.app_label = meta.app_label;
                    }
                    if meta.page_title.is_some() {
                        seg.page_title = meta.page_title;
                    }
                    if meta.referrer_host.is_some() && seg.referrer_host.is_none() {
                        seg.referrer_host = meta.referrer_host;
                    }
                    seg.audible = meta.audible;
                    if sanitized_ctx.is_some() {
                        seg.context = sanitized_ctx.clone();
                    }
                    self.emit_segment(&key, &finished, split_at);
                } else {
                    seg.last_seen_ms = now_ms;
                    if meta.app_label.is_some() {
                        seg.app_label = meta.app_label;
                    }
                    if meta.page_title.is_some() {
                        seg.page_title = meta.page_title;
                    }
                    if meta.referrer_host.is_some() && seg.referrer_host.is_none() {
                        seg.referrer_host = meta.referrer_host;
                    }
                    seg.audible |= meta.audible;
                    if sanitized_ctx.is_some() {
                        seg.context = sanitized_ctx.clone();
                    }
                }
            } else {
                self.open_segments.insert(
                    key,
                    OpenSegment {
                        started_at_ms: now_ms,
                        last_seen_ms: now_ms,
                        timezone: tz.clone(),
                        app_label: meta.app_label,
                        page_title: meta.page_title,
                        referrer_host: meta.referrer_host,
                        audible: meta.audible,
                        context: sanitized_ctx.clone(),
                    },
                );
            }
        }

        self.queue.len().saturating_sub(before_queue)
    }

    /// Appends a zero-duration behavioral event (`rule_change`, `block_hit`, `unlock`,
    /// `notification`, or `proposal_decision`) with optional burst deduplication.
    /// Returns `true` when the event was accepted into the offline queue.
    pub fn record_instant_event(&mut self, now_ms: i64, input: &InstantEventInput) -> bool {
        if !self.config.enabled {
            return false;
        }
        if matches!(input.kind, ActivityKind::App | ActivityKind::Web) {
            return false;
        }
        if let (Some(key), Some(window_ms)) = (&input.dedup_key, input.dedup_window_ms) {
            if window_ms > 0 {
                if let Some(&prev_ms) = self.recent_dedups.get(key) {
                    if now_ms >= prev_ms && now_ms - prev_ms < window_ms {
                        return false;
                    }
                }
                if self.recent_dedups.len() >= MAX_RECENT_DEDUPS {
                    self.recent_dedups.clear();
                }
                self.recent_dedups.insert(key.clone(), now_ms);
            }
        }

        let tz = if input.timezone.trim().is_empty() {
            "UTC".to_string()
        } else {
            truncate_chars(input.timezone.trim(), 64)
        };
        let app_id = input.app_id.as_deref().and_then(sanitize_app_id);
        let app_label = input
            .app_label
            .as_deref()
            .map(|s| truncate_chars(s.trim(), 120))
            .filter(|s| !s.is_empty());
        let host = input
            .host
            .as_deref()
            .and_then(|h| sanitize_host_only(h, &self.config));
        let path = input
            .path
            .as_deref()
            .map(|p| truncate_chars(p.trim(), MAX_PATH_CHARS))
            .filter(|p| !p.is_empty());
        let extra = sanitize_extra_value(&input.extra);

        let salt = input.dedup_key.as_deref().unwrap_or("");
        let extra_salt = if salt.is_empty() {
            serde_json::to_string(&extra).unwrap_or_default()
        } else {
            String::new()
        };
        let event_id = deterministic_event_id(
            &self.device_id,
            now_ms,
            input.kind,
            ActivityState::Event,
            app_id.as_deref().unwrap_or(""),
            host.as_deref().unwrap_or(""),
            path.as_deref().unwrap_or(""),
            if salt.is_empty() { &extra_salt } else { salt },
        );

        let event = ActivityEvent {
            event_id,
            schema_version: TELEMETRY_SCHEMA_VERSION,
            device_id: self.device_id.clone(),
            platform: self.platform,
            kind: input.kind,
            state: ActivityState::Event,
            started_at_ms: now_ms,
            ended_at_ms: now_ms,
            duration_sec: 0,
            timezone: tz,
            app_id,
            app_label,
            host,
            path,
            page_title: None,
            extra,
        };
        self.push_event(event);
        true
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
                    "",
                );
                let mut extra_map = Map::new();
                if let Some(ref ctx) = seg.context {
                    extra_map.insert("ctx".to_string(), ctx.clone());
                }
                if key.kind == ActivityKind::Web {
                    if let Some(ref ref_host) = seg.referrer_host {
                        extra_map
                            .insert("referrerHost".to_string(), Value::String(ref_host.clone()));
                    }
                    if seg.audible {
                        extra_map.insert("audible".to_string(), Value::Bool(true));
                    }
                }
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
                    extra: Value::Object(extra_map),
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
/// - Only `http://` and `https://` URLs are recorded (never `dorabora://`, `file://`, `about:`, `data:`).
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

    let referrer_host = sanitize_referrer_host(tab.referrer_host.as_deref());

    Some(SanitizedWebTarget {
        host,
        path: clean_path,
        page_title,
        referrer_host,
        audible: tab.audible,
    })
}

/// Normalizes a navigation referrer to lowercase host-only (`google.com`), `"direct"`,
/// or `"local"` for private/loopback origins so zero query tokens or local IPs leak.
pub fn sanitize_referrer_host(raw: Option<&str>) -> Option<String> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.eq_ignore_ascii_case("direct") {
        return Some("direct".to_string());
    }
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let authority_end = without_scheme
        .find(['/', '?', '#'])
        .unwrap_or(without_scheme.len());
    let authority = &without_scheme[..authority_end];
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
    if host.is_empty() {
        return None;
    }
    if is_private_host(&host) {
        return Some("local".to_string());
    }
    Some(truncate_chars(&host, 128))
}

fn sanitize_host_only(raw: &str, config: &TelemetryConfig) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let without_scheme = trimmed
        .strip_prefix("https://")
        .or_else(|| trimmed.strip_prefix("http://"))
        .unwrap_or(trimmed);
    let authority_end = without_scheme
        .find(['/', '?', '#'])
        .unwrap_or(without_scheme.len());
    let host_port = without_scheme[..authority_end]
        .rsplit('@')
        .next()
        .unwrap_or("");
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
    Some(truncate_chars(&host, 255))
}

fn sanitize_context_value(ctx: &Value) -> Option<Value> {
    if !ctx.is_object() {
        return None;
    }
    let serialized = serde_json::to_string(ctx).ok()?;
    if serialized.len() <= MAX_CONTEXT_JSON_BYTES {
        Some(ctx.clone())
    } else {
        None
    }
}

fn sanitize_extra_value(extra: &Value) -> Value {
    if !extra.is_object() {
        return default_extra();
    }
    match serde_json::to_string(extra) {
        Ok(s) if s.len() <= MAX_CONTEXT_JSON_BYTES * 2 => extra.clone(),
        _ => default_extra(),
    }
}

/// Extracts a canonical `rule_change` instant event from a domain [`CoreRpcRequest`],
/// shared identically between Linux (`dorabora_daemon`) and Android (`CoreStore`).
pub fn rule_change_from_rpc(req: &CoreRpcRequest, timezone: &str) -> Option<InstantEventInput> {
    let (action, target, host, app_id, mut rule_meta) = match req {
        CoreRpcRequest::BlockApp { app_id } => (
            "block_app",
            app_id.clone(),
            None,
            Some(app_id.clone()),
            json!({}),
        ),
        CoreRpcRequest::UnblockApp { app_id } => (
            "unblock_app_requested",
            app_id.clone(),
            None,
            Some(app_id.clone()),
            json!({}),
        ),
        CoreRpcRequest::BlockWeb { pattern } => (
            "block_web",
            pattern.clone(),
            Some(pattern.clone()),
            None,
            json!({}),
        ),
        CoreRpcRequest::UnblockWeb { pattern } => (
            "unblock_web_requested",
            pattern.clone(),
            Some(pattern.clone()),
            None,
            json!({}),
        ),
        CoreRpcRequest::AddUserRule { pattern } => (
            "add_user_rule",
            pattern.clone(),
            Some(pattern.clone()),
            None,
            json!({}),
        ),
        CoreRpcRequest::DeleteUserRule { pattern } => (
            "delete_user_rule_requested",
            pattern.clone(),
            Some(pattern.clone()),
            None,
            json!({}),
        ),
        CoreRpcRequest::EnableElement { id } => (
            "enable_element",
            id.clone(),
            id.split('|').next().map(String::from),
            None,
            json!({}),
        ),
        CoreRpcRequest::DisableElement { id } => (
            "disable_element_requested",
            id.clone(),
            id.split('|').next().map(String::from),
            None,
            json!({}),
        ),
        CoreRpcRequest::RequestDelay { minutes } => (
            "request_delay",
            "global_delay".to_string(),
            None,
            None,
            json!({ "delayMin": minutes }),
        ),
        CoreRpcRequest::RequestListDelay { list_id, minutes } => (
            "request_list_delay",
            list_id.clone(),
            None,
            None,
            json!({ "listId": list_id, "delayMin": minutes }),
        ),
        CoreRpcRequest::RequestWindow { key, window } => (
            "request_window",
            key.clone(),
            None,
            None,
            json!({
                "window": window.as_ref().map(|w| json!({ "startMin": w.start_min, "endMin": w.end_min }))
            }),
        ),
        CoreRpcRequest::RequestQuota { key, minutes } => (
            "request_quota",
            key.clone(),
            None,
            None,
            json!({ "quotaMin": minutes }),
        ),
        CoreRpcRequest::AssignToList { facet, list_id } => (
            "assign_to_list",
            facet.clone(),
            None,
            None,
            json!({ "listId": list_id }),
        ),
        CoreRpcRequest::Unassign { facet } => {
            ("unassign_from_list", facet.clone(), None, None, json!({}))
        }
        CoreRpcRequest::RemoveImportedList { list_id } => (
            "remove_imported_list_requested",
            list_id.clone(),
            None,
            None,
            json!({ "listId": list_id }),
        ),
        CoreRpcRequest::CancelImportedListRemoval { list_id } => (
            "cancel_imported_list_removal",
            list_id.clone(),
            None,
            None,
            json!({ "listId": list_id }),
        ),
        _ => return None,
    };

    if let Some(obj) = rule_meta.as_object_mut() {
        obj.insert("action".to_string(), Value::String(action.to_string()));
        obj.insert(
            "target".to_string(),
            Value::String(truncate_chars(target.trim(), 160)),
        );
    }

    Some(InstantEventInput {
        kind: ActivityKind::RuleChange,
        timezone: timezone.to_string(),
        app_id,
        app_label: None,
        host,
        path: None,
        extra: json!({ "rule": rule_meta }),
        dedup_key: Some(format!("rule:{action}:{}", target.trim())),
        dedup_window_ms: Some(1_000),
    })
}

/// Builds a canonical `rule_change` event when a reflection-delayed [`PendingAction`] matures.
pub fn rule_change_from_matured(action: &PendingAction, timezone: &str) -> InstantEventInput {
    let (name, target, host, app_id, extra_rule) = match action.kind {
        PendingKind::UnblockApp => (
            "matured_unblock_app",
            action.payload.clone(),
            None,
            Some(action.payload.clone()),
            json!({}),
        ),
        PendingKind::RemoveWeb => (
            "matured_remove_web",
            action.payload.clone(),
            Some(action.payload.clone()),
            None,
            json!({}),
        ),
        PendingKind::DisableElement => (
            "matured_disable_element",
            action.payload.clone(),
            action.payload.split('|').next().map(String::from),
            None,
            json!({}),
        ),
        PendingKind::LowerDelay => (
            "matured_lower_delay",
            "global_delay".to_string(),
            None,
            None,
            json!({ "delayMin": action.payload.parse::<i64>().ok() }),
        ),
        PendingKind::RemoveImportedList => (
            "matured_remove_imported_list",
            action.payload.clone(),
            None,
            None,
            json!({ "listId": action.payload }),
        ),
        PendingKind::LowerListDelay => {
            let list_id = schedule_key_of(&action.payload).to_string();
            let delay = schedule_target_of(&action.payload).parse::<i64>().ok();
            (
                "matured_lower_list_delay",
                list_id.clone(),
                None,
                None,
                json!({ "listId": list_id, "delayMin": delay }),
            )
        }
        PendingKind::WidenWindow => {
            let key = schedule_key_of(&action.payload).to_string();
            (
                "matured_widen_window",
                key,
                None,
                None,
                json!({ "targetSpec": schedule_target_of(&action.payload) }),
            )
        }
        PendingKind::RaiseQuota => {
            let key = schedule_key_of(&action.payload).to_string();
            let quota = schedule_target_of(&action.payload).parse::<i32>().ok();
            (
                "matured_raise_quota",
                key,
                None,
                None,
                json!({ "quotaMin": quota }),
            )
        }
        PendingKind::UninstallApp => (
            "matured_uninstall_app",
            "dorabora".to_string(),
            None,
            None,
            json!({}),
        ),
    };
    let mut rule_obj = extra_rule;
    if let Some(obj) = rule_obj.as_object_mut() {
        obj.insert("action".to_string(), Value::String(name.to_string()));
        obj.insert(
            "target".to_string(),
            Value::String(truncate_chars(target.trim(), 160)),
        );
    }
    InstantEventInput {
        kind: ActivityKind::RuleChange,
        timezone: timezone.to_string(),
        app_id,
        app_label: None,
        host,
        path: None,
        extra: json!({ "rule": rule_obj }),
        dedup_key: Some(format!("matured:{name}:{}", target.trim())),
        dedup_window_ms: Some(1_000),
    }
}

/// Builds a deduplicated `block_hit` event (collapsing repeated sub-requests within 5s).
pub fn block_hit_event(
    source: &str,
    host: Option<&str>,
    app_id: Option<&str>,
    timezone: &str,
    context: Option<Value>,
) -> InstantEventInput {
    let target = host
        .or(app_id)
        .map(|s| truncate_chars(s.trim(), 160))
        .unwrap_or_else(|| "unknown".to_string());
    let mut extra = Map::new();
    extra.insert(
        "hit".to_string(),
        json!({ "source": source, "target": target }),
    );
    if let Some(ctx) = context.as_ref().and_then(sanitize_context_value) {
        extra.insert("ctx".to_string(), ctx);
    }
    InstantEventInput {
        kind: ActivityKind::BlockHit,
        timezone: timezone.to_string(),
        app_id: app_id.map(String::from),
        app_label: None,
        host: host.map(String::from),
        path: None,
        extra: Value::Object(extra),
        dedup_key: Some(format!("hit:{source}:{target}")),
        dedup_window_ms: Some(5_000),
    }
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
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
    {
        return true;
    }
    if let Ok(ip) = host.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => {
                v4.is_private()
                    || v4.is_loopback()
                    || v4.is_link_local()
                    || v4.is_unspecified()
                    || v4.is_broadcast()
            }
            IpAddr::V6(v6) => {
                let seg0 = v6.segments()[0];
                v6.is_loopback()
                    || v6.is_unspecified()
                    || (seg0 & 0xfe00) == 0xfc00 // ULA fc00::/7
                    || (seg0 & 0xffc0) == 0xfe80 // Link-local fe80::/10
            }
        };
    }
    false
}

fn is_excluded_host(host: &str, excluded: &BTreeSet<String>) -> bool {
    excluded.iter().any(|rule| {
        let r = rule.trim().trim_start_matches("www.").to_ascii_lowercase();
        !r.is_empty() && (host == r || host.ends_with(&format!(".{r}")))
    })
}

/// Truncates `input` to at most `max_units` UTF-16 code units (matching JavaScript/Zod
/// `string.length`) so emoji-heavy page titles never trip server-side UTF-16 length checks.
fn truncate_chars(input: &str, max_units: usize) -> String {
    let mut out = String::new();
    let mut units = 0usize;
    for ch in input.chars() {
        let u = ch.len_utf16();
        if units + u > max_units {
            break;
        }
        out.push(ch);
        units += u;
    }
    out
}

fn hour_bucket(ts_ms: i64) -> i64 {
    ts_ms.div_euclid(3_600_000)
}

fn next_hour_boundary_ms(ts_ms: i64) -> i64 {
    (hour_bucket(ts_ms) + 1) * 3_600_000
}

/// Deterministic 128-bit FNV-1a hex identifier for idempotent BigQuery deduplication.
#[allow(clippy::too_many_arguments)]
fn deterministic_event_id(
    device_id: &str,
    started_at_ms: i64,
    kind: ActivityKind,
    state: ActivityState,
    app_id: &str,
    host: &str,
    path: &str,
    salt: &str,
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
    feed(kind.as_str().as_bytes());
    feed(state.as_str().as_bytes());
    feed(app_id.as_bytes());
    feed(host.as_bytes());
    feed(path.as_bytes());
    if !salt.is_empty() {
        feed(salt.as_bytes());
    }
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
                url: "https://GitHub.com/lakonguina/dorabora?token=secret123#readme".into(),
                title: Some("  Dorabora Repo  ".into()),
                incognito: false,
                referrer_host: Some("https://www.google.com/search?q=secret".into()),
                audible: false,
            },
            &cfg,
        )
        .expect("public https URL should sanitize");
        assert_eq!(ok.host, "github.com");
        assert_eq!(ok.path, "/lakonguina/dorabora");
        assert_eq!(ok.page_title.as_deref(), Some("Dorabora Repo"));
        assert_eq!(ok.referrer_host.as_deref(), Some("www.google.com"));

        // Incognito, localhost, private IP, internal schemes, and excluded domains are dropped.
        assert!(sanitize_web_target(
            &TabSample {
                url: "https://github.com/a".into(),
                incognito: true,
                ..Default::default()
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "http://localhost:3000/admin".into(),
                ..Default::default()
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "http://192.168.1.42/router".into(),
                ..Default::default()
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "https://portal.mybank.fr/accounts".into(),
                ..Default::default()
            },
            &cfg
        )
        .is_none());
        assert!(sanitize_web_target(
            &TabSample {
                url: "dorabora://settings".into(),
                ..Default::default()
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
                referrer_host: Some("direct".into()),
                audible: true,
                ..Default::default()
            },
            &cfg,
        )
        .unwrap();
        assert_eq!(no_title.path, "/watch");
        assert_eq!(no_title.page_title, None);
        assert_eq!(no_title.referrer_host.as_deref(), Some("direct"));
        assert!(no_title.audible);
        assert_eq!(
            sanitize_referrer_host(Some("http://127.0.0.1:8080/app")).as_deref(),
            Some("local")
        );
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
                app_id: "dorabora".into(),
                app_label: Some("Dorabora".into()),
            }),
            open_apps: vec![
                AppSample {
                    app_id: "dorabora".into(),
                    app_label: Some("Dorabora".into()),
                },
                AppSample {
                    app_id: "code".into(),
                    app_label: Some("VS Code".into()),
                },
            ],
            active_tab: Some(TabSample {
                url: "https://github.com/lakonguina/dorabora".into(),
                title: Some("Dorabora".into()),
                referrer_host: Some("direct".into()),
                ..Default::default()
            }),
            open_tabs: vec![
                TabSample {
                    url: "https://github.com/lakonguina/dorabora".into(),
                    title: Some("Dorabora".into()),
                    ..Default::default()
                },
                TabSample {
                    url: "https://music.youtube.com/watch?v=123".into(),
                    title: Some("Workout Mix".into()),
                    audible: true,
                    ..Default::default()
                },
            ],
            context: Some(json!({
                "network": { "type": "wifi" },
                "power": { "batteryPct": 75, "charging": true }
            })),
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
        assert_eq!(active_web[0].schema_version, 2);
        assert_eq!(active_web[0].duration_sec, 60);
        assert_eq!(active_web[1].duration_sec, 60);
        assert_eq!(
            active_web[0]
                .extra
                .pointer("/referrerHost")
                .and_then(Value::as_str),
            Some("direct")
        );
        assert_eq!(
            active_web[0]
                .extra
                .pointer("/ctx/network/type")
                .and_then(Value::as_str),
            Some("wifi")
        );

        let open_yt: Vec<&ActivityEvent> = events
            .iter()
            .filter(|e| e.host.as_deref() == Some("music.youtube.com"))
            .collect();
        assert_eq!(open_yt.len(), 2);
        assert!(open_yt.iter().all(|e| e.state == ActivityState::Open));
        assert_eq!(
            open_yt[0]
                .extra
                .pointer("/audible")
                .and_then(Value::as_bool),
            Some(true)
        );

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
            context: None,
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
                app_id: "dorabora".into(),
                app_label: Some("Dorabora".into()),
            }),
            open_apps: vec![AppSample {
                app_id: "dorabora".into(),
                app_label: Some("Dorabora".into()),
            }],
            active_tab: Some(TabSample {
                url: "https://youtube.com/watch?v=abc".into(),
                title: Some("Video".into()),
                ..Default::default()
            }),
            open_tabs: vec![],
            context: None,
        };
        let internal_sample = ActivitySample {
            active_tab: Some(TabSample {
                url: "dorabora://settings".into(),
                title: Some("Settings".into()),
                ..Default::default()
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
            context: None,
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

    #[test]
    fn instant_events_deduplicate_bursts_and_capture_rule_lifecycle() {
        let cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        };
        let mut tracker = ActivityTracker::new("linux-1".into(), ActivityPlatform::Linux, cfg);
        let t0 = 1_700_002_800_000_i64;

        let hit = block_hit_event(
            "daemon_proxy",
            Some("youtube.com"),
            None,
            "Europe/Paris",
            None,
        );
        assert!(tracker.record_instant_event(t0, &hit));
        assert!(
            !tracker.record_instant_event(t0 + 2_000, &hit),
            "burst hit within 5s window must be collapsed"
        );
        assert!(
            tracker.record_instant_event(t0 + 6_000, &hit),
            "hit after 5s window must emit"
        );

        let rpc_ev = rule_change_from_rpc(
            &CoreRpcRequest::UnblockWeb {
                pattern: "reddit.com".into(),
            },
            "Europe/Paris",
        )
        .expect("unblock_web should produce rule_change");
        assert!(tracker.record_instant_event(t0 + 10_000, &rpc_ev));

        let matured_ev = rule_change_from_matured(
            &PendingAction {
                kind: PendingKind::RemoveWeb,
                payload: "reddit.com".into(),
                effective_ms: t0 + 20_000,
            },
            "Europe/Paris",
        );
        assert!(tracker.record_instant_event(t0 + 20_000, &matured_ev));

        let batch = tracker.peek_batch(20);
        assert_eq!(batch.len(), 4);
        assert!(batch
            .iter()
            .all(|e| e.state == ActivityState::Event && e.duration_sec == 0));
        assert_eq!(batch[2].kind, ActivityKind::RuleChange);
        assert_eq!(
            batch[2]
                .extra
                .pointer("/rule/action")
                .and_then(Value::as_str),
            Some("unblock_web_requested")
        );
        assert_eq!(
            batch[3]
                .extra
                .pointer("/rule/action")
                .and_then(Value::as_str),
            Some("matured_remove_web")
        );
    }

    #[test]
    fn truncates_emoji_titles_by_utf16_code_units_and_updates_audible() {
        let cfg = TelemetryConfig {
            enabled: true,
            capture_page_titles: true,
            excluded_domains: BTreeSet::new(),
        };
        // 100 emoji characters = 200 UTF-16 code units; must clamp to <= 120 UTF-16 code units.
        let emoji_title = "🔥".repeat(100);
        let sanitized = sanitize_web_target(
            &TabSample {
                url: "https://youtube.com/watch?v=test".into(),
                title: Some(emoji_title),
                audible: true,
                ..Default::default()
            },
            &cfg,
        )
        .expect("should sanitize emoji title");
        let title = sanitized.page_title.expect("title present");
        assert!(
            title.encode_utf16().count() <= MAX_TITLE_CHARS,
            "UTF-16 code units must not exceed server Zod max(120)"
        );
        assert_eq!(title.chars().count(), 60);

        // Audible state must reset cleanly across an hour boundary when audio stops.
        let mut tracker = ActivityTracker::new("android-1".into(), ActivityPlatform::Android, cfg);
        let t0 = 1_700_000_000_000_i64 - (1_700_000_000_000_i64 % 3_600_000) + 3_540_000;
        let playing = ActivitySample {
            is_user_idle: false,
            timezone: "Europe/Paris".into(),
            active_app: None,
            open_apps: vec![],
            active_tab: Some(TabSample {
                url: "https://music.youtube.com/watch?v=1".into(),
                title: Some("Track".into()),
                audible: true,
                ..Default::default()
            }),
            open_tabs: vec![],
            context: None,
        };
        let silent = ActivitySample {
            active_tab: Some(TabSample {
                url: "https://music.youtube.com/watch?v=1".into(),
                title: Some("Track".into()),
                audible: false,
                ..Default::default()
            }),
            ..playing.clone()
        };
        tracker.record_sample(t0, &playing);
        tracker.record_sample(t0 + 90_000, &silent);
        tracker.flush_all(t0 + 120_000);
        let events = tracker.peek_batch(20);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].extra.pointer("/audible"), Some(&json!(true)));
        assert_eq!(events[1].extra.pointer("/audible"), None);
    }
}
