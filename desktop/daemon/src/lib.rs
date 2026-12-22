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

use tst_core::{
    blocklist_presets, element_catalog, CoreRpcRequest, CoreRpcResponse, Store,
    DELAY_CHOICES_MINUTES,
};

use crate::apps::discover_installed_apps;
use crate::enforcer::PlatformEnforcer;
use crate::protocol::{DaemonControlRequest, DaemonControlResponse, Request, Response};
use crate::updater::{check_and_apply_deb_update, check_and_apply_standalone_update};

pub const DEV_MAX_DELAY_SECS: i64 = 30;

pub struct DaemonState {
    pub store: Store,
    pub state_path: PathBuf,
    pub enforcer: Box<dyn PlatformEnforcer>,
    pub proxy_url: Option<String>,
    pub dry_run: bool,
    pub dev_sandbox: bool,
}

impl DaemonState {
    pub fn new(store: Store, state_path: PathBuf, enforcer: Box<dyn PlatformEnforcer>) -> Self {
        Self {
            store,
            state_path,
            enforcer,
            proxy_url: None,
            dry_run: true,
            dev_sandbox: false,
        }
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
                let outcome =
                    check_and_apply_deb_update(env!("CARGO_PKG_VERSION"), work_dir, self.dry_run);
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
