//! JSON-line IPC protocol between desktop clients (Tauri UI / CLI) and the privileged daemon.

use serde::{Deserialize, Serialize};
use tst_core::{ReconcilePlan, Snapshot, Window};

use crate::updater::UpdateOutcome;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Ping,
    GetProxyInfo,
    CheckUpdate,
    GetSnapshot,
    Reconcile,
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
    },
    RemoveImportedList {
        list_id: String,
    },
    AddHistory {
        url: String,
    },
    ClearHistory,
    AddBookmark {
        url: String,
        title: String,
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
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Response {
    Pong,
    ProxyInfo {
        proxy_url: Option<String>,
    },
    UpdateStatus {
        outcome: UpdateOutcome,
    },
    Snapshot {
        snapshot: Snapshot,
    },
    Plan {
        plan: ReconcilePlan,
    },
    UrlCheck {
        blocked: bool,
    },
    TickResult {
        newly_hidden_elements: Vec<String>,
        url_now_blocked: bool,
    },
    CreatedList {
        list_id: String,
        snapshot: Snapshot,
    },
    Error {
        message: String,
    },
}
