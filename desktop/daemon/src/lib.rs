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
    blocklist_presets, element_catalog, parse_blocklist, time, Store, DELAY_CHOICES_MINUTES,
};

use crate::apps::discover_installed_apps;
use crate::enforcer::PlatformEnforcer;
use crate::protocol::{Request, Response};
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
        let mut mutated = false;
        let response = match req {
            Request::Ping => Response::Pong,
            Request::GetProxyInfo => Response::ProxyInfo {
                proxy_url: self.proxy_url.clone(),
            },
            Request::GetDesktopMeta => {
                let delay_choices = if self.dev_sandbox {
                    vec![0, 5, 10, 15, 20, 30]
                } else {
                    DELAY_CHOICES_MINUTES.to_vec()
                };
                Response::DesktopMeta {
                    core_version: tst_core::CORE_VERSION.to_string(),
                    element_catalog: element_catalog(),
                    delay_choices,
                    blocklist_presets: blocklist_presets(),
                    installed_apps: discover_installed_apps(),
                }
            }
            Request::GetCosmeticScript => {
                self.store.mature();
                Response::CosmeticScript {
                    script: self.store.cosmetic_script(),
                }
            }
            Request::CheckUpdate => {
                let work_dir = self
                    .state_path
                    .parent()
                    .unwrap_or_else(|| Path::new("/tmp"));
                let outcome =
                    check_and_apply_deb_update(env!("CARGO_PKG_VERSION"), work_dir, self.dry_run);
                Response::UpdateStatus { outcome }
            }
            Request::CheckStandaloneUpdate => Response::UpdateStatus {
                outcome: check_and_apply_standalone_update(env!("CARGO_PKG_VERSION")),
            },
            Request::GetSnapshot => Response::Snapshot {
                snapshot: self.store.snapshot(),
            },
            Request::Reconcile => {
                let plan = self.store.reconcile();
                let _ = self.enforcer.apply(&plan);
                let _ = self.store.save_to_file(&self.state_path);
                Response::Plan { plan }
            }
            Request::CheckUrl { url } => {
                self.store.mature();
                let blocked = self.store.is_url_blocked(&url, time::now_minute_of_day());
                Response::UrlCheck { blocked }
            }
            Request::TickUsage { url, seconds } => {
                let newly_hidden_elements = self.store.tick_usage(&url, seconds.max(1));
                let url_now_blocked = self.store.is_url_blocked(&url, time::now_minute_of_day());
                mutated = true;
                Response::TickResult {
                    newly_hidden_elements,
                    url_now_blocked,
                }
            }
            Request::RequestDelay { minutes } => {
                self.store.request_delay(minutes);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::BlockApp { app_id } => {
                self.store.block_app(&app_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::UnblockApp { app_id } => {
                self.store.unblock_app(&app_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::BlockWeb { pattern } => {
                self.store.block_web(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::UnblockWeb { pattern } => {
                self.store.unblock_web(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::AddUserRule { pattern } => {
                self.store.add_user_rule(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::DeleteUserRule { pattern } => {
                self.store.delete_user_rule(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RenameUserRule {
                old_pattern,
                new_pattern,
            } => {
                self.store.rename_user_rule(&old_pattern, &new_pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::EnableElement { id } => {
                self.store.enable_element(&id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::DisableElement { id } => {
                self.store.disable_element(&id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::SetRemoteCosmetics { enabled } => {
                self.store.set_remote_cosmetics_enabled(enabled);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::SetFirewallLockdown { enabled } => {
                self.store.set_firewall_lockdown(enabled);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::CreateList { name, source_url } => {
                let list_id = self.store.create_list(&name, source_url);
                mutated = true;
                Response::CreatedList {
                    list_id,
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RenameList { list_id, name } => {
                self.store.rename_list(&list_id, &name);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::DeleteList { list_id } => {
                self.store.delete_list(&list_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::AssignToList { facet, list_id } => {
                self.store.assign_to_list(&facet, &list_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::Unassign { facet } => {
                self.store.unassign(&facet);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RequestListDelay { list_id, minutes } => {
                self.store.request_list_delay(&list_id, minutes);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RequestWindow { key, window } => {
                self.store.request_window(&key, window);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RequestQuota { key, minutes } => {
                self.store.request_quota(&key, minutes);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::ImportBlocklistText {
                name,
                source_url,
                raw_text,
            } => {
                let domains = parse_blocklist(&raw_text);
                let list_id = self.store.create_list(&name, Some(source_url));
                self.store.set_import_domains(&list_id, domains);
                mutated = true;
                Response::CreatedList {
                    list_id,
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RemoveImportedList { list_id } => {
                self.store.remove_imported_list(&list_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::UpsertService { service } => {
                self.store.upsert_service(service);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RemoveService { id } => {
                self.store.remove_service(&id);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::AddHistory { url } => {
                self.store.add_history(url);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::ClearHistory => {
                self.store.clear_history();
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::AddBookmark { url, title } => {
                self.store.add_bookmark(url, title);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::RemoveBookmark { url } => {
                self.store.remove_bookmark(&url);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::AddDownload { url, name } => {
                self.store.add_download(url, name);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::ClearDownloads => {
                self.store.clear_downloads();
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::SaveTabs { urls, current } => {
                self.store.save_tabs(urls, current);
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::DevFastForwardPending => {
                if !self.dev_sandbox {
                    return Response::Error {
                        message: "dev_fast_forward_pending is only allowed in local DEV sandbox"
                            .into(),
                    };
                }
                self.store.fast_forward_all_pending();
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
            Request::DevResetState => {
                if !self.dev_sandbox {
                    return Response::Error {
                        message: "dev_reset_state is only allowed in local DEV sandbox".into(),
                    };
                }
                let mut fresh = Store::new().with_dev_delay_seconds_cap(Some(DEV_MAX_DELAY_SECS));
                let _ = fresh.seed_builtin_blocklists();
                self.store = fresh;
                mutated = true;
                Response::Snapshot {
                    snapshot: self.store.snapshot(),
                }
            }
        };

        if mutated {
            let plan = self.store.reconcile();
            let _ = self.enforcer.apply(&plan);
            if let Err(e) = self.store.save_to_file(&self.state_path) {
                return Response::Error {
                    message: format!("failed to persist state: {e}"),
                };
            }
        }
        response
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
                Err(_) => Response::Error {
                    message: "daemon state lock poisoned".into(),
                },
            },
            Err(e) => Response::Error {
                message: format!("invalid request JSON: {e}"),
            },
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
    // Allow non-root desktop sessions to send intents over IPC; the daemon enforces
    // the reflection delay and keeps state.json root-only.
    let _ = fs::set_permissions(socket_path, fs::Permissions::from_mode(0o666));
    Ok(listener)
}
