//! UniFFI bindings exposing `dorabora_core` to Android (Kotlin) and future mobile targets.
//!
//! Generates the `com.dorabora.core` Kotlin package directly from Rust types without
//! maintaining a separate `.udl` file.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use dorabora_core::telemetry::{
    rule_change_from_matured, rule_change_from_rpc, ActivityPlatform, ActivitySample,
    ActivityTracker, InstantEventInput, TelemetryConfig,
};
use dorabora_core::{
    blocklist_presets as core_presets, default_services as core_services,
    element_catalog as core_elements, format_delay as core_format_delay,
    parse_blocklist as core_parse_blocklist, suffix_match as core_suffix_match, time, url_rules,
    Bookmark, CoreRpcRequest, DownloadEntry, ElementRule, PendingKind, ReconcilePlan, RuleList,
    ServiceDef, Snapshot, Store, StoreState, Window, DELAY_CHOICES_MINUTES,
};

uniffi::setup_scaffolding!();

#[derive(Debug, thiserror::Error, uniffi::Error)]
pub enum CoreError {
    #[error("I/O error: {detail}")]
    Io { detail: String },
    #[error("serialization error: {detail}")]
    Serialization { detail: String },
    #[error("internal lock poisoned")]
    LockPoisoned,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiWindow {
    pub start_min: i32,
    pub end_min: i32,
}

impl From<Window> for FfiWindow {
    fn from(w: Window) -> Self {
        Self {
            start_min: w.start_min,
            end_min: w.end_min,
        }
    }
}

impl From<FfiWindow> for Window {
    fn from(w: FfiWindow) -> Self {
        Self::new(w.start_min, w.end_min)
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiRuleList {
    pub id: String,
    pub name: String,
    pub is_default: bool,
    pub source_url: Option<String>,
}

impl From<RuleList> for FfiRuleList {
    fn from(l: RuleList) -> Self {
        Self {
            id: l.id,
            name: l.name,
            is_default: l.is_default,
            source_url: l.source_url,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiServiceDef {
    pub id: String,
    pub label: String,
    pub packages: Vec<String>,
    pub linux_apps: Vec<String>,
    pub domain: Option<String>,
}

impl From<ServiceDef> for FfiServiceDef {
    fn from(s: ServiceDef) -> Self {
        Self {
            id: s.id,
            label: s.label,
            packages: s.packages,
            linux_apps: s.linux_apps,
            domain: s.domain,
        }
    }
}

impl From<FfiServiceDef> for ServiceDef {
    fn from(s: FfiServiceDef) -> Self {
        Self {
            id: s.id,
            label: s.label,
            packages: s.packages,
            linux_apps: s.linux_apps,
            domain: s.domain,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiElementRule {
    pub id: String,
    pub site: String,
    pub name: String,
    pub ext_id: String,
}

impl From<ElementRule> for FfiElementRule {
    fn from(e: ElementRule) -> Self {
        let id = e.id();
        Self {
            id,
            site: e.site,
            name: e.name,
            ext_id: e.ext_id,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiBlocklistPreset {
    pub label: String,
    pub url: String,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiBookmark {
    pub url: String,
    pub title: String,
}

impl From<Bookmark> for FfiBookmark {
    fn from(b: Bookmark) -> Self {
        Self {
            url: b.url,
            title: b.title,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiDownloadEntry {
    pub url: String,
    pub name: String,
    pub time_ms: i64,
}

impl From<DownloadEntry> for FfiDownloadEntry {
    fn from(d: DownloadEntry) -> Self {
        Self {
            url: d.url,
            name: d.name,
            time_ms: d.time_ms,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiRpcOutput {
    pub response_json: String,
    pub mutated: bool,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiPendingDelay {
    pub target_minutes: i64,
    pub effective_ms: i64,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiTickOutcome {
    pub newly_hidden_elements: Vec<String>,
    pub url_now_blocked: bool,
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiReconcilePlan {
    pub blocked_apps: Vec<String>,
    pub managed_apps: Vec<String>,
    pub blocked_web: Vec<String>,
    pub firewall_domains: Vec<String>,
    pub enabled_elements: Vec<String>,
    pub remote_cosmetics_enabled: bool,
    pub next_wake_ms: Option<i64>,
}

impl From<ReconcilePlan> for FfiReconcilePlan {
    fn from(p: ReconcilePlan) -> Self {
        Self {
            blocked_apps: p.blocked_apps.into_iter().collect(),
            managed_apps: p.managed_apps.into_iter().collect(),
            blocked_web: p.blocked_web.into_iter().collect(),
            firewall_domains: p.firewall_domains.into_iter().collect(),
            enabled_elements: p.enabled_elements.into_iter().collect(),
            remote_cosmetics_enabled: p.remote_cosmetics_enabled,
            next_wake_ms: p.next_wake_ms,
        }
    }
}

#[derive(Debug, Clone, uniffi::Record)]
pub struct FfiSnapshot {
    pub delay_minutes: i64,
    pub pending_delay: Option<FfiPendingDelay>,
    pub blocked_apps: Vec<String>,
    pub effective_blocked_apps: Vec<String>,
    pub blocked_web: Vec<String>,
    pub effective_blocked_web: Vec<String>,
    pub enabled_elements: Vec<String>,
    pub effective_enabled_elements: Vec<String>,
    pub user_rules: Vec<String>,
    pub pending_unblocks: HashMap<String, i64>,
    pub pending_web_removals: HashMap<String, i64>,
    pub pending_elements: HashMap<String, i64>,
    pub pending_list_removals: HashMap<String, i64>,
    pub pending_list_delays: HashMap<String, i64>,
    pub pending_schedules: HashMap<String, i64>,
    pub rule_lists: Vec<FfiRuleList>,
    pub list_members: HashMap<String, Vec<String>>,
    pub list_delays: HashMap<String, i64>,
    pub list_import_counts: HashMap<String, u32>,
    pub windows: HashMap<String, FfiWindow>,
    pub quotas: HashMap<String, i32>,
    pub usage_seconds: HashMap<String, i32>,
    pub services: Vec<FfiServiceDef>,
    pub remote_cosmetics_enabled: bool,
    pub firewall_enabled: bool,
    pub firewall_lockdown: bool,
    pub bookmarks: Vec<FfiBookmark>,
    pub history: Vec<String>,
    pub downloads: Vec<FfiDownloadEntry>,
    pub saved_tabs: Vec<String>,
    pub saved_tab_index: u32,
}

impl From<Snapshot> for FfiSnapshot {
    fn from(s: Snapshot) -> Self {
        Self {
            delay_minutes: s.delay_minutes,
            pending_delay: s
                .pending_delay
                .map(|(target_minutes, effective_ms)| FfiPendingDelay {
                    target_minutes,
                    effective_ms,
                }),
            blocked_apps: s.blocked_apps.into_iter().collect(),
            effective_blocked_apps: s.effective_blocked_apps.into_iter().collect(),
            blocked_web: s.blocked_web.into_iter().collect(),
            effective_blocked_web: s.effective_blocked_web.into_iter().collect(),
            enabled_elements: s.enabled_elements.into_iter().collect(),
            effective_enabled_elements: s.effective_enabled_elements.into_iter().collect(),
            user_rules: s.user_rules.into_iter().collect(),
            pending_unblocks: s.pending_unblocks.into_iter().collect(),
            pending_web_removals: s.pending_web_removals.into_iter().collect(),
            pending_elements: s.pending_elements.into_iter().collect(),
            pending_list_removals: s.pending_list_removals.into_iter().collect(),
            pending_list_delays: s.pending_list_delays.into_iter().collect(),
            pending_schedules: s.pending_schedules.into_iter().collect(),
            rule_lists: s.rule_lists.into_iter().map(Into::into).collect(),
            list_members: s.list_members.into_iter().collect(),
            list_delays: s.list_delays.into_iter().collect(),
            list_import_counts: s
                .list_import_counts
                .into_iter()
                .map(|(k, v)| (k, v as u32))
                .collect(),
            windows: s.windows.into_iter().map(|(k, v)| (k, v.into())).collect(),
            quotas: s.quotas.into_iter().collect(),
            usage_seconds: s.usage_seconds.into_iter().collect(),
            services: s.services.into_iter().map(Into::into).collect(),
            remote_cosmetics_enabled: s.remote_cosmetics_enabled,
            firewall_enabled: s.firewall_enabled,
            firewall_lockdown: s.firewall_lockdown,
            bookmarks: s.bookmarks.into_iter().map(Into::into).collect(),
            history: s.history,
            downloads: s.downloads.into_iter().map(Into::into).collect(),
            saved_tabs: s.saved_tabs,
            saved_tab_index: s.saved_tab_index as u32,
        }
    }
}

// =============================================================================
// Top-level pure functions (usable directly in Kotlin without a Store instance)
// =============================================================================

#[uniffi::export]
pub fn url_host(raw: String) -> String {
    url_rules::host(&raw)
}

#[uniffi::export]
pub fn default_cloud_api_url() -> String {
    dorabora_core::cloud::DEFAULT_CLOUD_API_URL.to_string()
}

#[uniffi::export]
pub fn required_terms_version() -> String {
    dorabora_core::cloud::REQUIRED_TERMS_VERSION.to_string()
}

#[uniffi::export]
pub fn is_allowed_cloud_api_url(raw: String) -> bool {
    dorabora_core::cloud::is_allowed_cloud_api_url(&raw)
}

#[uniffi::export]
pub fn normalize_cloud_api_url(raw: String) -> String {
    dorabora_core::cloud::normalize_cloud_api_url(&raw)
}

#[uniffi::export]
pub fn build_stats_overview_query(days: i32, platform: String, state: String) -> String {
    dorabora_core::cloud::build_stats_overview_query(days, &platform, &state)
}

#[uniffi::export]
pub fn url_path(raw: String) -> String {
    url_rules::path(&raw)
}

#[uniffi::export]
pub fn matches_domain(domain: String, pattern: String) -> bool {
    url_rules::matches_domain(&domain, &pattern)
}

#[uniffi::export]
pub fn matches_url(url: String, pattern: String) -> bool {
    url_rules::matches_url(&url, &pattern)
}

#[uniffi::export]
pub fn parse_blocklist(text: String) -> Vec<String> {
    core_parse_blocklist(&text).into_iter().collect()
}

#[uniffi::export]
pub fn suffix_match(host: String, domains: Vec<String>) -> bool {
    let set: HashSet<String> = domains.into_iter().collect();
    core_suffix_match(&host, &set)
}

#[uniffi::export]
pub fn format_delay(minutes: i64) -> String {
    core_format_delay(minutes)
}

#[uniffi::export]
pub fn element_catalog() -> Vec<FfiElementRule> {
    core_elements().into_iter().map(Into::into).collect()
}

#[uniffi::export]
pub fn blocklist_presets() -> Vec<FfiBlocklistPreset> {
    core_presets()
        .into_iter()
        .map(|p| FfiBlocklistPreset {
            label: p.label,
            url: p.url,
        })
        .collect()
}

#[uniffi::export]
pub fn default_services() -> Vec<FfiServiceDef> {
    core_services().into_iter().map(Into::into).collect()
}

#[uniffi::export]
pub fn core_version() -> String {
    dorabora_core::CORE_VERSION.to_string()
}

#[uniffi::export]
pub fn delay_choices_minutes() -> Vec<i64> {
    DELAY_CHOICES_MINUTES.to_vec()
}

/// Extracts a canonical `InstantEventInput` JSON for a mutating domain RPC, or `None` if the RPC
/// does not change blocking rules (e.g. `get_snapshot`, `add_history`, `tick_usage`).
#[uniffi::export]
pub fn rule_change_event_from_rpc_json(request_json: String, timezone: String) -> Option<String> {
    let req: CoreRpcRequest = serde_json::from_str(&request_json).ok()?;
    let ev = rule_change_from_rpc(&req, &timezone)?;
    serde_json::to_string(&ev).ok()
}

// =============================================================================
// Thread-safe CoreStore object backed by dorabora_core::Store
// =============================================================================

#[derive(uniffi::Object)]
pub struct CoreStore {
    inner: Mutex<Store>,
    state_path: Option<PathBuf>,
    last_tick_save_ms: AtomicI64,
}

impl CoreStore {
    fn with_store<T>(&self, f: impl FnOnce(&mut Store) -> T) -> Result<T, CoreError> {
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        Ok(f(&mut guard))
    }

    fn mutate<T>(&self, f: impl FnOnce(&mut Store) -> T) -> Result<T, CoreError> {
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let out = f(&mut guard);
        if let Some(ref path) = self.state_path {
            guard.save_to_file(path).map_err(|e| CoreError::Io {
                detail: e.to_string(),
            })?;
        }
        Ok(out)
    }
}

#[uniffi::export]
impl CoreStore {
    /// Opens (or creates) a persisted JSON store at `path` (e.g. `filesDir/state.json`).
    #[uniffi::constructor]
    pub fn open(path: String) -> Result<Arc<Self>, CoreError> {
        let path_buf = PathBuf::from(path);
        let store = Store::load_from_file(&path_buf).map_err(|e| CoreError::Io {
            detail: e.to_string(),
        })?;
        Ok(Arc::new(Self {
            inner: Mutex::new(store),
            state_path: Some(path_buf),
            last_tick_save_ms: AtomicI64::new(0),
        }))
    }

    /// Creates an in-memory store (ideal for JVM unit tests without disk I/O).
    #[uniffi::constructor]
    pub fn in_memory() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Store::new()),
            state_path: None,
            last_tick_save_ms: AtomicI64::new(0),
        })
    }

    pub fn snapshot(&self) -> Result<FfiSnapshot, CoreError> {
        self.with_store(|s| s.snapshot().into())
    }

    pub fn reconcile(&self) -> Result<FfiReconcilePlan, CoreError> {
        self.mutate(|s| s.reconcile().into())
    }

    pub fn mature(&self) -> Result<Option<i64>, CoreError> {
        self.mutate(|s| s.mature())
    }

    /// Matures due pending actions and returns serialized `InstantEventInput` JSON items
    /// for each matured rule change so Android can record them in `FfiTelemetryTracker`.
    pub fn mature_with_events_json(&self, timezone: String) -> Result<Vec<String>, CoreError> {
        self.mutate(|s| {
            let (_, matured) = s.mature_with_events(time::now_ms());
            matured
                .iter()
                .filter_map(|a| serde_json::to_string(&rule_change_from_matured(a, &timezone)).ok())
                .collect()
        })
    }

    pub fn is_url_blocked(&self, url: String) -> Result<bool, CoreError> {
        self.with_store(|s| {
            s.mature();
            s.is_url_blocked(&url, time::now_minute_of_day())
        })
    }

    pub fn is_domain_blocked_for_firewall(&self, domain: String) -> Result<bool, CoreError> {
        self.with_store(|s| s.is_domain_blocked_for_firewall(&domain))
    }

    pub fn tick_usage(&self, url: String, seconds: i32) -> Result<FfiTickOutcome, CoreError> {
        self.mutate(|s| {
            let newly_hidden_elements = s.tick_usage(&url, seconds.max(1));
            let url_now_blocked = s.is_url_blocked(&url, time::now_minute_of_day());
            FfiTickOutcome {
                newly_hidden_elements,
                url_now_blocked,
            }
        })
    }

    pub fn set_usage_seconds(&self, key: String, seconds: i32) -> Result<(), CoreError> {
        self.mutate(|s| s.set_usage_seconds(&key, seconds))
    }

    pub fn request_delay(&self, minutes: i64) -> Result<(), CoreError> {
        self.mutate(|s| s.request_delay(minutes))
    }

    pub fn block_app(&self, pkg: String) -> Result<(), CoreError> {
        self.mutate(|s| s.block_app(&pkg))
    }

    pub fn unblock_app(&self, pkg: String) -> Result<(), CoreError> {
        self.mutate(|s| s.unblock_app(&pkg))
    }

    pub fn block_web(&self, pattern: String) -> Result<(), CoreError> {
        self.mutate(|s| s.block_web(&pattern))
    }

    pub fn unblock_web(&self, pattern: String) -> Result<(), CoreError> {
        self.mutate(|s| s.unblock_web(&pattern))
    }

    pub fn add_user_rule(&self, pattern: String) -> Result<(), CoreError> {
        self.mutate(|s| s.add_user_rule(&pattern))
    }

    pub fn delete_user_rule(&self, pattern: String) -> Result<(), CoreError> {
        self.mutate(|s| s.delete_user_rule(&pattern))
    }

    pub fn rename_user_rule(&self, old: String, new: String) -> Result<(), CoreError> {
        self.mutate(|s| s.rename_user_rule(&old, &new))
    }

    pub fn enable_element(&self, id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.enable_element(&id))
    }

    pub fn disable_element(&self, id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.disable_element(&id))
    }

    pub fn set_remote_cosmetics_enabled(&self, on: bool) -> Result<(), CoreError> {
        self.mutate(|s| s.set_remote_cosmetics_enabled(on))
    }

    pub fn cosmetic_script(&self) -> Result<String, CoreError> {
        self.with_store(|s| s.cosmetic_script())
    }

    pub fn seed_builtin_blocklists(&self) -> Result<bool, CoreError> {
        self.mutate(|s| s.seed_builtin_blocklists())
    }

    pub fn set_firewall_enabled(&self, on: bool) -> Result<(), CoreError> {
        self.mutate(|s| s.set_firewall_enabled(on))
    }

    pub fn set_firewall_lockdown(&self, on: bool) -> Result<(), CoreError> {
        self.mutate(|s| s.set_firewall_lockdown(on))
    }

    pub fn create_list(
        &self,
        name: String,
        source_url: Option<String>,
    ) -> Result<String, CoreError> {
        self.mutate(|s| s.create_list(&name, source_url))
    }

    pub fn rename_list(&self, id: String, name: String) -> Result<(), CoreError> {
        self.mutate(|s| s.rename_list(&id, &name))
    }

    pub fn delete_list(&self, id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.delete_list(&id))
    }

    pub fn remove_imported_list(&self, id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.remove_imported_list(&id))
    }

    pub fn assign_to_list(&self, facet: String, list_id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.assign_to_list(&facet, &list_id))
    }

    pub fn unassign(&self, facet: String) -> Result<(), CoreError> {
        self.mutate(|s| s.unassign(&facet))
    }

    pub fn set_import_domains(
        &self,
        list_id: String,
        domains: Vec<String>,
    ) -> Result<(), CoreError> {
        self.mutate(|s| s.set_import_domains(&list_id, domains))
    }

    pub fn request_list_delay(
        &self,
        list_id: String,
        minutes: Option<i64>,
    ) -> Result<(), CoreError> {
        self.mutate(|s| s.request_list_delay(&list_id, minutes))
    }

    pub fn request_window(&self, key: String, window: Option<FfiWindow>) -> Result<(), CoreError> {
        self.mutate(|s| s.request_window(&key, window.map(Into::into)))
    }

    pub fn request_quota(&self, key: String, minutes: Option<i32>) -> Result<(), CoreError> {
        self.mutate(|s| s.request_quota(&key, minutes))
    }

    pub fn upsert_service(&self, def: FfiServiceDef) -> Result<(), CoreError> {
        self.mutate(|s| s.upsert_service(def.into()))
    }

    pub fn remove_service(&self, id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.remove_service(&id))
    }

    pub fn add_history(&self, url: String) -> Result<(), CoreError> {
        self.mutate(|s| s.add_history(url))
    }

    pub fn clear_history(&self) -> Result<(), CoreError> {
        self.mutate(|s| s.clear_history())
    }

    pub fn add_bookmark(&self, url: String, title: String) -> Result<(), CoreError> {
        self.mutate(|s| s.add_bookmark(url, title))
    }

    pub fn remove_bookmark(&self, url: String) -> Result<(), CoreError> {
        self.mutate(|s| s.remove_bookmark(&url))
    }

    pub fn add_download(&self, url: String, name: String) -> Result<(), CoreError> {
        self.mutate(|s| s.add_download(url, name))
    }

    pub fn clear_downloads(&self) -> Result<(), CoreError> {
        self.mutate(|s| s.clear_downloads())
    }

    pub fn dispatch_rpc(&self, request_json: String) -> Result<FfiRpcOutput, CoreError> {
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let is_tick = request_json.contains("\"tick_usage\"");
        let (response_json, state_mutated, policy_changed) =
            guard.handle_rpc_json_detailed(&request_json);
        if state_mutated {
            let now = time::now_ms();
            let prev_save = self.last_tick_save_ms.load(Ordering::Relaxed);
            let should_save = !is_tick || policy_changed || (now - prev_save >= 15_000);
            if should_save {
                if let Some(ref path) = self.state_path {
                    guard.save_to_file(path).map_err(|e| CoreError::Io {
                        detail: e.to_string(),
                    })?;
                    if is_tick {
                        self.last_tick_save_ms.store(now, Ordering::Relaxed);
                    }
                }
            }
        }
        Ok(FfiRpcOutput {
            response_json,
            mutated: policy_changed,
        })
    }

    pub fn save_tabs(&self, urls: Vec<String>, current: u32) -> Result<(), CoreError> {
        self.mutate(|s| s.save_tabs(urls, current as usize))
    }

    pub fn repaired(&self) -> Result<bool, CoreError> {
        self.with_store(|s| s.repaired())
    }

    pub fn mark_repaired(&self) -> Result<(), CoreError> {
        self.mutate(|s| s.mark_repaired())
    }

    pub fn known_apps(&self) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.known_apps().iter().cloned().collect())
    }

    pub fn install_blocked(&self) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.install_blocked().iter().cloned().collect())
    }

    pub fn remove_user_rule(&self, pattern: String) -> Result<(), CoreError> {
        self.mutate(|s| s.remove_user_rule(&pattern))
    }

    pub fn set_window_direct(
        &self,
        key: String,
        window: Option<FfiWindow>,
    ) -> Result<(), CoreError> {
        self.mutate(|s| s.set_window(&key, window.map(Into::into)))
    }

    pub fn set_quota_direct(&self, key: String, minutes: Option<i32>) -> Result<(), CoreError> {
        self.mutate(|s| s.set_quota(&key, minutes))
    }

    pub fn set_list_delay_direct(
        &self,
        list_id: String,
        minutes: Option<i64>,
    ) -> Result<(), CoreError> {
        self.mutate(|s| s.set_list_delay(&list_id, minutes))
    }

    pub fn effective_delay_min(&self, list_id: String) -> Result<i64, CoreError> {
        self.with_store(|s| s.effective_delay_min(&list_id))
    }

    pub fn effective_delay_for(&self, key: String) -> Result<i64, CoreError> {
        self.with_store(|s| s.effective_delay_for(&key))
    }

    pub fn add_usage_seconds(&self, key: String, secs: i32) -> Result<(), CoreError> {
        self.mutate(|s| s.add_usage_seconds(&key, secs))
    }

    pub fn used_seconds_today(&self, key: String) -> Result<i32, CoreError> {
        self.with_store(|s| s.used_seconds_today(&key))
    }

    pub fn quota_remaining_seconds(&self, key: String) -> Result<Option<i32>, CoreError> {
        self.with_store(|s| s.quota_remaining_seconds(&key))
    }

    pub fn quota_exhausted(&self, key: String) -> Result<bool, CoreError> {
        self.with_store(|s| s.quota_exhausted(&key))
    }

    pub fn list_used_seconds(&self, list_id: String) -> Result<i32, CoreError> {
        self.with_store(|s| s.list_used_seconds(&list_id))
    }

    pub fn list_quota_remaining_seconds(&self, list_id: String) -> Result<Option<i32>, CoreError> {
        self.with_store(|s| s.list_quota_remaining_seconds(&list_id))
    }

    pub fn list_blocks_facet_at(
        &self,
        facet: String,
        now_min: i32,
        quota_counts: bool,
    ) -> Result<bool, CoreError> {
        self.with_store(|s| s.list_blocks_facet(&facet, now_min, quota_counts))
    }

    pub fn effective_blocked_apps_at(&self, now_min: i32) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.effective_blocked_apps(now_min).into_iter().collect())
    }

    pub fn effective_blocked_web_at(&self, now_min: i32) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.effective_blocked_web(now_min).into_iter().collect())
    }

    pub fn effective_enabled_elements_at(&self, now_min: i32) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.effective_enabled_elements(now_min).into_iter().collect())
    }

    pub fn controlled_domains(&self) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.controlled_domains().into_iter().collect())
    }

