//! Reusable daemon server library (request handler + Unix socket server).

pub mod apps;
pub mod blocklists;
pub mod dns;
pub mod enforcer;
pub mod protocol;
pub mod proxy;
pub mod updater;
pub mod usage;

use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::PermissionsExt;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use tst_core::telemetry::{ActivityPlatform, ActivityTracker, AppSample, TelemetryConfig};
use tst_core::{
    blocklist_presets, element_catalog, time, CoreRpcRequest, CoreRpcResponse, Store,
    DELAY_CHOICES_MINUTES,
};

use crate::apps::{discover_installed_apps, InstalledApp};
use crate::enforcer::PlatformEnforcer;
use crate::protocol::{DaemonControlRequest, DaemonControlResponse, Request, Response};
use crate::updater::{
    check_and_apply_deb_update, check_and_apply_standalone_update, installed_deb_version,
};
use crate::usage::running_process_names;

pub const DEV_MAX_DELAY_SECS: i64 = 30;

pub struct DaemonState {
    pub store: Store,
    pub state_path: PathBuf,
    pub enforcer: Box<dyn PlatformEnforcer>,
    pub proxy_url: Option<String>,
    pub dry_run: bool,
    pub dev_sandbox: bool,
    pub telemetry: ActivityTracker,
    pub telemetry_queue_path: PathBuf,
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
        let mut telemetry = ActivityTracker::new(
            "linux-pending".to_string(),
            ActivityPlatform::Linux,
            TelemetryConfig::default(),
        );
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
            cached_apps: Vec::new(),
            cached_apps_at_ms: 0,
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
                let outcome = self.store.handle_rpc(core_req);
                if outcome.policy_changed {
                    let plan = self.store.reconcile();
                    let _ = self.enforcer.apply(&plan);
                }
                // Pure 1-second quota ticks are persisted by the daemon's 15s background
                // loop unless a quota boundary just tripped (`policy_changed`), avoiding
                // synchronous multi-MB JSON disk writes every second during media playback.
                if outcome.mutated && (!is_tick || outcome.policy_changed) {
                    if let Err(e) = self.store.save_to_file(&self.state_path) {
                        return Response::Core(CoreRpcResponse::Error {
                            message: format!("failed to persist state: {e}"),
                        });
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
                    core_version: tst_core::CORE_VERSION.to_string(),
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
            DaemonControlRequest::SetTelemetryConfig { device_id, config } => {
                let now_ms = time::now_ms();
                if !device_id.trim().is_empty() {
                    let mut next = ActivityTracker::new(
                        device_id.trim().to_string(),
                        ActivityPlatform::Linux,
                        config.clone(),
                    );
                    let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                    let _ = next.load_queue(&self.telemetry_queue_path);
                    self.telemetry = next;
                } else {
                    self.telemetry.set_config(config, now_ms);
                }
                let _ = self.telemetry.save_queue(&self.telemetry_queue_path);
                DaemonControlResponse::TelemetryStatus {
                    queued_count: self.telemetry.queued_count(),
                }
            }
            DaemonControlRequest::RecordTelemetrySample { mut sample } => {
                let now_ms = time::now_ms();
                // Enrich Electron's browser sample with every open desktop app discovered via /proc.
                let open_desktop = self.running_desktop_apps(now_ms);
                sample.open_apps.extend(open_desktop);
                let emitted = self.telemetry.record_sample(now_ms, &sample);
                if emitted > 0 {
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

pub fn handle_connection(stream: UnixStream, state: Arc<Mutex<DaemonState>>) -> io::Result<()> {
    let mut writer = stream.try_clone()?;
    let reader = BufReader::new(stream);
    for line in reader.lines() {
        let line = line?;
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
