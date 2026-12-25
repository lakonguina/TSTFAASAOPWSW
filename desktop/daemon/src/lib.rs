//! Reusable daemon server library (request handler + Unix socket server).

pub mod apps;
pub mod blocklists;
pub mod context;
pub mod dns;
pub mod enforcer;
pub mod protocol;
pub mod proxy;
pub mod updater;
pub mod usage;

use serde::{Deserialize, Serialize};
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, UNIX_EPOCH};

use dorabora_core::telemetry::{
    block_hit_event, rule_change_from_matured, rule_change_from_rpc, ActivityKind,
    ActivityPlatform, ActivitySample, ActivityTracker, AppSample, InstantEventInput,
    TelemetryConfig,
};
use dorabora_core::{
    blocklist_presets, element_catalog, time, CoreRpcRequest, CoreRpcResponse, PendingAction,
    Store, DELAY_CHOICES_MINUTES,
};

use crate::apps::{discover_installed_apps, InstalledApp};
use crate::context::{read_focus_bridge_file, LinuxContextCollector};
use crate::enforcer::PlatformEnforcer;
use crate::protocol::{DaemonControlRequest, DaemonControlResponse, Request, Response};
use crate::updater::{
    check_and_apply_deb_update, check_and_apply_standalone_update, installed_deb_version,
};
use crate::usage::running_process_names;

pub const DEV_MAX_DELAY_SECS: i64 = 30;
const BG_TELEMETRY_CLIENT_STALE_MS: i64 = 18_000;
const BG_TELEMETRY_STEADY_INTERVAL_MS: i64 = 15_000;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct PersistedTelemetryMeta {
    device_id: String,
    config: TelemetryConfig,
    #[serde(default)]
    focus_file_path: Option<String>,
    #[serde(default)]
    timezone: String,
}

pub struct DaemonState {
    pub store: Store,
    pub state_path: PathBuf,
    pub enforcer: Box<dyn PlatformEnforcer>,
    pub proxy_url: Option<String>,
    pub dry_run: bool,
    pub dev_sandbox: bool,
    pub telemetry: ActivityTracker,
    pub telemetry_queue_path: PathBuf,
    pub telemetry_meta_path: PathBuf,
    pub telemetry_focus_path: Option<PathBuf>,
    pub telemetry_timezone: String,
    pub context_collector: LinuxContextCollector,
    pub usage_dirty: bool,
    last_client_sample_ms: i64,
    last_bg_sample_ms: i64,
    last_focus_mtime_ms: u128,
    was_session_locked: bool,
    cached_apps: Vec<InstalledApp>,
    cached_apps_at_ms: i64,
}

impl DaemonState {
    pub fn new(store: Store, state_path: PathBuf, enforcer: Box<dyn PlatformEnforcer>) -> Self {
        let base_dir = state_path
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/tmp"));
        let telemetry_queue_path = base_dir.join("telemetry-queue.json");
        let telemetry_meta_path = base_dir.join("telemetry-meta.json");

        let meta: Option<PersistedTelemetryMeta> = fs::read_to_string(&telemetry_meta_path)
            .ok()
            .and_then(|raw| serde_json::from_str(&raw).ok());
        let (device_id, config, focus_path, timezone) = match meta {
            Some(m) if !m.device_id.trim().is_empty() => (
                m.device_id,
                m.config,
                m.focus_file_path
                    .filter(|s| !s.trim().is_empty())
                    .map(PathBuf::from),
                if m.timezone.trim().is_empty() {
                    "UTC".to_string()
                } else {
                    m.timezone
                },
            ),
            _ => (
                "linux-pending".to_string(),
                TelemetryConfig::default(),
                None,
                "UTC".to_string(),
            ),
        };

        let mut telemetry = ActivityTracker::new(device_id, ActivityPlatform::Linux, config);
        let _ = telemetry.load_queue(&telemetry_queue_path);
        Self {
            store,
            state_path,
            enforcer,
            proxy_url: None,
            dry_run: true,
            dev_sandbox: false,
            telemetry,
            telemetry_queue_path,
            telemetry_meta_path,
            telemetry_focus_path: focus_path,
            telemetry_timezone: timezone,
            context_collector: LinuxContextCollector::new(),
            usage_dirty: false,
            last_client_sample_ms: 0,
            last_bg_sample_ms: 0,
            last_focus_mtime_ms: 0,
            was_session_locked: false,
            cached_apps: Vec::new(),
            cached_apps_at_ms: 0,
        }
    }