    pub fn next_window_boundary_ms(&self) -> Result<Option<i64>, CoreError> {
        self.with_store(|s| s.next_window_boundary_ms())
    }

    pub fn import_domains(&self, list_id: String) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.import_domains(&list_id).into_iter().collect())
    }

    pub fn all_imported_domains(&self) -> Result<Vec<String>, CoreError> {
        self.with_store(|s| s.all_imported_domains().iter().cloned().collect())
    }

    pub fn is_domain_import_blocked(&self, host: String) -> Result<bool, CoreError> {
        self.with_store(|s| s.is_domain_import_blocked(&host))
    }

    pub fn is_url_import_blocked(&self, url: String) -> Result<bool, CoreError> {
        self.with_store(|s| s.is_url_import_blocked(&url))
    }

    pub fn last_import_refresh(&self, list_id: String) -> Result<i64, CoreError> {
        self.with_store(|s| s.last_import_refresh(&list_id))
    }

    pub fn mark_import_refreshed(&self, list_id: String) -> Result<(), CoreError> {
        self.mutate(|s| s.mark_import_refreshed(&list_id, time::now_ms()))
    }

    pub fn add_pending_raw(
        &self,
        kind: String,
        payload: String,
        effective_ms: i64,
    ) -> Result<(), CoreError> {
        let parsed = match kind.as_str() {
            "UB" => PendingKind::UnblockApp,
            "DD" => PendingKind::LowerDelay,
            "WR" => PendingKind::RemoveWeb,
            "ED" => PendingKind::DisableElement,
            "LR" => PendingKind::RemoveImportedList,
            "LD" => PendingKind::LowerListDelay,
            "WS" => PendingKind::WidenWindow,
            "QS" => PendingKind::RaiseQuota,
            "UN" => PendingKind::UninstallApp,
            _ => {
                return Err(CoreError::Serialization {
                    detail: format!("unknown pending kind: {kind}"),
                })
            }
        };
        self.mutate(|s| s.pending_mut().add(parsed, payload, effective_ms))
    }

    pub fn export_json(&self) -> Result<String, CoreError> {
        self.with_store(|s| serde_json::to_string_pretty(s.state()))?
            .map_err(|e| CoreError::Serialization {
                detail: e.to_string(),
            })
    }

    pub fn import_json(&self, raw: String) -> Result<(), CoreError> {
        let state: StoreState =
            serde_json::from_str(&raw).map_err(|e| CoreError::Serialization {
                detail: e.to_string(),
            })?;
        self.mutate(|s| *s = Store::from_state(state))
    }
}

