//! Platform-agnostic JSON RPC dispatcher for `Store`.
//!
//! Provides a single canonical JSON wire format shared by Android (`dorabora_core_ffi::CoreStore`)
//! and Desktop (`dorabora_daemon`), guaranteeing byte-identical `Snapshot` and command semantics
//! across every host platform.

use serde::{Deserialize, Serialize};

use crate::catalog::{blocklist_presets, element_catalog, ServiceDef, DELAY_CHOICES_MINUTES};
use crate::imported::parse_blocklist;
use crate::model::{Bookmark, PendingAction, Snapshot, Window};
use crate::store::Store;
use crate::time;
use crate::{BlocklistPreset, ElementRule, CORE_VERSION};

/// Domain RPC request dispatched against a [`Store`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum CoreRpcRequest {
    GetMeta,
    GetSnapshot,
    GetCosmeticScript,
    CheckUrl {
        url: String,
    },
    TickUsage {
        url: String,
        seconds: i32,
    },
    RequestDelay {
        minutes: i64,
    },
    BlockApp {
        app_id: String,
    },
    UnblockApp {
        app_id: String,
    },
    BlockWeb {
        pattern: String,
    },
    UnblockWeb {
        pattern: String,
    },
    AddUserRule {
        pattern: String,
    },
    DeleteUserRule {
        pattern: String,
    },
    RenameUserRule {
        old_pattern: String,
        new_pattern: String,
    },
    EnableElement {
        id: String,
    },
    DisableElement {
        id: String,
    },
    SetRemoteCosmetics {
        enabled: bool,
    },
    SetFirewallLockdown {
        enabled: bool,
    },
    CreateList {
        name: String,
        source_url: Option<String>,
    },
    RenameList {
        list_id: String,
        name: String,
    },
    DeleteList {
        list_id: String,
    },
    AssignToList {
        facet: String,
        list_id: String,
    },
    Unassign {
        facet: String,
    },
    RequestListDelay {
        list_id: String,
        minutes: Option<i64>,
    },
    RequestWindow {
        key: String,
        window: Option<Window>,
    },
    RequestQuota {
        key: String,
        minutes: Option<i32>,
    },
    ImportBlocklistText {
        name: String,
        source_url: String,
        raw_text: String,
        #[serde(default)]
        target_list_id: Option<String>,
    },
    RemoveImportedList {
        list_id: String,
    },
    CancelImportedListRemoval {
        list_id: String,
    },
    UpsertService {
        service: ServiceDef,
    },
    RemoveService {
        id: String,
    },
    AddHistory {
        url: String,
        #[serde(default)]
        title: String,
    },
    RemoveHistoryEntry {
        url: String,
        #[serde(default)]
        visited_ms: Option<i64>,
    },
    ClearHistory,
    AddBookmark {
        url: String,
        title: String,
        #[serde(default)]
        folder: String,
    },
    ImportBookmarks {
        bookmarks: Vec<Bookmark>,
    },
    RemoveBookmark {
        url: String,
    },
    AddDownload {
        url: String,
        name: String,
    },
    ClearDownloads,
    SaveTabs {
        urls: Vec<String>,
        current: usize,
    },
    RequestUninstall,
    CancelUninstall,
}

/// Domain RPC response returned by [`Store::handle_rpc`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum CoreRpcResponse {
    Meta {
        core_version: String,
        element_catalog: Vec<ElementRule>,
        delay_choices: Vec<i64>,
        blocklist_presets: Vec<BlocklistPreset>,
    },
    CosmeticScript {
        script: String,
    },
    Snapshot {
        snapshot: Box<Snapshot>,
    },
    CreatedList {
        list_id: String,
        snapshot: Box<Snapshot>,
    },
    UrlCheck {
        blocked: bool,
    },
    TickResult {
        newly_hidden_elements: Vec<String>,
        url_now_blocked: bool,
    },
    Error {
        message: String,
    },
}

/// Outcome of executing a [`CoreRpcRequest`] on a [`Store`].
#[derive(Debug, Clone)]
pub struct RpcOutcome {
    pub response: CoreRpcResponse,
    /// True when persisted state changed and should be saved to disk.
    pub mutated: bool,
    /// True when OS enforcement (app blocking, firewall/DNS, or cosmetics) changed.
    pub policy_changed: bool,
    /// Pending actions that matured right before handling this RPC.
    pub matured_actions: Vec<PendingAction>,
}