    fn save_telemetry_meta(&self) {
        let meta = PersistedTelemetryMeta {
            device_id: self.telemetry.device_id().to_string(),
            config: self.telemetry.config().clone(),
            focus_file_path: self
                .telemetry_focus_path
                .as_ref()
                .map(|p| p.to_string_lossy().into_owned()),
            timezone: self.telemetry_timezone.clone(),
        };
        if let Ok(bytes) = serde_json::to_vec(&meta) {
            let tmp = self.telemetry_meta_path.with_extension("json.tmp");
            if fs::write(&tmp, bytes).is_ok() {
                let _ = fs::rename(&tmp, &self.telemetry_meta_path);
            }
        }
    }

    pub fn record_matured_rule_changes(&mut self, actions: &[PendingAction]) {
        if actions.is_empty() || !self.telemetry.config().enabled {
            return;
        }
        let now_ms = time::now_ms();
        let tz = self.telemetry_timezone.clone();
        let mut any = false;
        for action in actions {
            let ev = rule_change_from_matured(action, &tz);
            if self.telemetry.record_instant_event(now_ms, &ev) {
                any = true;
            }
        }
        if any {
            let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
        }
    }

    pub fn record_block_hit(&mut self, source: &str, host: Option<&str>, app_id: Option<&str>) {
        if !self.telemetry.config().enabled {
            return;
        }
        let now_ms = time::now_ms();
        let tz = self.telemetry_timezone.clone();
        let ctx = self
            .context_collector
            .snapshot(self.cached_apps.len(), 0, 0);
        let ev = block_hit_event(source, host, app_id, &tz, Some(ctx));
        if self.telemetry.record_instant_event(now_ms, &ev) {
            let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
        }
    }

    /// Updates cached subprocess probe results (computed outside the mutex) and runs the
    /// continuous background telemetry sampler when Electron is closed (>18s since last sample).
    pub fn poll_background_telemetry(
        &mut self,
        cached_locked: Option<bool>,
        cached_bt: Option<Vec<String>>,
    ) {
        if let Some(bt) = cached_bt {
            self.context_collector.set_cached_bluetooth(bt);
        }
        if let Some(locked) = cached_locked {
            self.context_collector.set_cached_locked(locked);
        }
        if !self.telemetry.config().enabled {
            return;
        }
        let now_ms = time::now_ms();
        if now_ms - self.last_client_sample_ms < BG_TELEMETRY_CLIENT_STALE_MS {
            self.was_session_locked = self.context_collector.is_session_locked();
            return;
        }

        let is_locked = self.context_collector.is_session_locked();
        let lock_changed = is_locked != self.was_session_locked;
        if self.was_session_locked && !is_locked {
            // Laptop unlocked while Electron browser is closed -> emit `unlock` event.
            let unlock_ev = InstantEventInput {
                kind: ActivityKind::Unlock,
                timezone: self.telemetry_timezone.clone(),
                app_id: None,
                app_label: None,
                host: None,
                path: None,
                extra: serde_json::json!({ "unlock": { "source": "loginctl" } }),
                dedup_key: Some("unlock:linux".to_string()),
                dedup_window_ms: Some(5_000),
            };
            if self.telemetry.record_instant_event(now_ms, &unlock_ev) {
                let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
            }
        }
        self.was_session_locked = is_locked;

        let focus_mtime_ms = self
            .telemetry_focus_path
            .as_ref()
            .and_then(|p| fs::metadata(p).ok())
            .and_then(|m| m.modified().ok())
            .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_millis())
            .unwrap_or(0);

        let focus_changed = focus_mtime_ms > 0 && focus_mtime_ms != self.last_focus_mtime_ms;
        let steady_due = now_ms - self.last_bg_sample_ms >= BG_TELEMETRY_STEADY_INTERVAL_MS;
        if !lock_changed && !focus_changed && !steady_due {
            return;
        }
        self.last_focus_mtime_ms = focus_mtime_ms;
        self.last_bg_sample_ms = now_ms;