/// Shared Rust activity telemetry tracker exposed to Android via UniFFI.
#[derive(uniffi::Object)]
pub struct FfiTelemetryTracker {
    inner: Mutex<ActivityTracker>,
    queue_path: Option<PathBuf>,
}

#[uniffi::export]
impl FfiTelemetryTracker {
    #[uniffi::constructor]
    pub fn open(device_id: String, queue_path: String) -> Result<Arc<Self>, CoreError> {
        let path = PathBuf::from(&queue_path);
        let mut tracker = ActivityTracker::new(
            device_id,
            ActivityPlatform::Android,
            TelemetryConfig::default(),
        );
        let _ = tracker.load_queue(&path);
        Ok(Arc::new(Self {
            inner: Mutex::new(tracker),
            queue_path: Some(path),
        }))
    }

    pub fn set_config_json(&self, config_json: String) -> Result<(), CoreError> {
        let cfg: TelemetryConfig =
            serde_json::from_str(&config_json).map_err(|e| CoreError::Serialization {
                detail: e.to_string(),
            })?;
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        guard.set_config(cfg, time::now_ms());
        if let Some(ref p) = self.queue_path {
            let _ = guard.save_queue(p);
        }
        Ok(())
    }

    pub fn record_sample_json(&self, sample_json: String) -> Result<u32, CoreError> {
        let sample: ActivitySample =
            serde_json::from_str(&sample_json).map_err(|e| CoreError::Serialization {
                detail: e.to_string(),
            })?;
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let emitted = guard.record_sample(time::now_ms(), &sample);
        if emitted > 0 {
            if let Some(ref p) = self.queue_path {
                let _ = guard.save_queue(p);
            }
        }
        Ok(emitted as u32)
    }