impl Store {
    /// Executes a domain RPC request, maturing any due pending actions first.
    pub fn handle_rpc(&mut self, req: CoreRpcRequest) -> RpcOutcome {
        let (_, matured_actions) = self.mature_with_events(time::now_ms());
        let matured_any = !matured_actions.is_empty();
        let mut mutated = matured_any;
        let mut policy_changed = matured_any;
        let response = match req {
            CoreRpcRequest::GetMeta => CoreRpcResponse::Meta {
                core_version: CORE_VERSION.to_string(),
                element_catalog: element_catalog(),
                delay_choices: DELAY_CHOICES_MINUTES.to_vec(),
                blocklist_presets: blocklist_presets(),
            },
            CoreRpcRequest::GetSnapshot => CoreRpcResponse::Snapshot {
                snapshot: Box::new(self.snapshot()),
            },
            CoreRpcRequest::GetCosmeticScript => CoreRpcResponse::CosmeticScript {
                script: self.cosmetic_script(),
            },
            CoreRpcRequest::CheckUrl { url } => {
                let blocked = self.is_url_blocked(&url, time::now_minute_of_day());
                CoreRpcResponse::UrlCheck { blocked }
            }
            CoreRpcRequest::TickUsage { url, seconds } => {
                let (newly_hidden_elements, changed) =
                    self.tick_usage_detailed(&url, seconds.max(1));
                let url_now_blocked =
                    changed && self.is_url_blocked(&url, time::now_minute_of_day());
                if changed {
                    mutated = true;
                }
                if url_now_blocked || !newly_hidden_elements.is_empty() {
                    policy_changed = true;
                }
                CoreRpcResponse::TickResult {
                    newly_hidden_elements,
                    url_now_blocked,
                }
            }
            CoreRpcRequest::RequestDelay { minutes } => {
                self.request_delay(minutes);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::BlockApp { app_id } => {
                self.block_app(&app_id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::UnblockApp { app_id } => {
                self.unblock_app(&app_id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::BlockWeb { pattern } => {
                self.block_web(&pattern);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::UnblockWeb { pattern } => {
                self.unblock_web(&pattern);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::AddUserRule { pattern } => {
                self.add_user_rule(&pattern);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::DeleteUserRule { pattern } => {
                self.delete_user_rule(&pattern);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RenameUserRule {
                old_pattern,
                new_pattern,
            } => {
                self.rename_user_rule(&old_pattern, &new_pattern);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::EnableElement { id } => {
                self.enable_element(&id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::DisableElement { id } => {
                self.disable_element(&id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::SetRemoteCosmetics { enabled } => {
                self.set_remote_cosmetics_enabled(enabled);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::SetFirewallLockdown { enabled } => {
                self.set_firewall_lockdown(enabled);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::CreateList { name, source_url } => {
                let list_id = self.create_list(&name, source_url);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::CreatedList {
                    list_id,
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RenameList { list_id, name } => {
                self.rename_list(&list_id, &name);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::DeleteList { list_id } => {
                self.delete_list(&list_id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::AssignToList { facet, list_id } => {
                self.assign_to_list(&facet, &list_id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::Unassign { facet } => {
                self.unassign(&facet);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RequestListDelay { list_id, minutes } => {
                self.request_list_delay(&list_id, minutes);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RequestWindow { key, window } => {
                self.request_window(&key, window);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RequestQuota { key, minutes } => {
                self.request_quota(&key, minutes);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::ImportBlocklistText {
                name,
                source_url,
                raw_text,
                target_list_id,
            } => {
                let domains = parse_blocklist(&raw_text);
                let list_id = self.create_list(&name, Some(source_url));
                self.set_import_domains(&list_id, domains);
                if let Some(parent_id) = target_list_id {
                    let trimmed = parent_id.trim();
                    if !trimmed.is_empty() && trimmed != "default" {
                        // Assign the newly created import directly to its requested parent list
                        // even if the Default list has a stricter delay/window/quota.
                        self.assign_new_import_to_list(&list_id, trimmed);
                    }
                }
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::CreatedList {
                    list_id,
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RemoveImportedList { list_id } => {
                self.remove_imported_list(&list_id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::CancelImportedListRemoval { list_id } => {
                self.cancel_imported_list_removal(&list_id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::UpsertService { service } => {
                self.upsert_service(service);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RemoveService { id } => {
                self.remove_service(&id);
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::AddHistory { url, title } => {
                self.add_history_entry(url, title, time::now_ms());
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RemoveHistoryEntry { url, visited_ms } => {
                self.remove_history_entry(&url, visited_ms);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::ClearHistory => {
                self.clear_history();
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::AddBookmark { url, title, folder } => {
                self.add_bookmark_in_folder(url, title, folder);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::ImportBookmarks { bookmarks } => {
                self.import_bookmarks(bookmarks);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RemoveBookmark { url } => {
                self.remove_bookmark(&url);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::AddDownload { url, name } => {
                self.add_download(url, name);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::ClearDownloads => {
                self.clear_downloads();
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::SaveTabs { urls, current } => {
                self.save_tabs(urls, current);
                mutated = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::RequestUninstall => {
                self.request_uninstall();
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
            CoreRpcRequest::CancelUninstall => {
                self.cancel_uninstall();
                mutated = true;
                policy_changed = true;
                CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.snapshot()),
                }
            }
        };
        RpcOutcome {
            response,
            mutated,
            policy_changed,
            matured_actions,
        }
    }

    /// Parses and executes a JSON-encoded [`CoreRpcRequest`], returning `(response_json, mutated)`.
    pub fn handle_rpc_json(&mut self, raw_json: &str) -> (String, bool) {
        let (json, mutated, _) = self.handle_rpc_json_detailed(raw_json);
        (json, mutated)
    }

    /// Parses and executes a JSON-encoded [`CoreRpcRequest`], returning
    /// `(response_json, state_mutated, policy_changed)`.
    pub fn handle_rpc_json_detailed(&mut self, raw_json: &str) -> (String, bool, bool) {
        match serde_json::from_str::<CoreRpcRequest>(raw_json) {
            Ok(req) => {
                let outcome = self.handle_rpc(req);
                let json = serde_json::to_string(&outcome.response).unwrap_or_else(|e| {
                    format!(
                        "{{\"status\":\"error\",\"message\":\"serialization failure: {}\"}}",
                        e
                    )
                });
                (json, outcome.mutated, outcome.policy_changed)
            }
            Err(e) => {
                let err = CoreRpcResponse::Error {
                    message: format!("invalid RPC request JSON: {e}"),
                };
                let json = serde_json::to_string(&err).unwrap_or_else(|_| {
                    "{\"status\":\"error\",\"message\":\"invalid RPC request\"}".into()
                });
                (json, false, false)
            }
        }
    }
}
