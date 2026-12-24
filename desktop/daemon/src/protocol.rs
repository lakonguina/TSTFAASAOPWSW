//! JSON-line IPC protocol between desktop clients (Electron UI / CLI) and `dorabora_daemon`.
//!
//! Delegates all 30+ domain commands directly to [`dorabora_core::CoreRpcRequest`] so
//! `dorabora_daemon` and `dorabora_core_ffi` share one canonical implementation without
//! variant duplication.

use dorabora_core::telemetry::{ActivityEvent, ActivitySample, InstantEventInput, TelemetryConfig};
use dorabora_core::{BlocklistPreset, CoreRpcRequest, CoreRpcResponse, ElementRule, ReconcilePlan};
use serde::{Deserialize, Serialize};

use crate::apps::InstalledApp;
use crate::updater::UpdateOutcome;

/// Daemon-specific management commands layered on top of [`CoreRpcRequest`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum DaemonControlRequest {
    Ping,
    GetProxyInfo,
    GetDesktopMeta,
    CheckUpdate,
    CheckStandaloneUpdate,
    Reconcile,
    DevFastForwardPending,
    DevResetState,
    SetTelemetryConfig {
        device_id: String,
        config: TelemetryConfig,
        #[serde(default)]
        focus_file_path: Option<String>,
        #[serde(default)]
        timezone: Option<String>,
    },
    RecordTelemetrySample {
        sample: ActivitySample,
    },
    RecordInstantEvent {
        event: InstantEventInput,
    },
    PeekTelemetryBatch {
        max: usize,
    },
    AckTelemetryEvents {
        event_ids: Vec<String>,
    },
    FlushTelemetry,
}

/// Wire request accepted on `/run/dorabora/daemon.sock`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Request {
    Daemon(DaemonControlRequest),
    Core(CoreRpcRequest),
}

/// Daemon-specific responses layered on top of [`CoreRpcResponse`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum DaemonControlResponse {
    Pong,
    ProxyInfo {
        proxy_url: Option<String>,
    },
    DesktopMeta {
        core_version: String,
        element_catalog: Vec<ElementRule>,
        delay_choices: Vec<i64>,
        blocklist_presets: Vec<BlocklistPreset>,
        installed_apps: Vec<InstalledApp>,
    },
    UpdateStatus {
        outcome: UpdateOutcome,
    },
    Plan {
        plan: ReconcilePlan,
    },
    TelemetryStatus {
        queued_count: usize,
    },
    TelemetryBatch {
        events: Vec<ActivityEvent>,
        queued_count: usize,
    },
}

/// Wire response emitted by `dorabora_daemon`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Response {
    Daemon(DaemonControlResponse),
    Core(CoreRpcResponse),
}