    pub fn record_instant_event_json(&self, event_json: String) -> Result<bool, CoreError> {
        let input: InstantEventInput =
            serde_json::from_str(&event_json).map_err(|e| CoreError::Serialization {
                detail: e.to_string(),
            })?;
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let accepted = guard.record_instant_event(time::now_ms(), &input);
        if accepted {
            if let Some(ref p) = self.queue_path {
                let _ = guard.save_queue(p);
            }
        }
        Ok(accepted)
    }

    pub fn flush_all(&self) -> Result<u32, CoreError> {
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let emitted = guard.flush_all(time::now_ms());
        if let Some(ref p) = self.queue_path {
            let _ = guard.save_queue(p);
        }
        Ok(emitted as u32)
    }

    pub fn peek_batch_json(&self, max_events: u32) -> Result<String, CoreError> {
        let guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let batch = guard.peek_batch(max_events as usize);
        serde_json::to_string(&batch).map_err(|e| CoreError::Serialization {
            detail: e.to_string(),
        })
    }

    pub fn ack_events(&self, event_ids: Vec<String>) -> Result<u32, CoreError> {
        let mut guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        let removed = guard.ack_events(&event_ids);
        if removed > 0 {
            if let Some(ref p) = self.queue_path {
                let _ = guard.save_queue(p);
            }
        }
        Ok(removed as u32)
    }

