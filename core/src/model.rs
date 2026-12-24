//! Serializable domain types for the shared core.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

use crate::catalog::ServiceDef;

pub const DEFAULT_LIST_ID: &str = "default";
pub const SCHEMA_VERSION: u32 = 1;

/// Daily allowed-hours window (`[start_min, end_min)` in minutes of the day).
/// When `end_min < start_min`, the window wraps past midnight.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct Window {
    pub start_min: i32,
    pub end_min: i32,
}

impl Window {
    pub fn new(start_min: i32, end_min: i32) -> Self {
        Self { start_min, end_min }
    }

    pub fn allows(&self, now_min: i32) -> bool {
        if self.start_min <= self.end_min {
            now_min >= self.start_min && now_min < self.end_min
        } else {
            now_min >= self.start_min || now_min < self.end_min
        }
    }
}

/// Facet and list key builders matching the Android schema.
pub struct ScheduleKeys;

impl ScheduleKeys {
    pub fn app(pkg: &str) -> String {
        format!("app:{pkg}")
    }
    pub fn web(pattern: &str) -> String {
        format!("web:{pattern}")
    }
    pub fn elem(id: &str) -> String {
        format!("elem:{id}")
    }
    pub fn import(list_id: &str) -> String {
        format!("import:{list_id}")
    }
    pub fn list(list_id: &str) -> String {
        format!("list:{list_id}")
    }
}

/// A rule list ("playlist") or an imported domain blocklist.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RuleList {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub source_url: Option<String>,
}

impl RuleList {
    pub fn is_imported(&self) -> bool {
        self.source_url.is_some()
    }
}

/// Kind of deferred loosening action stored in `PendingQueue`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum PendingKind {
    /// Unblock an app (`payload = app_id`)
    #[serde(rename = "UB")]
    UnblockApp,
    /// Lower general reflection delay (`payload = minutes`)
    #[serde(rename = "DD")]
    LowerDelay,
    /// Remove a web rule (`payload = pattern`)
    #[serde(rename = "WR")]
    RemoveWeb,
    /// Disable a cosmetic hide rule (`payload = element_id`)
    #[serde(rename = "ED")]
    DisableElement,
    /// Remove an imported blocklist (`payload = list_id`)
    #[serde(rename = "LR")]
    RemoveImportedList,
    /// Lower a list's delay override (`payload = "<list_id>\u{001E}<minutes_or_empty>"`)
    #[serde(rename = "LD")]
    LowerListDelay,
    /// Widen allowed hours (`payload = "<key>\u{001E}<start-end_or_empty>"`)
    #[serde(rename = "WS")]
    WidenWindow,
    /// Raise or clear a daily minutes quota (`payload = "<key>\u{001E}<minutes_or_empty>"`)
    #[serde(rename = "QS")]
    RaiseQuota,
    /// Authorize uninstalling Dorabora after the maximum active reflection delay
    #[serde(rename = "UN")]
    UninstallApp,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAction {
    pub kind: PendingKind,
    pub payload: String,
    pub effective_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bookmark {
    pub url: String,
    pub title: String,
    #[serde(default)]
    pub folder: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub url: String,
    #[serde(default)]
    pub title: String,
    pub visited_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DownloadEntry {
    pub url: String,
    pub name: String,
    pub time_ms: i64,
}

/// Persistent intent state owned by the core (JSON-serializable).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StoreState {
    #[serde(default = "default_schema_version")]
    pub schema_version: u32,
    #[serde(default)]
    pub delay_minutes: i64,
    #[serde(default)]
    pub blocked_apps: BTreeSet<String>,
    #[serde(default)]
    pub known_apps: BTreeSet<String>,
    #[serde(default)]
    pub install_blocked: BTreeSet<String>,
    #[serde(default)]
    pub blocked_web: BTreeSet<String>,
    #[serde(default)]
    pub enabled_elements: BTreeSet<String>,
    #[serde(default)]
    pub user_rules: BTreeSet<String>,
    #[serde(default)]
    pub firewall_enabled: bool,
    #[serde(default)]
    pub firewall_lockdown: bool,
    #[serde(default = "default_true")]
    pub remote_cosmetics_enabled: bool,
    #[serde(default)]
    pub repaired: bool,
    #[serde(default)]
    pub nitter_seeded: bool,
    #[serde(default)]
    pub uninstall_authorized: bool,

    #[serde(default)]
    pub pending: Vec<PendingAction>,
    #[serde(default)]
    pub tighten_at: BTreeMap<String, i64>,
    #[serde(default)]
    pub list_delays: BTreeMap<String, i64>,
    #[serde(default)]
    pub windows: BTreeMap<String, Window>,
    #[serde(default)]
    pub quotas: BTreeMap<String, i32>,

    #[serde(default)]
    pub usage_day: i32,
    #[serde(default)]
    pub usage_seconds: BTreeMap<String, i32>,

    #[serde(default)]
    pub rule_lists: Vec<RuleList>,
    #[serde(default)]
    pub rule_members: BTreeMap<String, String>,
    #[serde(default)]
    pub imported_domains: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    pub imported_last_refresh: BTreeMap<String, i64>,

    #[serde(default)]
    pub services: Vec<ServiceDef>,

    // Browser state
    #[serde(default)]
    pub saved_tabs: Vec<String>,
    #[serde(default)]
    pub saved_tab_index: usize,
    #[serde(default)]
    pub history: Vec<String>,
    #[serde(default)]
    pub history_entries: Vec<HistoryEntry>,
    #[serde(default)]
    pub bookmarks: Vec<Bookmark>,
    #[serde(default)]
    pub downloads: Vec<DownloadEntry>,
}

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

fn default_true() -> bool {
    true
}

impl Default for StoreState {
    fn default() -> Self {
        Self {
            schema_version: SCHEMA_VERSION,
            delay_minutes: 0,
            blocked_apps: BTreeSet::new(),
            known_apps: BTreeSet::new(),
            install_blocked: BTreeSet::new(),
            blocked_web: BTreeSet::new(),
            enabled_elements: BTreeSet::new(),
            user_rules: BTreeSet::new(),
            firewall_enabled: false,
            firewall_lockdown: false,
            remote_cosmetics_enabled: true,
            repaired: false,
            nitter_seeded: false,
            uninstall_authorized: false,
            pending: Vec::new(),
            tighten_at: BTreeMap::new(),
            list_delays: BTreeMap::new(),
            windows: BTreeMap::new(),
            quotas: BTreeMap::new(),
            usage_day: 0,
            usage_seconds: BTreeMap::new(),
            rule_lists: Vec::new(),
            rule_members: BTreeMap::new(),
            imported_domains: BTreeMap::new(),
            imported_last_refresh: BTreeMap::new(),
            services: Vec::new(),
            saved_tabs: Vec::new(),
            saved_tab_index: 0,
            history: Vec::new(),
            history_entries: Vec::new(),
            bookmarks: Vec::new(),
            downloads: Vec::new(),
        }
    }
}

/// Declarative enforcement plan emitted by `Store::reconcile`.
/// Platform adapters (Android DevicePolicyManager/VPN/Chromium WebView, Linux daemon/Electron)
/// apply this plan using their OS-native mechanisms.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReconcilePlan {
    /// Apps that must be blocked/suspended right now.
    pub blocked_apps: BTreeSet<String>,
    /// All apps managed by any rule (apps not in `blocked_apps` must be unblocked).
    pub managed_apps: BTreeSet<String>,
    /// Web patterns (domains or full URL paths) blocked right now in the browser.
    pub blocked_web: BTreeSet<String>,
    /// Domains the OS firewall/DNS must block for non-browser apps (controlled + imported).
    pub firewall_domains: BTreeSet<String>,
    /// Cosmetic element rule IDs (`"site|Name"`) that must be hidden right now.
    pub enabled_elements: BTreeSet<String>,
    /// Whether remote `cosmetics.json` rules are enabled.
    pub remote_cosmetics_enabled: bool,
    /// Whether strict firewall lockdown (block DoT / fail-closed bypasses) is enabled.
    #[serde(default)]
    pub firewall_lockdown: bool,
    /// Whether delay-gated uninstallation is currently unlocked.
    #[serde(default)]
    pub uninstall_authorized: bool,
    /// Next wall-clock instant (epoch ms) when effective state may flip.
    pub next_wake_ms: Option<i64>,
}

