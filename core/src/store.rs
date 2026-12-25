//! Core intent store, self-commitment operations, schedules, lists, usage, and reconcile.

use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::fs;
use std::io;
use std::path::Path;

use crate::catalog::{default_services, ServiceDef, BUNDLED_NITTER_LIST, NITTER_SOURCE_URL};
use crate::cosmetics::build_cosmetic_script;
use crate::imported::{parse_blocklist, suffix_match, suffix_match_btree};
use crate::model::{
    Bookmark, DownloadEntry, HistoryEntry, PendingAction, PendingKind, ReconcilePlan, RuleList,
    ScheduleKeys, Snapshot, StoreState, Window, DEFAULT_LIST_ID,
};
use crate::pending::{at_slice, by_kind_slice, delay_slice, PendingQueue};
use crate::time;
use crate::url_rules;

const SCHED_SEP: char = '\u{001E}';

/// Persistent state + self-commitment rules (Pluckeye-style):
/// - **Tighten** (block, add rule, narrow window, lower quota, raise delay) -> immediate.
/// - **Loosen** (unblock, remove rule, widen window, raise quota, lower delay) -> deferred by
///   the governing reflection delay via `PendingQueue`.
#[derive(Debug, Clone)]
pub struct Store {
    state: StoreState,
    import_cache: Option<HashSet<String>>,
    services_seeded: bool,
    dev_delay_seconds_cap: Option<i64>,
}

impl Default for Store {
    fn default() -> Self {
        Self::new()
    }
}

impl Store {
    pub fn new() -> Self {
        let mut s = Self {
            state: StoreState::default(),
            import_cache: None,
            services_seeded: false,
            dev_delay_seconds_cap: None,
        };
        s.ensure_default_list();
        s
    }

    pub fn from_state(state: StoreState) -> Self {
        let mut s = Self {
            state,
            import_cache: None,
            services_seeded: false,
            dev_delay_seconds_cap: None,
        };
        s.ensure_default_list();
        s
    }

    /// Caps all reflection delays to at most `cap_secs` **seconds** (used only by debug/dev builds).
    /// In production (`None`), delays are unrestricted minutes (`* 60_000 ms`).
    pub fn with_dev_delay_seconds_cap(mut self, cap_secs: Option<i64>) -> Self {
        self.dev_delay_seconds_cap = cap_secs.map(|c| c.max(0));
        if let Some(cap) = self.dev_delay_seconds_cap {
            self.state.delay_minutes = self.state.delay_minutes.clamp(0, cap);
            for val in self.state.list_delays.values_mut() {
                *val = (*val).clamp(0, cap);
            }
        }
        self
    }

    /// Immediately matures all pending loosening actions (used by the debug-only DEV panel).
    pub fn fast_forward_all_pending(&mut self) {
        let due = self.pending_mut().take_due(i64::MAX);
        if !due.is_empty() {
            self.apply_due(due);
        }
    }

    pub fn state(&self) -> &StoreState {
        &self.state
    }

    pub fn into_state(self) -> StoreState {
        self.state
    }

    /// Loads state from a JSON file, returning a fresh default store if the file does not exist.
    pub fn load_from_file(path: impl AsRef<Path>) -> io::Result<Self> {
        let path = path.as_ref();
        if !path.exists() {
            return Ok(Self::new());
        }
        let raw = fs::read_to_string(path)?;
        let state: StoreState = serde_json::from_str(&raw)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        Ok(Self::from_state(state))
    }

    /// Persists state atomically (write temp file in same directory + rename).
    pub fn save_to_file(&self, path: impl AsRef<Path>) -> io::Result<()> {
        let path = path.as_ref();
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        let tmp = path.with_extension("json.tmp");
        let data = serde_json::to_string_pretty(&self.state).map_err(io::Error::other)?;
        fs::write(&tmp, data)?;
        fs::rename(&tmp, path)?;
        Ok(())
    }

    // -------------------------------------------------------------------------
    // State reads & simple toggles
    // -------------------------------------------------------------------------

    pub fn delay_minutes(&self) -> i64 {
        self.state.delay_minutes
    }

    pub fn blocked_apps(&self) -> &BTreeSet<String> {
        &self.state.blocked_apps
    }

    pub fn known_apps(&self) -> &BTreeSet<String> {
        &self.state.known_apps
    }

    pub fn install_blocked(&self) -> &BTreeSet<String> {
        &self.state.install_blocked
    }

    pub fn is_install_blocked(&self, pkg: &str) -> bool {
        self.state.install_blocked.contains(pkg)
    }

    pub fn blocked_web(&self) -> &BTreeSet<String> {
        &self.state.blocked_web
    }

    pub fn enabled_elements(&self) -> &BTreeSet<String> {
        &self.state.enabled_elements
    }

    pub fn firewall_enabled(&self) -> bool {
        self.state.firewall_enabled
    }

    pub fn set_firewall_enabled(&mut self, on: bool) {
        self.state.firewall_enabled = on;
    }

    pub fn firewall_lockdown(&self) -> bool {
        self.state.firewall_lockdown
    }

    pub fn set_firewall_lockdown(&mut self, on: bool) {
        self.state.firewall_lockdown = on;
    }

    pub fn remote_cosmetics_enabled(&self) -> bool {
        self.state.remote_cosmetics_enabled
    }

    pub fn set_remote_cosmetics_enabled(&mut self, on: bool) {
        self.state.remote_cosmetics_enabled = on;
    }

    /// Builds the `document_start` cosmetic CSS/JS script for the store's currently active rules.
    pub fn cosmetic_script(&self) -> String {
        let active = self.effective_enabled_elements(time::now_minute_of_day());
        build_cosmetic_script(&active, self.state.remote_cosmetics_enabled)
    }

    pub fn repaired(&self) -> bool {
        self.state.repaired
    }

    pub fn mark_repaired(&mut self) {
        self.state.repaired = true;
    }

    // -------------------------------------------------------------------------
    // Browser state (tabs, history, bookmarks)
    // -------------------------------------------------------------------------

    pub fn saved_tabs(&self) -> &[String] {
        &self.state.saved_tabs
    }

    pub fn saved_tab_index(&self) -> usize {
        self.state.saved_tab_index
    }

    pub fn save_tabs(&mut self, urls: Vec<String>, current: usize) {
        self.state.saved_tabs = urls;
        self.state.saved_tab_index = current;
    }

    pub fn history(&self) -> &[String] {
        &self.state.history
    }

    pub fn add_history(&mut self, url: impl Into<String>) {
        self.add_history_entry(url, "", time::now_ms());
    }

    pub fn add_history_entry(
        &mut self,
        url: impl Into<String>,
        title: impl Into<String>,
        visited_ms: i64,
    ) {
        let url = url.into();
        let title = title.into();
        if url.trim().is_empty() {
            return;
        }
        self.state.history.retain(|u| u != &url);
        self.state.history.insert(0, url.clone());
        self.state.history.truncate(300);

        if let Some(front) = self.state.history_entries.first_mut() {
            if front.url == url && (visited_ms - front.visited_ms).abs() < 60_000 {
                front.visited_ms = visited_ms;
                if !title.trim().is_empty() {
                    front.title = title;
                }
                return;
            }
        }
        self.state.history_entries.insert(
            0,
            HistoryEntry {
                url,
                title,
                visited_ms,
            },
        );
        self.state.history_entries.truncate(500);
    }

    pub fn remove_history_entry(&mut self, url: &str, visited_ms: Option<i64>) {
        if let Some(ts) = visited_ms {
            self.state
                .history_entries
                .retain(|e| !(e.url == url && e.visited_ms == ts));
        } else {
            self.state.history_entries.retain(|e| e.url != url);
        }
        if !self.state.history_entries.iter().any(|e| e.url == url) {
            self.state.history.retain(|u| u != url);
        }
    }

    pub fn clear_history(&mut self) {
        self.state.history.clear();
        self.state.history_entries.clear();
    }

    pub fn bookmarks(&self) -> &[Bookmark] {
        &self.state.bookmarks
    }

    pub fn is_bookmarked(&self, url: &str) -> bool {
        self.state.bookmarks.iter().any(|b| b.url == url)
    }

    pub fn add_bookmark(&mut self, url: impl Into<String>, title: impl Into<String>) {
        self.add_bookmark_in_folder(url, title, "");
    }

    pub fn add_bookmark_in_folder(
        &mut self,
        url: impl Into<String>,
        title: impl Into<String>,
        folder: impl Into<String>,
    ) {
        let url = url.into();
        let title = title.into();
        let folder = folder.into().trim().to_string();
        let existing_idx = self.state.bookmarks.iter().position(|b| b.url == url);
        let entry = Bookmark { url, title, folder };
        if let Some(idx) = existing_idx {
            self.state.bookmarks[idx] = entry;
        } else {
            self.state.bookmarks.insert(0, entry);
        }
    }