    pub fn queued_count(&self) -> Result<u32, CoreError> {
        let guard = self.inner.lock().map_err(|_| CoreError::LockPoisoned)?;
        Ok(guard.queued_count() as u32)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ffi_store_roundtrip_and_blocking() {
        let store = CoreStore::in_memory();
        store.request_delay(15).unwrap();
        store.block_web("x.com".into()).unwrap();
        store.enable_element("youtube.com|Shorts".into()).unwrap();

        assert!(store.is_url_blocked("https://x.com/home".into()).unwrap());
        assert!(store
            .is_domain_blocked_for_firewall("youtube.com".into())
            .unwrap());

        let plan = store.reconcile().unwrap();
        assert!(plan.blocked_web.contains(&"x.com".to_string()));
        assert!(plan
            .enabled_elements
            .contains(&"youtube.com|Shorts".to_string()));

        let json = store.export_json().unwrap();
        let copy = CoreStore::in_memory();
        copy.import_json(json).unwrap();
        assert_eq!(copy.snapshot().unwrap().delay_minutes, 15);

        let rpc_out = copy
            .dispatch_rpc(r#"{"op":"block_web","pattern":"reddit.com"}"#.into())
            .unwrap();
        assert!(rpc_out.mutated);
        assert!(rpc_out.response_json.contains("reddit.com"));
        let check = copy
            .dispatch_rpc(r#"{"op":"check_url","url":"https://www.reddit.com/r/rust"}"#.into())
            .unwrap();
        assert!(!check.mutated);
        assert!(check.response_json.contains(r#""blocked":true"#));
    }
}