        let active_app = if is_locked {
            None
        } else {
            self.telemetry_focus_path
                .as_deref()
                .and_then(read_focus_bridge_file)
        };
        let open_apps = self.running_desktop_apps(now_ms);
        let ctx = self.context_collector.snapshot(open_apps.len(), 0, 0);
        let sample = ActivitySample {
            is_user_idle: is_locked,
            timezone: self.telemetry_timezone.clone(),
            active_app,
            open_apps,
            active_tab: None,
            open_tabs: Vec::new(),
            context: Some(ctx),
        };
        if self.telemetry.record_sample(now_ms, &sample) > 0 {
            let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
        }
    }

    fn running_desktop_apps(&mut self, now_ms: i64) -> Vec<AppSample> {
        if self.cached_apps.is_empty() || now_ms - self.cached_apps_at_ms > 300_000 {
            self.cached_apps = discover_installed_apps();
            self.cached_apps_at_ms = now_ms;
        }
        let procs = running_process_names();
        self.cached_apps
            .iter()
            .filter(|app| procs.contains(&app.app_id))
            .map(|app| AppSample {
                app_id: app.app_id.clone(),
                app_label: Some(app.label.clone()),
            })
            .collect()
    }

    pub fn with_dry_run(mut self, dry_run: bool) -> Self {
        self.dry_run = dry_run;
        self
    }

    pub fn with_dev_sandbox(mut self, dev_sandbox: bool) -> Self {
        self.dev_sandbox = dev_sandbox;
        self
    }

    pub fn set_proxy_url(&mut self, url: Option<String>) {
        self.proxy_url = url;
    }

    pub fn handle(&mut self, req: Request) -> Response {
        match req {
            Request::Daemon(ctrl) => self.handle_daemon_control(ctrl),
            Request::Core(core_req) => {
                let is_tick = matches!(core_req, CoreRpcRequest::TickUsage { .. });
                let rule_event = rule_change_from_rpc(&core_req, &self.telemetry_timezone);
                let outcome = self.store.handle_rpc(core_req);
                if !outcome.matured_actions.is_empty() {
                    self.record_matured_rule_changes(&outcome.matured_actions);
                }
                if let Some(ev) = rule_event {
                    if self.telemetry.record_instant_event(time::now_ms(), &ev) {
                        let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                    }
                }
                if outcome.policy_changed {
                    let plan = self.store.reconcile();
                    if let Ok(report) = self.enforcer.apply(&plan) {
                        for killed_app in &report.killed_apps {
                            self.record_block_hit("daemon_enforcer", None, Some(killed_app));
                        }
                    }
                }
                // Pure 1-second quota ticks are persisted by the daemon's 15s background
                // loop unless a quota boundary just tripped (`policy_changed`), avoiding
                // synchronous multi-MB JSON disk writes every second during media playback.
                if outcome.mutated {
                    if !is_tick || outcome.policy_changed {
                        self.usage_dirty = false;
                        if let Err(e) = self.store.save_to_file(&self.state_path) {
                            return Response::Core(CoreRpcResponse::Error {
                                message: format!("failed to persist state: {e}"),
                            });
                        }
                    } else {
                        self.usage_dirty = true;
                    }
                }
                Response::Core(outcome.response)
            }
        }
    }

    fn handle_daemon_control(&mut self, req: DaemonControlRequest) -> Response {
        let resp = match req {
            DaemonControlRequest::Ping => DaemonControlResponse::Pong,
            DaemonControlRequest::GetProxyInfo => DaemonControlResponse::ProxyInfo {
                proxy_url: self.proxy_url.clone(),
            },
            DaemonControlRequest::GetDesktopMeta => {
                let delay_choices = if self.dev_sandbox {
                    vec![0, 5, 10, 15, 20, 30]
                } else {
                    DELAY_CHOICES_MINUTES.to_vec()
                };
                DaemonControlResponse::DesktopMeta {
                    core_version: dorabora_core::CORE_VERSION.to_string(),
                    element_catalog: element_catalog(),
                    delay_choices,
                    blocklist_presets: blocklist_presets(),
                    installed_apps: discover_installed_apps(),
                }
            }
            DaemonControlRequest::CheckUpdate => {
                let work_dir = self
                    .state_path
                    .parent()
                    .unwrap_or_else(|| Path::new("/tmp"));
                let cur = installed_deb_version(env!("CARGO_PKG_VERSION"));
                let outcome = check_and_apply_deb_update(&cur, work_dir, self.dry_run);
                DaemonControlResponse::UpdateStatus { outcome }
            }
            DaemonControlRequest::CheckStandaloneUpdate => DaemonControlResponse::UpdateStatus {
                outcome: check_and_apply_standalone_update(env!("CARGO_PKG_VERSION")),
            },
            DaemonControlRequest::Reconcile => {
                let plan = self.store.reconcile();
                let _ = self.enforcer.apply(&plan);
                let _ = self.store.save_to_file(&self.state_path);
                DaemonControlResponse::Plan { plan }
            }
            DaemonControlRequest::DevFastForwardPending => {
                if !self.dev_sandbox {
                    return Response::Core(CoreRpcResponse::Error {
                        message: "dev_fast_forward_pending is only allowed in local DEV sandbox"
                            .into(),
                    });
                }
                self.store.fast_forward_all_pending();
                let plan = self.store.reconcile();
                let _ = self.enforcer.apply(&plan);
                let _ = self.store.save_to_file(&self.state_path);
                return Response::Core(CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.store.snapshot()),
                });
            }
            DaemonControlRequest::DevResetState => {
                if !self.dev_sandbox {
                    return Response::Core(CoreRpcResponse::Error {
                        message: "dev_reset_state is only allowed in local DEV sandbox".into(),
                    });
                }
                let mut fresh = Store::new().with_dev_delay_seconds_cap(Some(DEV_MAX_DELAY_SECS));
                let _ = fresh.seed_builtin_blocklists();
                self.store = fresh;
                let plan = self.store.reconcile();
                let _ = self.enforcer.apply(&plan);
                let _ = self.store.save_to_file(&self.state_path);
                return Response::Core(CoreRpcResponse::Snapshot {
                    snapshot: Box::new(self.store.snapshot()),
                });
            }
            DaemonControlRequest::SetTelemetryConfig {
                device_id,
                config,
                focus_file_path,
                timezone,
            } => {
                let now_ms = time::now_ms();
                if let Some(fp) = focus_file_path.filter(|s| !s.trim().is_empty()) {
                    let candidate = PathBuf::from(fp.trim());
                    if context::is_safe_focus_bridge_path(&candidate) {
                        self.telemetry_focus_path = Some(candidate);
                    }
                }
                if let Some(tz) = timezone.filter(|s| !s.trim().is_empty()) {
                    self.telemetry_timezone = tz.trim().to_string();
                }
                if !device_id.trim().is_empty() && device_id.trim() != self.telemetry.device_id() {
                    self.telemetry.flush_all(now_ms);
                    self.telemetry.set_device_id(device_id.trim().to_string());
                }
                self.telemetry.set_config(config, now_ms);
                self.save_telemetry_meta();
                let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                DaemonControlResponse::TelemetryStatus {
                    queued_count: self.telemetry.queued_count(),
                }
            }
            DaemonControlRequest::RecordTelemetrySample { mut sample } => {
                let now_ms = time::now_ms();
                self.last_client_sample_ms = now_ms;
                if !sample.timezone.trim().is_empty() {
                    self.telemetry_timezone = sample.timezone.trim().to_string();
                }
                // Enrich Electron's browser sample with every open desktop app discovered via /proc
                // and the canonical Linux device context (`network`, `power`, `audio`, `workspace`).
                let open_desktop = self.running_desktop_apps(now_ms);
                sample.open_apps.extend(open_desktop);
                if sample.context.is_none() {
                    let audible_tabs = sample.open_tabs.iter().filter(|t| t.audible).count();
                    sample.context = Some(self.context_collector.snapshot(
                        sample.open_apps.len(),
                        sample.open_tabs.len(),
                        audible_tabs,
                    ));
                }
                let emitted = self.telemetry.record_sample(now_ms, &sample);
                if emitted > 0 {
                    let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                }
                DaemonControlResponse::TelemetryStatus {
                    queued_count: self.telemetry.queued_count(),
                }
            }
            DaemonControlRequest::RecordInstantEvent { mut event } => {
                let now_ms = time::now_ms();
                if event.timezone.trim().is_empty() {
                    event.timezone = self.telemetry_timezone.clone();
                }
                if self.telemetry.record_instant_event(now_ms, &event) {
                    let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                }
                DaemonControlResponse::TelemetryStatus {
                    queued_count: self.telemetry.queued_count(),
                }
            }
            DaemonControlRequest::PeekTelemetryBatch { max } => {
                let events = self.telemetry.peek_batch(max.clamp(1, 500));
                DaemonControlResponse::TelemetryBatch {
                    events,
                    queued_count: self.telemetry.queued_count(),
                }
            }
            DaemonControlRequest::AckTelemetryEvents { event_ids } => {
                if self.telemetry.ack_events(&event_ids) > 0 {
                    let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                }
                DaemonControlResponse::TelemetryStatus {
                    queued_count: self.telemetry.queued_count(),
                }
            }
            DaemonControlRequest::FlushTelemetry => {
                self.telemetry.flush_all(time::now_ms());
                let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                DaemonControlResponse::TelemetryStatus {
                    queued_count: self.telemetry.queued_count(),
                }
            }
        };
        Response::Daemon(resp)
    }
}