    pub fn import_bookmarks(&mut self, items: Vec<Bookmark>) {
        for item in items {
            if item.url.trim().is_empty() {
                continue;
            }
            self.add_bookmark_in_folder(item.url, item.title, item.folder);
        }
    }

    pub fn remove_bookmark(&mut self, url: &str) {
        self.state.bookmarks.retain(|b| b.url != url);
    }

    pub fn downloads(&self) -> &[DownloadEntry] {
        &self.state.downloads
    }

    pub fn add_download(&mut self, url: impl Into<String>, name: impl Into<String>) {
        self.add_download_at(url, name, time::now_ms());
    }

    pub fn add_download_at(
        &mut self,
        url: impl Into<String>,
        name: impl Into<String>,
        now_ms: i64,
    ) {
        self.state.downloads.insert(
            0,
            DownloadEntry {
                url: url.into(),
                name: name.into(),
                time_ms: now_ms,
            },
        );
        self.state.downloads.truncate(200);
    }

    pub fn clear_downloads(&mut self) {
        self.state.downloads.clear();
    }

    // -------------------------------------------------------------------------
    // Pending queue accessors
    // -------------------------------------------------------------------------

    pub fn pending_mut(&mut self) -> PendingQueue<'_> {
        PendingQueue::new(&mut self.state.pending)
    }

    pub fn pending_unblock_at(&self, pkg: &str) -> Option<i64> {
        at_slice(&self.state.pending, PendingKind::UnblockApp, pkg)
    }

    pub fn pending_web_removal_at(&self, pattern: &str) -> Option<i64> {
        at_slice(&self.state.pending, PendingKind::RemoveWeb, pattern)
    }

    pub fn pending_element_at(&self, id: &str) -> Option<i64> {
        at_slice(&self.state.pending, PendingKind::DisableElement, id)
    }

    pub fn pending_import_removal_at(&self, id: &str) -> Option<i64> {
        at_slice(&self.state.pending, PendingKind::RemoveImportedList, id)
    }

    pub fn pending_unblocks(&self) -> BTreeMap<String, i64> {
        by_kind_slice(&self.state.pending, PendingKind::UnblockApp)
    }

    pub fn pending_web_removals(&self) -> BTreeMap<String, i64> {
        by_kind_slice(&self.state.pending, PendingKind::RemoveWeb)
    }

    pub fn pending_elements(&self) -> BTreeMap<String, i64> {
        by_kind_slice(&self.state.pending, PendingKind::DisableElement)
    }

    pub fn pending_list_removals(&self) -> BTreeMap<String, i64> {
        by_kind_slice(&self.state.pending, PendingKind::RemoveImportedList)
    }

    pub fn pending_delay(&self) -> Option<(i64, i64)> {
        delay_slice(&self.state.pending)
    }

    pub fn pending_list_delay_at(&self, list_id: &str) -> Option<i64> {
        self.state
            .pending
            .iter()
            .filter(|a| {
                a.kind == PendingKind::LowerListDelay && schedule_key_of(&a.payload) == list_id
            })
            .map(|a| a.effective_ms)
            .min()
    }

    pub fn pending_schedule_at(&self, key: &str) -> Option<i64> {
        self.state
            .pending
            .iter()
            .filter(|a| {
                matches!(a.kind, PendingKind::WidenWindow | PendingKind::RaiseQuota)
                    && schedule_key_of(&a.payload) == key
            })
            .map(|a| a.effective_ms)
            .min()
    }

    // -------------------------------------------------------------------------
    // Grace period & per-list reflection delay
    // -------------------------------------------------------------------------

    fn delay_unit_to_ms(&self, raw: i64) -> i64 {
        if let Some(cap) = self.dev_delay_seconds_cap {
            raw.clamp(0, cap).saturating_mul(1_000)
        } else {
            raw.clamp(0, 525_600).saturating_mul(60_000)
        }
    }

    fn clamp_delay_value(&self, raw: i64) -> i64 {
        if let Some(cap) = self.dev_delay_seconds_cap {
            raw.clamp(0, cap)
        } else {
            raw.clamp(0, 525_600)
        }
    }

    fn effective_general(&self, now_ms: i64) -> i64 {
        now_ms.saturating_add(self.delay_unit_to_ms(self.state.delay_minutes))
    }

    pub fn list_delay_minutes(&self, list_id: &str) -> Option<i64> {
        self.state.list_delays.get(list_id).copied()
    }

    pub fn set_list_delay(&mut self, list_id: &str, minutes: Option<i64>) {
        match minutes {
            Some(m) => {
                let clamped = self.clamp_delay_value(m);
                self.state.list_delays.insert(list_id.to_string(), clamped);
            }
            None => {
                self.state.list_delays.remove(list_id);
            }
        }
    }

    pub fn effective_delay_min(&self, list_id: &str) -> i64 {
        self.list_delay_minutes(list_id)
            .unwrap_or(self.state.delay_minutes)
    }

    fn governing_list_id(&self, key: &str) -> String {
        if let Some(id) = key.strip_prefix("list:") {
            id.to_string()
        } else {
            self.list_id_of(key)
        }
    }

    pub fn effective_delay_for(&self, key: &str) -> i64 {
        let list_id = self.governing_list_id(key);
        self.effective_delay_min(&list_id)
    }

    fn effective_instant_for(&self, key: &str, now_ms: i64) -> i64 {
        now_ms.saturating_add(self.delay_unit_to_ms(self.effective_delay_for(key)))
    }

    pub fn request_list_delay(&mut self, list_id: &str, minutes: Option<i64>) {
        self.request_list_delay_at(list_id, minutes, time::now_ms());
    }

    pub fn request_list_delay_at(&mut self, list_id: &str, minutes: Option<i64>, now_ms: i64) {
        let minutes = minutes.map(|m| self.clamp_delay_value(m));
        self.clear_pending_list_delay(list_id);
        let current = self.effective_delay_min(list_id);
        let target = minutes.unwrap_or(self.state.delay_minutes);
        if target >= current || current <= 0 {
            self.set_list_delay(list_id, minutes);
        } else {
            let target_str = minutes.map(|m| m.to_string()).unwrap_or_default();
            let eff = now_ms.saturating_add(self.delay_unit_to_ms(current));
            self.pending_mut().add(
                PendingKind::LowerListDelay,
                schedule_payload(list_id, &target_str),
                eff,
            );
        }
    }

    fn clear_pending_list_delay(&mut self, list_id: &str) {
        self.state.pending.retain(|a| {
            !(a.kind == PendingKind::LowerListDelay && schedule_key_of(&a.payload) == list_id)
        });
    }

    // -------------------------------------------------------------------------
    // Tighten / loosen mutations (apps, web, elements, delay, schedules)
    // -------------------------------------------------------------------------

    pub fn block_app(&mut self, pkg: &str) {
        self.block_app_at(pkg, time::now_ms());
    }

    pub fn block_app_at(&mut self, pkg: &str, _now_ms: i64) {
        let lower = pkg.trim().to_ascii_lowercase();
        if matches!(
            lower.as_str(),
            "" | "dorabora"
                | "dorabora-desktop"
                | "dorabora_daemon"
                | "electron"
                | "com.dorabora"
                | "com.dorabora.desktop"
                | "tst-desktop"
                | "tst_daemon"
                | "tstfaasaopwsw"
                | "tstfaasaopwsw-desktop"
                | "com.tstfaasaopwsw"
                | "com.tstfaasaopwsw.desktop"
        ) {
            return;
        }
        self.pending_mut().cancel(PendingKind::UnblockApp, pkg);
        self.state.blocked_apps.insert(pkg.to_string());
        self.state.install_blocked.insert(pkg.to_string());
        self.state.known_apps.insert(pkg.to_string());
    }

    pub fn unblock_app(&mut self, pkg: &str) {
        self.unblock_app_at(pkg, time::now_ms());
    }

    pub fn unblock_app_at(&mut self, pkg: &str, now_ms: i64) {
        let key = ScheduleKeys::app(pkg);
        if self.effective_delay_for(&key) <= 0 {
            self.state.blocked_apps.remove(pkg);
            self.state.install_blocked.remove(pkg);
            self.cleanup_inactive_facet_membership(&key);
        } else if self.pending_unblock_at(pkg).is_none() && self.state.blocked_apps.contains(pkg) {
            let eff = self.effective_instant_for(&key, now_ms);
            self.pending_mut().add(PendingKind::UnblockApp, pkg, eff);
        }
    }

    pub fn block_web(&mut self, pattern: &str) {
        self.block_web_at(pattern, time::now_ms());
    }

    pub fn block_web_at(&mut self, pattern: &str, _now_ms: i64) {
        self.pending_mut().cancel(PendingKind::RemoveWeb, pattern);
        self.state.blocked_web.insert(pattern.to_string());
    }

    pub fn unblock_web(&mut self, pattern: &str) {
        self.unblock_web_at(pattern, time::now_ms());
    }

    pub fn unblock_web_at(&mut self, pattern: &str, now_ms: i64) {
        let key = ScheduleKeys::web(pattern);
        if self.effective_delay_for(&key) <= 0 {
            self.state.blocked_web.remove(pattern);
            self.cleanup_inactive_facet_membership(&key);
        } else if self.pending_web_removal_at(pattern).is_none()
            && self.state.blocked_web.contains(pattern)
        {
            let eff = self.effective_instant_for(&key, now_ms);
            self.pending_mut().add(PendingKind::RemoveWeb, pattern, eff);
        }
    }

    pub fn enable_element(&mut self, id: &str) {
        self.enable_element_at(id, time::now_ms());
    }

    pub fn enable_element_at(&mut self, id: &str, _now_ms: i64) {
        self.pending_mut().cancel(PendingKind::DisableElement, id);
        self.state.enabled_elements.insert(id.to_string());
    }

    pub fn disable_element(&mut self, id: &str) {
        self.disable_element_at(id, time::now_ms());
    }

    pub fn disable_element_at(&mut self, id: &str, now_ms: i64) {
        let key = ScheduleKeys::elem(id);
        if self.effective_delay_for(&key) <= 0 {
            self.state.enabled_elements.remove(id);
            self.cleanup_inactive_facet_membership(&key);
        } else if self.pending_element_at(id).is_none() && self.state.enabled_elements.contains(id)
        {
            let eff = self.effective_instant_for(&key, now_ms);
            self.pending_mut().add(PendingKind::DisableElement, id, eff);
        }
    }

    pub fn request_delay(&mut self, new_min: i64) {
        self.request_delay_at(new_min, time::now_ms());
    }

    /// Maximum active reflection delay across global and all custom lists (Pluckeye invariant:
    /// uninstalling cannot bypass a longer delay configured on any list).
    pub fn effective_uninstall_delay_min(&self) -> i64 {
        let max_list = self.state.list_delays.values().copied().max().unwrap_or(0);
        self.state.delay_minutes.max(max_list).max(0)
    }

    pub fn pending_uninstall_at(&self) -> Option<i64> {
        self.state
            .pending
            .iter()
            .filter(|a| a.kind == PendingKind::UninstallApp)
            .map(|a| a.effective_ms)
            .min()
    }

    pub fn uninstall_authorized(&self) -> bool {
        self.state.uninstall_authorized
    }

    pub fn request_uninstall(&mut self) {
        self.request_uninstall_at(time::now_ms());
    }

    pub fn request_uninstall_at(&mut self, now_ms: i64) {
        let wait_min = self.effective_uninstall_delay_min();
        if wait_min <= 0 {
            self.pending_mut().cancel_kind(PendingKind::UninstallApp);
            self.state.uninstall_authorized = true;
            return;
        }
        if self.state.uninstall_authorized || self.pending_uninstall_at().is_some() {
            return;
        }
        let eff = now_ms.saturating_add(self.delay_unit_to_ms(wait_min));
        self.pending_mut().add(PendingKind::UninstallApp, "", eff);
    }

    pub fn cancel_uninstall(&mut self) {
        self.pending_mut().cancel_kind(PendingKind::UninstallApp);
        self.state.uninstall_authorized = false;
    }

    pub fn request_delay_at(&mut self, new_min: i64, now_ms: i64) {
        let new_min = self.clamp_delay_value(new_min);
        self.pending_mut().cancel_kind(PendingKind::LowerDelay);
        if new_min >= self.state.delay_minutes {
            self.state.delay_minutes = new_min;
        } else {
            let eff = self.effective_general(now_ms);
            self.pending_mut()
                .add(PendingKind::LowerDelay, new_min.to_string(), eff);
        }
    }

    // -------------------------------------------------------------------------
    // Schedules: windows & quotas
    // -------------------------------------------------------------------------

    pub fn windows(&self) -> &BTreeMap<String, Window> {
        &self.state.windows
    }

    pub fn window_for(&self, key: &str) -> Option<Window> {
        self.state.windows.get(key).copied()
    }

    pub fn set_window(&mut self, key: &str, window: Option<Window>) {
        match window {
            Some(w) => {
                self.state.windows.insert(key.to_string(), w);
            }
            None => {
                self.state.windows.remove(key);
            }
        }
    }

    pub fn quotas(&self) -> &BTreeMap<String, i32> {
        &self.state.quotas
    }

    pub fn quota_for(&self, key: &str) -> Option<i32> {
        self.state.quotas.get(key).copied()
    }

    pub fn set_quota(&mut self, key: &str, minutes: Option<i32>) {
        match minutes {
            Some(m) if m > 0 => {
                self.state.quotas.insert(key.to_string(), m);
            }
            _ => {
                self.state.quotas.remove(key);
            }
        }
    }

    fn clear_pending_schedule(&mut self, kind: PendingKind, key: &str) {
        self.state
            .pending
            .retain(|a| !(a.kind == kind && schedule_key_of(&a.payload) == key));
    }

    pub fn request_window(&mut self, key: &str, window: Option<Window>) {
        self.request_window_at(key, window, time::now_ms());
    }

    pub fn request_window_at(&mut self, key: &str, window: Option<Window>, now_ms: i64) {
        self.clear_pending_schedule(PendingKind::WidenWindow, key);
        if self.effective_delay_for(key) <= 0 || !window_loosens(self.window_for(key), window) {
            self.set_window(key, window);
        } else {
            let target = window
                .map(|w| format!("{}-{}", w.start_min, w.end_min))
                .unwrap_or_default();
            let eff = self.effective_instant_for(key, now_ms);
            self.pending_mut().add(
                PendingKind::WidenWindow,
                schedule_payload(key, &target),
                eff,
            );
        }
    }

    pub fn request_quota(&mut self, key: &str, minutes: Option<i32>) {
        self.request_quota_at(key, minutes, time::now_ms());
    }

    pub fn request_quota_at(&mut self, key: &str, minutes: Option<i32>, now_ms: i64) {
        self.clear_pending_schedule(PendingKind::RaiseQuota, key);
        let normalized = minutes.filter(|&m| m > 0);
        if self.effective_delay_for(key) <= 0 || !quota_loosens(self.quota_for(key), normalized) {
            self.set_quota(key, normalized);
        } else {
            let target = normalized.map(|m| m.to_string()).unwrap_or_default();
            let eff = self.effective_instant_for(key, now_ms);
            self.pending_mut()
                .add(PendingKind::RaiseQuota, schedule_payload(key, &target), eff);
        }
    }

    // -------------------------------------------------------------------------
    // User rules
    // -------------------------------------------------------------------------

    pub fn user_rules(&self) -> &BTreeSet<String> {
        &self.state.user_rules
    }

    pub fn add_user_rule(&mut self, pattern: &str) {
        self.add_user_rule_at(pattern, time::now_ms());
    }

    pub fn add_user_rule_at(&mut self, pattern: &str, now_ms: i64) {
        self.state.user_rules.insert(pattern.to_string());
        self.block_web_at(pattern, now_ms);
    }

    pub fn delete_user_rule(&mut self, pattern: &str) {
        self.delete_user_rule_at(pattern, time::now_ms());
    }

    pub fn delete_user_rule_at(&mut self, pattern: &str, now_ms: i64) {
        let key = ScheduleKeys::web(pattern);
        if self.effective_delay_for(&key) <= 0 {
            self.remove_user_rule(pattern);
        } else if self.pending_web_removal_at(pattern).is_none()
            && (self.state.blocked_web.contains(pattern) || self.state.user_rules.contains(pattern))
        {
            let eff = self.effective_instant_for(&key, now_ms);
            self.pending_mut().add(PendingKind::RemoveWeb, pattern, eff);
        }
    }

    pub fn remove_user_rule(&mut self, pattern: &str) {
        self.state.blocked_web.remove(pattern);
        self.pending_mut().cancel(PendingKind::RemoveWeb, pattern);
        self.purge_user_rule_object(pattern);
    }

    fn purge_user_rule_object(&mut self, pattern: &str) {
        self.state.user_rules.remove(pattern);
        let key = ScheduleKeys::web(pattern);
        self.set_window(&key, None);
        self.set_quota(&key, None);
        self.state.rule_members.remove(&key);
    }

    pub fn rename_user_rule(&mut self, old: &str, new: &str) {
        if new == old {
            return;
        }
        let key = ScheduleKeys::web(old);
        if self.effective_delay_for(&key) <= 0 {
            self.remove_user_rule(old);
        } else {
            self.delete_user_rule_at(old, time::now_ms());
        }
        self.add_user_rule(new);
    }

    // -------------------------------------------------------------------------
    // Rule lists ("playlists") & imported blocklists
    // -------------------------------------------------------------------------

    fn ensure_default_list(&mut self) {
        if !self.state.rule_lists.iter().any(|l| l.is_default) {
            self.state.rule_lists.push(RuleList {
                id: DEFAULT_LIST_ID.to_string(),
                name: "My rules".to_string(),
                is_default: true,
                source_url: None,
            });
        }
    }

    pub fn rule_lists(&self) -> Vec<RuleList> {
        let mut lists = self.state.rule_lists.clone();
        if !lists.iter().any(|l| l.is_default) {
            lists.push(RuleList {
                id: DEFAULT_LIST_ID.to_string(),
                name: "My rules".to_string(),
                is_default: true,
                source_url: None,
            });
        }
        lists.sort_by(|a, b| {
            b.is_default
                .cmp(&a.is_default)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        lists
    }

    pub fn create_list(&mut self, name: &str, source_url: Option<String>) -> String {
        self.ensure_default_list();
        let base = format!("l{}", time::now_ms());
        let mut id = base.clone();
        let mut suffix = 1u32;
        while self.state.rule_lists.iter().any(|l| l.id == id) {
            id = format!("{base}_{suffix}");
            suffix += 1;
        }
        let clean_name = if name.trim().is_empty() {
            "New list".to_string()
        } else {
            name.trim().to_string()
        };
        self.state.rule_lists.push(RuleList {
            id: id.clone(),
            name: clean_name,
            is_default: false,
            source_url,
        });
        id
    }

    pub fn rename_list(&mut self, id: &str, name: &str) {
        let trimmed = name.trim();
        if trimmed.is_empty() {
            return;
        }
        for list in &mut self.state.rule_lists {
            if list.id == id {
                list.name = trimmed.to_string();
            }
        }
    }

    pub fn delete_list(&mut self, id: &str) {
        if id == DEFAULT_LIST_ID {
            return;
        }
        // Anti-bypass guard: refuse immediate deletion of a non-empty or stricter list
        // while a non-zero reflection delay governs it.
        let list_key = ScheduleKeys::list(id);
        let has_members = !self.members_of(id).is_empty()
            || self
                .state
                .imported_domains
                .get(id)
                .is_some_and(|d| !d.is_empty());
        let has_stricter_rules = self.effective_delay_min(id) > self.state.delay_minutes
            || self.state.windows.contains_key(&list_key)
            || self.state.quotas.contains_key(&list_key);
        if self.effective_delay_min(id) > 0 && (has_members || has_stricter_rules) {
            return;
        }
        self.delete_list_unchecked(id);
    }

    fn delete_list_unchecked(&mut self, id: &str) {
        if id == DEFAULT_LIST_ID {
            return;
        }
        let list_key = ScheduleKeys::list(id);
        self.state.rule_members.retain(|_, v| v != id);
        self.state.rule_members.remove(&ScheduleKeys::import(id));
        self.clear_import_domains(id);
        self.state.list_delays.remove(id);
        self.state.windows.remove(&list_key);
        self.state.quotas.remove(&list_key);
        self.clear_pending_list_delay(id);
        self.state.pending.retain(|a| {
            let key = schedule_key_of(&a.payload);
            key != list_key && a.payload != id
        });
        self.state.rule_lists.retain(|l| l.id != id);
    }

    pub fn remove_imported_list(&mut self, id: &str) {
        self.remove_imported_list_at(id, time::now_ms());
    }

    pub fn cancel_imported_list_removal(&mut self, id: &str) {
        self.pending_mut()
            .cancel(PendingKind::RemoveImportedList, id);
    }

    pub fn remove_imported_list_at(&mut self, id: &str, now_ms: i64) {
        if id == DEFAULT_LIST_ID {
            return;
        }
        let parent_id = self.list_id_of(&ScheduleKeys::import(id));
        let key = if self.state.list_delays.contains_key(id) {
            ScheduleKeys::list(id)
        } else {
            ScheduleKeys::list(&parent_id)
        };
        if self.effective_delay_for(&key) <= 0 {
            self.delete_list_unchecked(id);
        } else if self.pending_import_removal_at(id).is_none() {
            let eff = self.effective_instant_for(&key, now_ms);
            self.pending_mut()
                .add(PendingKind::RemoveImportedList, id, eff);
        }
    }

    pub fn list_id_of(&self, facet: &str) -> String {
        self.state
            .rule_members
            .get(facet)
            .cloned()
            .unwrap_or_else(|| DEFAULT_LIST_ID.to_string())
    }

    fn cleanup_inactive_facet_membership(&mut self, facet: &str) {
        if !self.active_facets().contains(facet) {
            self.state.rule_members.remove(facet);
        }
    }

    fn can_reassign_facet(&self, facet: &str, target_list: &str) -> bool {
        if !self
            .state
            .rule_lists
            .iter()
            .any(|l| !l.is_imported() && l.id == target_list)
            && target_list != DEFAULT_LIST_ID
        {
            return false;
        }
        let old_list = self.list_id_of(facet);
        if old_list == target_list {
            return true;
        }
        // Any rule that is not yet active/locked can freely be placed into any target list
        // before locking, even if the Default list carries a stricter delay, window, or quota.
        if !self.active_facets().contains(facet) {
            return true;
        }
        let old_delay = self.effective_delay_min(&old_list);
        if old_delay > 0 && self.effective_delay_min(target_list) < old_delay {
            return false;
        }
        let old_key = ScheduleKeys::list(&old_list);
        let new_key = ScheduleKeys::list(target_list);
        if self.state.windows.contains_key(&old_key) && !self.state.windows.contains_key(&new_key) {
            return false;
        }
        if let Some(old_q) = self.quota_for(&old_key) {
            match self.quota_for(&new_key) {
                None => return false,
                Some(new_q) if new_q > old_q => return false,
                _ => {}
            }
        }
        true
    }

    pub fn assign_to_list(&mut self, facet: &str, list_id: &str) {
        if !self.can_reassign_facet(facet, list_id) {
            return;
        }
        if list_id == DEFAULT_LIST_ID {
            self.state.rule_members.remove(facet);
        } else {
            self.state
                .rule_members
                .insert(facet.to_string(), list_id.to_string());
        }
    }

    pub fn unassign(&mut self, facet: &str) {
        self.assign_to_list(facet, DEFAULT_LIST_ID);
    }

    /// Assigns a freshly created imported blocklist to its requested parent list at creation time,
    /// bypassing the anti-escape guard since this is initial placement rather than loosening.
    pub fn assign_new_import_to_list(&mut self, import_id: &str, parent_list_id: &str) {
        if parent_list_id == DEFAULT_LIST_ID {
            self.state
                .rule_members
                .remove(&ScheduleKeys::import(import_id));
            return;
        }
        if self
            .state
            .rule_lists
            .iter()
            .any(|l| !l.is_imported() && l.id == parent_list_id)
        {
            self.state
                .rule_members
                .insert(ScheduleKeys::import(import_id), parent_list_id.to_string());
        }
    }

    pub fn active_facets(&self) -> BTreeSet<String> {
        let mut f = BTreeSet::new();
        for p in &self.state.blocked_apps {
            f.insert(ScheduleKeys::app(p));
        }
        for w in &self.state.blocked_web {
            f.insert(ScheduleKeys::web(w));
        }
        for e in &self.state.enabled_elements {
            f.insert(ScheduleKeys::elem(e));
        }
        for l in &self.state.rule_lists {
            if l.is_imported() {
                f.insert(ScheduleKeys::import(&l.id));
            }
        }
        for k in self.state.windows.keys() {
            if !k.starts_with("list:") {
                f.insert(k.clone());
            }
        }
        for k in self.state.quotas.keys() {
            if !k.starts_with("list:") {
                f.insert(k.clone());
            }
        }
        f
    }

    pub fn members_of(&self, list_id: &str) -> Vec<String> {
        self.active_facets()
            .into_iter()
            .filter(|f| self.list_id_of(f) == list_id)
            .collect()
    }

    pub fn all_app_facets(&self) -> BTreeSet<String> {
        self.active_facets()
            .into_iter()
            .filter_map(|f| f.strip_prefix("app:").map(str::to_string))
            .collect()
    }

    pub fn quota_list_app_packages(&self) -> BTreeSet<String> {
        self.active_facets()
            .into_iter()
            .filter_map(|f| {
                let pkg = f.strip_prefix("app:")?;
                let lid = self.list_id_of(&f);
                self.quota_for(&ScheduleKeys::list(&lid))?;
                Some(pkg.to_string())
            })
            .collect()
    }

    // -------------------------------------------------------------------------
    // Imported blocklist domains
    // -------------------------------------------------------------------------

    pub fn import_domains(&self, list_id: &str) -> BTreeSet<String> {
        self.state
            .imported_domains
            .get(list_id)
            .cloned()
            .unwrap_or_default()
    }

    pub fn import_count(&self, list_id: &str) -> usize {
        self.state
            .imported_domains
            .get(list_id)
            .map(|s| s.len())
            .unwrap_or(0)
    }

    pub fn set_import_domains(&mut self, list_id: &str, domains: impl IntoIterator<Item = String>) {
        let set: BTreeSet<String> = domains.into_iter().collect();
        self.state.imported_domains.insert(list_id.to_string(), set);
        self.import_cache = None;
    }

    pub fn clear_import_domains(&mut self, list_id: &str) {
        self.state.imported_domains.remove(list_id);
        self.state.imported_last_refresh.remove(list_id);
        self.import_cache = None;
    }

    pub fn last_import_refresh(&self, list_id: &str) -> i64 {
        self.state
            .imported_last_refresh
            .get(list_id)
            .copied()
            .unwrap_or(0)
    }

    pub fn mark_import_refreshed(&mut self, list_id: &str, now_ms: i64) {
        self.state
            .imported_last_refresh
            .insert(list_id.to_string(), now_ms);
    }

    pub fn all_imported_domains(&mut self) -> &HashSet<String> {
        if self.import_cache.is_none() {
            let mut all = HashSet::new();
            for list in &self.state.rule_lists {
                if list.is_imported() {
                    if let Some(domains) = self.state.imported_domains.get(&list.id) {
                        for d in domains {
                            all.insert(d.clone());
                        }
                    }
                }
            }
            self.import_cache = Some(all);
        }
        self.import_cache.as_ref().expect("cache populated")
    }

    pub fn is_domain_import_blocked(&mut self, host: &str) -> bool {
        self.is_domain_import_blocked_at(host, time::now_minute_of_day(), time::today_stamp())
    }

    pub fn is_domain_import_blocked_at(&mut self, host: &str, now_min: i32, today: i32) -> bool {
        let lower = host.trim().trim_end_matches('.').to_ascii_lowercase();
        if self.state.windows.is_empty() && self.state.quotas.is_empty() {
            let all = self.all_imported_domains();
            return suffix_match(&lower, all);
        }
        let imported_ids: Vec<String> = self
            .state
            .rule_lists
            .iter()
            .filter(|l| l.is_imported())
            .map(|l| l.id.clone())
            .collect();
        for id in imported_ids {
            let facet = ScheduleKeys::import(&id);
            let parent_id = self.list_id_of(&facet);
            let parent_key = ScheduleKeys::list(&parent_id);
            let parent_window = self.window_for(&parent_key);
            let facet_window = self.window_for(&facet);
            let has_any_window = facet_window.is_some() || parent_window.is_some();
            let allowed_by_window = has_any_window
                && facet_window.is_none_or(|w| w.allows(now_min))
                && parent_window.is_none_or(|lw| lw.allows(now_min))
                && !self.quota_exhausted_for_day(&facet, today)
                && !self.list_quota_spent_for_day(&parent_id, today);
            if allowed_by_window {
                continue;
            }
            if let Some(domains) = self.state.imported_domains.get(&id) {
                if suffix_match_btree(&lower, domains) {
                    return true;
                }
            }
        }
        false
    }

    pub fn is_url_import_blocked(&mut self, url: &str) -> bool {
        self.is_url_import_blocked_at(url, time::now_minute_of_day(), time::today_stamp())
    }

    pub fn is_url_import_blocked_at(&mut self, url: &str, now_min: i32, today: i32) -> bool {
        let h = url_rules::host(url);
        self.is_domain_import_blocked_at(&h, now_min, today)
    }

    // -------------------------------------------------------------------------
    // Daily usage counters & quotas
    // -------------------------------------------------------------------------

    fn ensure_usage_day(&mut self, today: i32) {
        if self.state.usage_day != today {
            self.state.usage_day = today;
            self.state.usage_seconds.clear();
        }
    }

    pub fn used_seconds_today(&self, key: &str) -> i32 {
        self.used_seconds_for_day(key, time::today_stamp())
    }

    pub fn used_seconds_for_day(&self, key: &str, today: i32) -> i32 {
        if self.state.usage_day != today {
            return 0;
        }
        self.state.usage_seconds.get(key).copied().unwrap_or(0)
    }

    pub fn add_usage_seconds(&mut self, key: &str, secs: i32) {
        self.add_usage_seconds_for_day(key, secs, time::today_stamp());
    }

    pub fn add_usage_seconds_for_day(&mut self, key: &str, secs: i32, today: i32) {
        self.ensure_usage_day(today);
        let clamped = secs.clamp(0, 86_400);
        let entry = self.state.usage_seconds.entry(key.to_string()).or_insert(0);
        *entry = entry.saturating_add(clamped);
    }

    pub fn set_usage_seconds(&mut self, key: &str, secs: i32) {
        self.set_usage_seconds_for_day(key, secs, time::today_stamp());
    }

    pub fn set_usage_seconds_for_day(&mut self, key: &str, secs: i32, today: i32) {
        self.ensure_usage_day(today);
        self.state
            .usage_seconds
            .insert(key.to_string(), secs.clamp(0, 86_400));
    }

    pub fn quota_exhausted(&self, key: &str) -> bool {
        self.quota_exhausted_for_day(key, time::today_stamp())
    }

    pub fn quota_exhausted_for_day(&self, key: &str, today: i32) -> bool {
        let Some(q) = self.quota_for(key) else {
            return false;
        };
        let limit = q.clamp(0, 1_440).saturating_mul(60);
        self.used_seconds_for_day(key, today) >= limit
    }

    pub fn quota_remaining_seconds(&self, key: &str) -> Option<i32> {
        self.quota_remaining_seconds_for_day(key, time::today_stamp())
    }

    pub fn quota_remaining_seconds_for_day(&self, key: &str, today: i32) -> Option<i32> {
        let q = self.quota_for(key)?;
        let limit = q.clamp(0, 1_440).saturating_mul(60);
        Some(
            limit
                .saturating_sub(self.used_seconds_for_day(key, today))
                .max(0),
        )
    }

    pub fn list_used_seconds(&self, list_id: &str) -> i32 {
        self.list_used_seconds_for_day(list_id, time::today_stamp())
    }

    pub fn list_used_seconds_for_day(&self, list_id: &str, today: i32) -> i32 {
        self.members_of(list_id)
            .into_iter()
            .filter(|f| f.starts_with("web:") || f.starts_with("elem:") || f.starts_with("app:"))
            .fold(0i32, |acc, f| {
                acc.saturating_add(self.used_seconds_for_day(&f, today))
            })
    }

    pub fn list_quota_remaining_seconds(&self, list_id: &str) -> Option<i32> {
        self.list_quota_remaining_seconds_for_day(list_id, time::today_stamp())
    }

    pub fn list_quota_remaining_seconds_for_day(&self, list_id: &str, today: i32) -> Option<i32> {
        let q = self.quota_for(&ScheduleKeys::list(list_id))?;
        let limit = q.clamp(0, 1_440).saturating_mul(60);
        Some(
            limit
                .saturating_sub(self.list_used_seconds_for_day(list_id, today))
                .max(0),
        )
    }

    fn list_quota_spent_for_day(&self, list_id: &str, today: i32) -> bool {
        let Some(q) = self.quota_for(&ScheduleKeys::list(list_id)) else {
            return false;
        };
        let limit = q.clamp(0, 1_440).saturating_mul(60);
        self.list_used_seconds_for_day(list_id, today) >= limit
    }

    pub fn list_blocks_facet(&self, facet: &str, now_min: i32, quota_counts: bool) -> bool {
        self.list_blocks_facet_for_day(facet, now_min, quota_counts, time::today_stamp())
    }

    pub fn list_blocks_facet_for_day(
        &self,
        facet: &str,
        now_min: i32,
        quota_counts: bool,
        today: i32,
    ) -> bool {
        let id = self.list_id_of(facet);
        let window_blocks = self
            .window_for(&ScheduleKeys::list(&id))
            .map(|w| !w.allows(now_min))
            .unwrap_or(false);
        window_blocks || (quota_counts && self.list_quota_spent_for_day(&id, today))
    }

    /// Counts `seconds` against every matching web/elem quota facet (both direct quotas and
    /// members of lists with a shared quota). Returns element IDs (`"x.com|Feed"`) that
    /// crossed their quota on this tick so the caller can hide them immediately.
    pub fn tick_usage(&mut self, url: &str, seconds: i32) -> Vec<String> {
        self.tick_usage_for_day(url, seconds, time::today_stamp())
    }

    pub fn tick_usage_for_day(&mut self, url: &str, seconds: i32, today: i32) -> Vec<String> {
        self.tick_usage_detailed_for_day(url, seconds, today).0
    }

    /// Increments matching quota counters for `url` and returns `(newly_hidden_elements, changed)`.
    /// When no quota matches `url`, returns `(Vec::new(), false)` without mutating state.
    pub fn tick_usage_detailed(&mut self, url: &str, seconds: i32) -> (Vec<String>, bool) {
        self.tick_usage_detailed_for_day(url, seconds, time::today_stamp())
    }

    pub fn tick_usage_detailed_for_day(
        &mut self,
        url: &str,
        seconds: i32,
        today: i32,
    ) -> (Vec<String>, bool) {
        if self.state.quotas.is_empty() {
            return (Vec::new(), false);
        }
        let host = url_rules::host(url);
        if host.is_empty() {
            return (Vec::new(), false);
        }
        let mut candidate_keys: BTreeSet<String> = self
            .state
            .quotas
            .keys()
            .filter(|k| k.starts_with("web:") || k.starts_with("elem:"))
            .cloned()
            .collect();

        // Also include web/elem members of lists that carry a shared list quota.
        let quota_lists: Vec<String> = self
            .state
            .quotas
            .keys()
            .filter_map(|k| k.strip_prefix("list:").map(str::to_string))
            .collect();
        for lid in &quota_lists {
            for member in self.members_of(lid) {
                if member.starts_with("web:") || member.starts_with("elem:") {
                    candidate_keys.insert(member);
                }
            }
        }

        if candidate_keys.is_empty() {
            return (Vec::new(), false);
        }

        let mut list_before: BTreeMap<String, i32> = BTreeMap::new();
        for lid in &quota_lists {
            list_before.insert(lid.clone(), self.list_used_seconds_for_day(lid, today));
        }

        let secs = seconds.clamp(1, 3_600);
        let mut newly_hidden_elems = Vec::new();
        let mut changed = false;
        let mut charged_quota_lists: BTreeSet<String> = BTreeSet::new();

        for key in candidate_keys {
            let matched = if let Some(pattern) = key.strip_prefix("web:") {
                url_rules::matches_url(url, pattern)
            } else if let Some(elem_id) = key.strip_prefix("elem:") {
                let site = elem_id.split('|').next().unwrap_or("");
                url_rules::matches_domain(&host, site)
            } else {
                false
            };
            if !matched {
                continue;
            }
            let has_direct_quota = self.quota_for(&key).is_some();
            let list_id = self.list_id_of(&key);
            let in_quota_list = self.quota_for(&ScheduleKeys::list(&list_id)).is_some();
            // Avoid N× overcounting when multiple elements/web rules of the same shared-quota
            // list match one URL simultaneously (e.g. YouTube Shorts + Feed + Comments in one list).
            if !has_direct_quota && in_quota_list && !charged_quota_lists.insert(list_id) {
                continue;
            }
            if !changed {
                self.ensure_usage_day(today);
                changed = true;
            }
            let before = self.state.usage_seconds.get(&key).copied().unwrap_or(0);
            let after = before.saturating_add(secs);
            self.state.usage_seconds.insert(key.clone(), after);

            if let Some(elem_id) = key.strip_prefix("elem:") {
                if let Some(limit_min) = self.quota_for(&key) {
                    let limit_sec = limit_min.clamp(0, 1_440).saturating_mul(60);
                    if before < limit_sec && after >= limit_sec {
                        newly_hidden_elems.push(elem_id.to_string());
                    }
                }
            }
        }
        if changed {
            for (lid, before_list) in list_before {
                let lk = ScheduleKeys::list(&lid);
                if let Some(limit_min) = self.quota_for(&lk) {
                    let limit_sec = limit_min.clamp(0, 1_440).saturating_mul(60);
                    let after_list = self.list_used_seconds_for_day(&lid, today);
                    if before_list < limit_sec && after_list >= limit_sec {
                        for member in self.members_of(&lid) {
                            if let Some(elem_id) = member.strip_prefix("elem:") {
                                if !newly_hidden_elems.iter().any(|e| e == elem_id) {
                                    newly_hidden_elems.push(elem_id.to_string());
                                }
                            }
                        }
                    }
                }
            }
        }
        (newly_hidden_elems, changed)
    }

    // -------------------------------------------------------------------------
    // Effective blocked sets & URL checks
    // -------------------------------------------------------------------------

    pub fn effective_blocked_apps(&self, now_min: i32) -> BTreeSet<String> {
        self.effective_blocked_apps_for_day(now_min, time::today_stamp())
    }

    pub fn effective_blocked_apps_for_day(&self, now_min: i32, today: i32) -> BTreeSet<String> {
        let mut out = self.state.blocked_apps.clone();
        for (key, w) in &self.state.windows {
            if let Some(pkg) = key.strip_prefix("app:") {
                if !w.allows(now_min) {
                    out.insert(pkg.to_string());
                }
            }
        }
        for key in self.state.quotas.keys() {
            if let Some(pkg) = key.strip_prefix("app:") {
                if self.quota_exhausted_for_day(key, today) {
                    out.insert(pkg.to_string());
                }
            }
        }
        for facet in self.active_facets() {
            if let Some(pkg) = facet.strip_prefix("app:") {
                if self.list_blocks_facet_for_day(&facet, now_min, true, today) {
                    out.insert(pkg.to_string());
                }
            }
        }
        out
    }

    pub fn effective_blocked_web(&self, now_min: i32) -> BTreeSet<String> {
        self.effective_blocked_web_for_day(now_min, time::today_stamp())
    }

    pub fn effective_blocked_web_for_day(&self, now_min: i32, today: i32) -> BTreeSet<String> {
        let mut out = self.state.blocked_web.clone();
        for (key, w) in &self.state.windows {
            if let Some(pattern) = key.strip_prefix("web:") {
                if !w.allows(now_min) {
                    out.insert(pattern.to_string());
                }
            }
        }
        for key in self.state.quotas.keys() {
            if let Some(pattern) = key.strip_prefix("web:") {
                if self.quota_exhausted_for_day(key, today) {
                    out.insert(pattern.to_string());
                }
            }
        }
        for facet in self.active_facets() {
            if let Some(pattern) = facet.strip_prefix("web:") {
                if self.list_blocks_facet_for_day(&facet, now_min, true, today) {
                    out.insert(pattern.to_string());
                }
            }
        }
        out
    }

    pub fn effective_enabled_elements(&self, now_min: i32) -> BTreeSet<String> {
        self.effective_enabled_elements_for_day(now_min, time::today_stamp())
    }

    pub fn effective_enabled_elements_for_day(&self, now_min: i32, today: i32) -> BTreeSet<String> {
        let windowed: BTreeSet<String> = self
            .state
            .windows
            .keys()
            .filter_map(|k| k.strip_prefix("elem:").map(str::to_string))
            .collect();
        let mut out: BTreeSet<String> = self
            .state
            .enabled_elements
            .difference(&windowed)
            .filter(|elem| {
                let lid = self.list_id_of(&ScheduleKeys::elem(elem));
                self.window_for(&ScheduleKeys::list(&lid)).is_none()
            })
            .cloned()
            .collect();
        for elem in &windowed {
            if let Some(w) = self.window_for(&ScheduleKeys::elem(elem)) {
                if !w.allows(now_min) {
                    out.insert(elem.clone());
                }
            }
        }
        for key in self.state.quotas.keys() {
            if let Some(elem) = key.strip_prefix("elem:") {
                if self.quota_exhausted_for_day(key, today) {
                    out.insert(elem.to_string());
                }
            }
        }
        for facet in self.active_facets() {
            if let Some(elem) = facet.strip_prefix("elem:") {
                if self.list_blocks_facet_for_day(&facet, now_min, true, today) {
                    out.insert(elem.to_string());
                }
            }
        }
        out
    }

    pub fn windowed_app_packages(&self) -> BTreeSet<String> {
        self.state
            .windows
            .keys()
            .filter_map(|k| k.strip_prefix("app:").map(str::to_string))
            .collect()
    }

    /// Domains the firewall closes to every other app so controlled sites are reachable only
    /// through the controlled embedded browser.
    pub fn controlled_domains(&self) -> BTreeSet<String> {
        let mut hosts = BTreeSet::new();
        for p in &self.state.blocked_web {
            let h = url_rules::host(p);
            if !h.is_empty() {
                hosts.insert(h);
            }
        }
        for e in &self.state.enabled_elements {
            let h = e.split('|').next().unwrap_or("");
            if !h.is_empty() {
                hosts.insert(h.to_string());
            }
        }
        for key in self.state.windows.keys().chain(self.state.quotas.keys()) {
            if let Some(pattern) = key.strip_prefix("web:") {
                let h = url_rules::host(pattern);
                if !h.is_empty() {
                    hosts.insert(h);
                }
            } else if let Some(elem) = key.strip_prefix("elem:") {
                let h = elem.split('|').next().unwrap_or("");
                if !h.is_empty() {
                    hosts.insert(h.to_string());
                }
            }
        }
        hosts
    }

    /// Checks whether a browser navigation to `url` is blocked right now.
    pub fn is_url_blocked(&mut self, url: &str, now_min: i32) -> bool {
        let today = time::today_stamp();
        if self.is_url_import_blocked_at(url, now_min, today) {
            return true;
        }
        self.effective_blocked_web_for_day(now_min, today)
            .iter()
            .any(|pattern| url_rules::matches_url(url, pattern))
    }

    /// Checks whether a DNS query for `domain` from a non-browser app must be blocked.
    pub fn is_domain_blocked_for_firewall(&mut self, domain: &str) -> bool {
        let lower = domain.trim().to_ascii_lowercase();
        if self.is_domain_import_blocked(&lower) {
            return true;
        }
        self.controlled_domains()
            .iter()
            .any(|pattern| url_rules::matches_domain(&lower, pattern))
    }

    /// Checks whether a host must be hard-blocked even through the embedded browser's
    /// exempt proxy (imported blocklists + whole-site bare-domain blocks). Feed-only
    /// controlled domains and path-scoped URL rules remain allowed here so the browser
    /// can open the site and enforce path blocks / cosmetic hiding.
    pub fn is_host_hard_blocked_in_browser(&mut self, host: &str, now_min: i32) -> bool {
        let lower = host.trim().to_ascii_lowercase();
        if lower.is_empty() {
            return false;
        }
        if self.is_domain_import_blocked_at(&lower, now_min, time::today_stamp()) {
            return true;
        }
        self.effective_blocked_web(now_min).iter().any(|pattern| {
            let p = url_rules::path(pattern);
            (p.is_empty() || p == "/") && url_rules::matches_domain(&lower, pattern)
        })
    }

    /// App identifiers that carry either a direct per-app quota or belong to a list
    /// with a shared daily quota (used by platform usage meters).
    pub fn metered_apps(&self) -> BTreeSet<String> {
        let mut out = self.quota_list_app_packages();
        for key in self.state.quotas.keys() {
            if let Some(app) = key.strip_prefix("app:") {
                out.insert(app.to_string());
            }
        }
        out
    }

    /// Seeds the bundled Nitter-instances blocklist once on fresh installations.
    /// Returns `true` if the list was created during this call.
    pub fn seed_builtin_blocklists(&mut self) -> bool {
        if self.state.nitter_seeded {
            return false;
        }
        self.state.nitter_seeded = true;
        if self
            .state
            .rule_lists
            .iter()
            .any(|l| l.source_url.as_deref() == Some(NITTER_SOURCE_URL))
        {
            return false;
        }
        let domains = parse_blocklist(BUNDLED_NITTER_LIST);
        if domains.is_empty() {
            return false;
        }
        let id = self.create_list("Nitter instances", Some(NITTER_SOURCE_URL.to_string()));
        self.set_import_domains(&id, domains);
        true
    }

    pub fn next_window_boundary_ms(&self) -> Option<i64> {
        let mut edges = BTreeSet::new();
        for w in self.state.windows.values() {
            edges.insert(w.start_min);
            edges.insert(w.end_min);
        }
        if edges.is_empty() {
            return None;
        }
        let now_min = time::now_minute_of_day();
        let next_edge = edges
            .iter()
            .copied()
            .find(|&e| e > now_min)
            .or_else(|| edges.iter().copied().next())?;
        Some(time::next_minute_occurrence_ms(next_edge))
    }

    // -------------------------------------------------------------------------
    // Services catalog
    // -------------------------------------------------------------------------

    pub fn service_defs(&mut self) -> Vec<ServiceDef> {
        if !self.services_seeded {
            if self.state.services.is_empty() {
                self.state.services = default_services();
            } else {
                for builtin in default_services() {
                    if let Some(existing) =
                        self.state.services.iter_mut().find(|s| s.id == builtin.id)
                    {
                        for pkg in builtin.packages {
                            if !existing.packages.contains(&pkg) {
                                existing.packages.push(pkg);
                            }
                        }
                        for app in builtin.linux_apps {
                            if !existing.linux_apps.contains(&app) {
                                existing.linux_apps.push(app);
                            }
                        }
                    } else {
                        self.state.services.push(builtin);
                    }
                }
            }
            self.services_seeded = true;
        }
        self.state.services.clone()
    }

    pub fn upsert_service(&mut self, def: ServiceDef) {
        let _ = self.service_defs();
        self.state.services.retain(|s| s.id != def.id);
        self.state.services.push(def);
    }

    pub fn remove_service(&mut self, id: &str) {
        let _ = self.service_defs();
        self.state.services.retain(|s| s.id != id);
    }

    // -------------------------------------------------------------------------
    // Maturation & declarative ReconcilePlan
    // -------------------------------------------------------------------------

    /// Applies due pending actions at `now_ms`. Returns the next remaining due instant.
    pub fn mature(&mut self) -> Option<i64> {
        self.mature_at(time::now_ms())
    }

    pub fn mature_at(&mut self, now_ms: i64) -> Option<i64> {
        self.mature_with_events(now_ms).0
    }

    /// Applies due pending actions at `now_ms`, returning both the next remaining due
    /// instant and the exact list of actions that just matured (for telemetry emission).
    pub fn mature_with_events(&mut self, now_ms: i64) -> (Option<i64>, Vec<PendingAction>) {
        let due = self.pending_mut().take_due(now_ms);
        if !due.is_empty() {
            self.apply_due(due.clone());
        }
        (self.pending_mut().next_due(), due)
    }

    fn apply_due(&mut self, due: Vec<PendingAction>) {
        for action in due {
            match action.kind {
                PendingKind::UnblockApp => {
                    self.state.blocked_apps.remove(&action.payload);
                    self.state.install_blocked.remove(&action.payload);
                    let key = ScheduleKeys::app(&action.payload);
                    self.cleanup_inactive_facet_membership(&key);
                }
                PendingKind::RemoveWeb => {
                    self.state.blocked_web.remove(&action.payload);
                    if self.state.user_rules.contains(&action.payload) {
                        self.purge_user_rule_object(&action.payload);
                    } else {
                        let key = ScheduleKeys::web(&action.payload);
                        self.cleanup_inactive_facet_membership(&key);
                    }
                }
                PendingKind::DisableElement => {
                    self.state.enabled_elements.remove(&action.payload);
                    let key = ScheduleKeys::elem(&action.payload);
                    self.cleanup_inactive_facet_membership(&key);
                }
                PendingKind::LowerDelay => {
                    if let Ok(d) = action.payload.parse::<i64>() {
                        self.state.delay_minutes = d.max(0);
                    }
                }
                PendingKind::RemoveImportedList => {
                    self.delete_list_unchecked(&action.payload);
                }
                PendingKind::LowerListDelay => {
                    let list_id = schedule_key_of(&action.payload).to_string();
                    let target = schedule_target_of(&action.payload).parse::<i64>().ok();
                    self.set_list_delay(&list_id, target);
                }
                PendingKind::WidenWindow => {
                    let key = schedule_key_of(&action.payload).to_string();
                    let target = parse_schedule_window(schedule_target_of(&action.payload));
                    self.set_window(&key, target);
                }
                PendingKind::RaiseQuota => {
                    let key = schedule_key_of(&action.payload).to_string();
                    let target = schedule_target_of(&action.payload).parse::<i32>().ok();
                    self.set_quota(&key, target);
                }
                PendingKind::UninstallApp => {
                    self.state.uninstall_authorized = true;
                }
            }
        }
    }

    /// Matures due pending actions and computes the declarative enforcement plan for the OS.
    pub fn reconcile(&mut self) -> ReconcilePlan {
        self.reconcile_at(
            time::now_ms(),
            time::now_minute_of_day(),
            time::today_stamp(),
        )
    }

    pub fn reconcile_at(&mut self, now_ms: i64, now_min: i32, today: i32) -> ReconcilePlan {
        let next_pending = self.mature_at(now_ms);
        let blocked_apps = self.effective_blocked_apps_for_day(now_min, today);
        let mut managed_apps = self.state.known_apps.clone();
        managed_apps.extend(self.windowed_app_packages());
        managed_apps.extend(self.all_app_facets());
        for key in self.state.quotas.keys() {
            if let Some(pkg) = key.strip_prefix("app:") {
                managed_apps.insert(pkg.to_string());
            }
        }

        let blocked_web = self.effective_blocked_web_for_day(now_min, today);
        let enabled_elements = self.effective_enabled_elements_for_day(now_min, today);
        let mut firewall_domains = self.controlled_domains();
        let imported: Vec<String> = self.all_imported_domains().iter().cloned().collect();
        firewall_domains.extend(imported);

        let next_window = self.next_window_boundary_ms();
        let next_quota_wake = self.app_quota_wake_ms(now_ms, today);
        let next_wake_ms = [next_pending, next_window, next_quota_wake]
            .into_iter()
            .flatten()
            .min();

        ReconcilePlan {
            blocked_apps,
            managed_apps,
            blocked_web,
            firewall_domains,
            enabled_elements,
            remote_cosmetics_enabled: self.state.remote_cosmetics_enabled,
            firewall_lockdown: self.state.firewall_lockdown,
            uninstall_authorized: self.state.uninstall_authorized,
            next_wake_ms,
        }
    }

    fn app_quota_wake_ms(&self, now_ms: i64, today: i32) -> Option<i64> {
        self.state
            .quotas
            .iter()
            .filter_map(|(key, &limit_min)| {
                let limit_sec = (limit_min.clamp(0, 1_440) as i64).saturating_mul(60);
                if key.starts_with("app:") {
                    let used = self.used_seconds_for_day(key, today) as i64;
                    if used >= limit_sec {
                        Some(time::next_midnight_ms())
                    } else {
                        Some(now_ms.saturating_add((limit_sec - used).saturating_mul(1_000)))
                    }
                } else if let Some(lid) = key.strip_prefix("list:") {
                    let used = self.list_used_seconds_for_day(lid, today) as i64;
                    if used >= limit_sec {
                        Some(time::next_midnight_ms())
                    } else if self.members_of(lid).iter().any(|m| m.starts_with("app:")) {
                        Some(now_ms.saturating_add((limit_sec - used).saturating_mul(1_000)))
                    } else {
                        None
                    }
                } else {
                    let used = self.used_seconds_for_day(key, today) as i64;
                    if used >= limit_sec {
                        Some(time::next_midnight_ms())
                    } else {
                        None
                    }
                }
            })
            .min()
    }

    /// Builds an immutable UI snapshot after maturing due actions.
    pub fn snapshot(&mut self) -> Snapshot {
        let now_ms = time::now_ms();
        let now_min = time::now_minute_of_day();
        let today = time::today_stamp();
        self.mature_at(now_ms);

        let services = self.service_defs();
        let rule_lists = self.rule_lists();
        let mut list_members = BTreeMap::new();
        let mut list_import_counts = BTreeMap::new();
        for l in &rule_lists {
            list_members.insert(l.id.clone(), self.members_of(&l.id));
            if l.is_imported() {
                list_import_counts.insert(l.id.clone(), self.import_count(&l.id));
            }
        }

        let mut pending_list_delays = BTreeMap::new();
        let mut pending_schedules = BTreeMap::new();
        for a in &self.state.pending {
            match a.kind {
                PendingKind::LowerListDelay => {
                    let lid = schedule_key_of(&a.payload).to_string();
                    let entry = pending_list_delays.entry(lid).or_insert(a.effective_ms);
                    *entry = (*entry).min(a.effective_ms);
                }
                PendingKind::WidenWindow | PendingKind::RaiseQuota => {
                    let key = schedule_key_of(&a.payload).to_string();
                    let entry = pending_schedules.entry(key).or_insert(a.effective_ms);
                    *entry = (*entry).min(a.effective_ms);
                }
                _ => {}
            }
        }

        let usage_seconds = if self.state.usage_day == today {
            self.state.usage_seconds.clone()
        } else {
            BTreeMap::new()
        };

        let history_entries =
            if self.state.history_entries.is_empty() && !self.state.history.is_empty() {
                self.state
                    .history
                    .iter()
                    .map(|u| HistoryEntry {
                        url: u.clone(),
                        title: String::new(),
                        visited_ms: 0,
                    })
                    .collect()
            } else {
                self.state.history_entries.clone()
            };

        Snapshot {
            delay_minutes: self.state.delay_minutes,
            pending_delay: self.pending_delay(),
            blocked_apps: self.state.blocked_apps.clone(),
            effective_blocked_apps: self.effective_blocked_apps_for_day(now_min, today),
            blocked_web: self.state.blocked_web.clone(),
            effective_blocked_web: self.effective_blocked_web_for_day(now_min, today),
            enabled_elements: self.state.enabled_elements.clone(),
            effective_enabled_elements: self.effective_enabled_elements_for_day(now_min, today),
            user_rules: self.state.user_rules.clone(),
            pending_unblocks: self.pending_unblocks(),
            pending_web_removals: self.pending_web_removals(),
            pending_elements: self.pending_elements(),
            pending_list_removals: self.pending_list_removals(),
            pending_list_delays,
            pending_schedules,
            pending_uninstall_at: self.pending_uninstall_at(),
            uninstall_authorized: self.state.uninstall_authorized,
            rule_lists,
            list_members,
            list_delays: self.state.list_delays.clone(),
            list_import_counts,
            windows: self.state.windows.clone(),
            quotas: self.state.quotas.clone(),
            usage_seconds,
            services,
            remote_cosmetics_enabled: self.state.remote_cosmetics_enabled,
            firewall_enabled: self.state.firewall_enabled,
            firewall_lockdown: self.state.firewall_lockdown,
            bookmarks: self.state.bookmarks.clone(),
            history: self.state.history.clone(),
            history_entries,
            downloads: self.state.downloads.clone(),
            saved_tabs: self.state.saved_tabs.clone(),
            saved_tab_index: self.state.saved_tab_index,
        }
    }
}

// -------------------------------------------------------------------------
// Schedule payload helpers
// -------------------------------------------------------------------------

pub fn schedule_key_of(payload: &str) -> &str {
    payload.split(SCHED_SEP).next().unwrap_or(payload)
}

pub fn schedule_target_of(payload: &str) -> &str {
    payload.split_once(SCHED_SEP).map(|(_, t)| t).unwrap_or("")
}

pub fn schedule_payload(key: &str, target: &str) -> String {
    format!("{key}{SCHED_SEP}{target}")
}

fn parse_schedule_window(target: &str) -> Option<Window> {
    if target.is_empty() {
        return None;
    }
    let (s, e) = target.split_once('-')?;
    Some(Window::new(s.parse().ok()?, e.parse().ok()?))
}

fn window_loosens(old: Option<Window>, new: Option<Window>) -> bool {
    match (old, new) {
        (Some(_), None) => true,
        (None, _) => false,
        (Some(o), Some(n)) => (0..1440).any(|m| n.allows(m) && !o.allows(m)),
    }
}

fn quota_loosens(old: Option<i32>, new: Option<i32>) -> bool {
    new.unwrap_or(i32::MAX) > old.unwrap_or(i32::MAX)
}

#[cfg(test)]
mod list_assignment_tests {
    use super::*;

    #[test]
    fn unlocked_app_can_be_assigned_to_custom_list_even_when_default_list_is_stricter() {
        let mut store = Store::new();
        let custom_id = store.create_list("Focus", None);
        // Default list has a 60m override + daily quota, while custom list has 0m wait.
        store.request_list_delay_at(DEFAULT_LIST_ID, Some(60), 1_000);
        store.request_quota_at(&ScheduleKeys::list(DEFAULT_LIST_ID), Some(30), 1_000);
        store.request_list_delay_at(&custom_id, Some(0), 1_000);

        store.assign_to_list("app:com.discord", &custom_id);
        store.block_app_at("com.discord", 1_000);

        assert_eq!(store.list_id_of("app:com.discord"), custom_id);
        assert!(store
            .members_of(&custom_id)
            .contains(&"app:com.discord".to_string()));
        assert!(!store
            .members_of(DEFAULT_LIST_ID)
            .contains(&"app:com.discord".to_string()));

        // Once locked inside a stricter list, reassigning to a looser list stays blocked.
        store.request_list_delay_at(&custom_id, Some(120), 2_000);
        let looser_id = store.create_list("Looser", None);
        store.request_list_delay_at(&looser_id, Some(5), 2_000);
        store.assign_to_list("app:com.discord", &looser_id);
        assert_eq!(store.list_id_of("app:com.discord"), custom_id);
    }
}