/// Immutable UI snapshot rebuilt on state changes / ticks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Snapshot {
    pub delay_minutes: i64,
    pub pending_delay: Option<(i64, i64)>,
    pub blocked_apps: BTreeSet<String>,
    pub effective_blocked_apps: BTreeSet<String>,
    pub blocked_web: BTreeSet<String>,
    pub effective_blocked_web: BTreeSet<String>,
    pub enabled_elements: BTreeSet<String>,
    pub effective_enabled_elements: BTreeSet<String>,
    pub user_rules: BTreeSet<String>,
    pub pending_unblocks: BTreeMap<String, i64>,
    pub pending_web_removals: BTreeMap<String, i64>,
    pub pending_elements: BTreeMap<String, i64>,
    pub pending_list_removals: BTreeMap<String, i64>,
    pub pending_list_delays: BTreeMap<String, i64>,
    pub pending_schedules: BTreeMap<String, i64>,
    #[serde(default)]
    pub pending_uninstall_at: Option<i64>,
    #[serde(default)]
    pub uninstall_authorized: bool,
    pub rule_lists: Vec<RuleList>,
    pub list_members: BTreeMap<String, Vec<String>>,
    pub list_delays: BTreeMap<String, i64>,
    pub list_import_counts: BTreeMap<String, usize>,
    pub windows: BTreeMap<String, Window>,
    pub quotas: BTreeMap<String, i32>,
    pub usage_seconds: BTreeMap<String, i32>,
    pub services: Vec<ServiceDef>,
    pub remote_cosmetics_enabled: bool,
    pub firewall_enabled: bool,
    pub firewall_lockdown: bool,
    pub bookmarks: Vec<Bookmark>,
    pub history: Vec<String>,
    #[serde(default)]
    pub history_entries: Vec<HistoryEntry>,
    #[serde(default)]
    pub downloads: Vec<DownloadEntry>,
    pub saved_tabs: Vec<String>,
    pub saved_tab_index: usize,
}