const MAX_IPC_LINE_BYTES: u64 = 1_048_576;

pub fn handle_connection(stream: UnixStream, state: Arc<Mutex<DaemonState>>) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(60)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(15)));
    let mut writer = stream.try_clone()?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    loop {
        line.clear();
        let n = (&mut reader)
            .take(MAX_IPC_LINE_BYTES)
            .read_line(&mut line)?;
        if n == 0 {
            break;
        }
        if line.trim().is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<Request>(&line) {
            // Run network update checks WITHOUT holding `state.lock()` so proxy/ping/UI RPCs never stall.
            Ok(Request::Daemon(DaemonControlRequest::CheckUpdate)) => {
                let meta = state.lock().ok().map(|g| {
                    let dir = g
                        .state_path
                        .parent()
                        .unwrap_or_else(|| Path::new("/tmp"))
                        .to_path_buf();
                    (dir, g.dry_run)
                });
                match meta {
                    Some((work_dir, dry_run)) => {
                        let cur = installed_deb_version(env!("CARGO_PKG_VERSION"));
                        let outcome = check_and_apply_deb_update(&cur, &work_dir, dry_run);
                        Response::Daemon(DaemonControlResponse::UpdateStatus { outcome })
                    }
                    None => Response::Core(CoreRpcResponse::Error {
                        message: "daemon state lock poisoned".into(),
                    }),
                }
            }
            Ok(Request::Daemon(DaemonControlRequest::CheckStandaloneUpdate)) => {
                let outcome = check_and_apply_standalone_update(env!("CARGO_PKG_VERSION"));
                Response::Daemon(DaemonControlResponse::UpdateStatus { outcome })
            }
            Ok(req) => match state.lock() {
                Ok(mut guard) => guard.handle(req),
                Err(_) => Response::Core(CoreRpcResponse::Error {
                    message: "daemon state lock poisoned".into(),
                }),
            },
            Err(e) => Response::Core(CoreRpcResponse::Error {
                message: format!("invalid request JSON: {e}"),
            }),
        };
        let encoded = serde_json::to_string(&resp).map_err(io::Error::other)?;
        writer.write_all(encoded.as_bytes())?;
        writer.write_all(b"\n")?;
        writer.flush()?;
    }
    Ok(())
}

pub fn bind_socket(socket_path: &Path) -> io::Result<UnixListener> {
    if let Some(parent) = socket_path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    if socket_path.exists() {
        let _ = fs::remove_file(socket_path);
    }
    let listener = UnixListener::bind(socket_path)?;
    let _ = fs::set_permissions(socket_path, fs::Permissions::from_mode(0o666));
    Ok(listener)
}
