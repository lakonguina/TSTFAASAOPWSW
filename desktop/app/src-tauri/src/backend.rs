//! Backend bridge: talks to the privileged `tst_daemon` over Unix socket when running,
//! or falls back seamlessly to an embedded local `tst_core::Store` (e.g. AppImage / dev).

use std::env;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::Duration;

use tst_core::{parse_blocklist, time, Snapshot, Store};
use tst_daemon::protocol::{Request, Response};
use tst_daemon::updater::check_and_apply_standalone_update;

#[cfg(debug_assertions)]
pub const DEV_MAX_DELAY_SECS: i64 = 30;

pub struct CoreBackend {
    local_store: Mutex<Store>,
    local_state_path: PathBuf,
    use_system_daemon: AtomicBool,
}

impl CoreBackend {
    pub fn new(local_state_path: PathBuf) -> Self {
        let store = Store::load_from_file(&local_state_path).unwrap_or_else(|_| Store::new());
        #[cfg(debug_assertions)]
        let mut store = store.with_dev_delay_seconds_cap(Some(DEV_MAX_DELAY_SECS));
        #[cfg(not(debug_assertions))]
        let mut store = store;

        if store.seed_builtin_blocklists() {
            let _ = store.save_to_file(&local_state_path);
        }
        let default_use_daemon = if cfg!(debug_assertions) {
            env::var("TST_USE_SYSTEM_DAEMON").as_deref() == Ok("1")
                || env::var("TST_SOCKET_PATH").is_ok()
        } else {
            true
        };
        Self {
            local_store: Mutex::new(store),
            local_state_path,
            use_system_daemon: AtomicBool::new(default_use_daemon),
        }
    }

    fn system_sockets() -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Ok(p) = env::var("TST_SOCKET_PATH") {
            out.push(PathBuf::from(p));
            return out;
        }
        out.push(PathBuf::from("/run/tstfaasaopwsw/daemon.sock"));
        if let Ok(runtime) = env::var("XDG_RUNTIME_DIR") {
            out.push(PathBuf::from(runtime).join("tstfaasaopwsw.sock"));
        }
        out
    }

    fn candidate_sockets(&self) -> Vec<PathBuf> {
        if !self.use_system_daemon.load(Ordering::SeqCst) {
            return Vec::new();
        }
        Self::system_sockets()
    }

    fn try_sockets(sockets: Vec<PathBuf>, req: &Request) -> Option<Response> {
        for path in sockets {
            if !path.exists() {
                continue;
            }
            let Ok(mut stream) = UnixStream::connect(&path) else {
                continue;
            };
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let _ = stream.set_write_timeout(Some(Duration::from_secs(2)));
            let Ok(mut encoded) = serde_json::to_string(req) else {
                return None;
            };
            encoded.push('\n');
            if stream.write_all(encoded.as_bytes()).is_err() || stream.flush().is_err() {
                continue;
            }
            let mut reader = BufReader::new(stream);
            let mut line = String::new();
            if reader.read_line(&mut line).is_ok() && !line.trim().is_empty() {
                if let Ok(resp) = serde_json::from_str::<Response>(&line) {
                    return Some(resp);
                }
            }
        }
        None
    }

    fn try_daemon(&self, req: &Request) -> Option<Response> {
        Self::try_sockets(self.candidate_sockets(), req)
    }

    pub fn uses_system_daemon(&self) -> bool {
        self.use_system_daemon.load(Ordering::SeqCst)
    }

    #[cfg(debug_assertions)]
    pub fn dev_set_use_system_daemon(&self, on: bool) {
        self.use_system_daemon.store(on, Ordering::SeqCst);
    }

    #[cfg(debug_assertions)]
    pub fn dev_fast_forward_pending(&self) -> Result<Snapshot, String> {
        if self.uses_system_daemon() {
            return Err("Switch back to Local DEV sandbox to skip pending timers".into());
        }
        let mut s = self
            .local_store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        s.fast_forward_all_pending();
        let _ = s.reconcile();
        s.save_to_file(&self.local_state_path)
            .map_err(|e| format!("failed to persist dev state: {e}"))?;
        Ok(s.snapshot())
    }

    #[cfg(debug_assertions)]
    pub fn dev_reset_local_state(&self) -> Result<Snapshot, String> {
        if self.uses_system_daemon() {
            return Err("Switch back to Local DEV sandbox to reset DEV state".into());
        }
        let mut s = self
            .local_store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut fresh = Store::new().with_dev_delay_seconds_cap(Some(DEV_MAX_DELAY_SECS));
        let _ = fresh.seed_builtin_blocklists();
        *s = fresh;
        s.save_to_file(&self.local_state_path)
            .map_err(|e| format!("failed to persist dev state: {e}"))?;
        Ok(s.snapshot())
    }

    pub fn is_daemon_active(&self) -> bool {
        matches!(self.try_daemon(&Request::Ping), Some(Response::Pong))
    }

    /// Queries the active proxy URL. Even when a debug/dev UI isolates its `Store` state
    /// locally, it still reads `GetProxyInfo` from a running host daemon so the host's
    /// `nftables` DNS filter on feed-controlled domains does not NXDOMAIN the dev browser.
    pub fn daemon_proxy_url(&self) -> Option<String> {
        match Self::try_sockets(Self::system_sockets(), &Request::GetProxyInfo) {
            Some(Response::ProxyInfo { proxy_url }) => proxy_url,
            _ => None,
        }
    }

    pub fn dispatch(&self, req: Request) -> Result<Response, String> {
        #[cfg(debug_assertions)]
        let req = if self.uses_system_daemon() {
            // Never allow setting >0 min delay on the real system daemon while testing in DEV mode.
            match req {
                Request::RequestDelay { .. } => Request::RequestDelay { minutes: 0 },
                Request::RequestListDelay { list_id, minutes } => Request::RequestListDelay {
                    list_id,
                    minutes: minutes.map(|_| 0),
                },
                other => other,
            }
        } else {
            req
        };

        if let Some(resp) = self.try_daemon(&req) {
            return match resp {
                Response::Error { message } => Err(message),
                ok => Ok(ok),
            };
        }
        self.dispatch_local(req)
    }

    pub fn snapshot_from(&self, req: Request) -> Result<Snapshot, String> {
        match self.dispatch(req)? {
            Response::Snapshot { snapshot } | Response::CreatedList { snapshot, .. } => {
                Ok(snapshot)
            }
            other => Err(format!("unexpected daemon response: {other:?}")),
        }
    }

    pub fn check_url(&self, url: &str) -> Result<bool, String> {
        match self.dispatch(Request::CheckUrl {
            url: url.to_string(),
        })? {
            Response::UrlCheck { blocked } => Ok(blocked),
            other => Err(format!("unexpected response: {other:?}")),
        }
    }

    pub fn check_for_updates(&self) -> Result<String, String> {
        match self.dispatch(Request::CheckUpdate)? {
            Response::UpdateStatus { outcome } => Ok(outcome.summary()),
            other => Err(format!("unexpected response: {other:?}")),
        }
    }

    fn dispatch_local(&self, req: Request) -> Result<Response, String> {
        let mut s = self
            .local_store
            .lock()
            .map_err(|_| "store lock poisoned".to_string())?;
        let mut mutated = false;
        let resp = match req {
            Request::Ping => Response::Pong,
            Request::GetProxyInfo => Response::ProxyInfo { proxy_url: None },
            Request::CheckUpdate => Response::UpdateStatus {
                outcome: check_and_apply_standalone_update(env!("CARGO_PKG_VERSION")),
            },
            Request::GetSnapshot => Response::Snapshot {
                snapshot: s.snapshot(),
            },
            Request::Reconcile => {
                let plan = s.reconcile();
                let _ = s.save_to_file(&self.local_state_path);
                Response::Plan { plan }
            }
            Request::CheckUrl { url } => {
                s.mature();
                Response::UrlCheck {
                    blocked: s.is_url_blocked(&url, time::now_minute_of_day()),
                }
            }
            Request::TickUsage { url, seconds } => {
                let newly_hidden_elements = s.tick_usage(&url, seconds.max(1));
                let url_now_blocked = s.is_url_blocked(&url, time::now_minute_of_day());
                mutated = true;
                Response::TickResult {
                    newly_hidden_elements,
                    url_now_blocked,
                }
            }
            Request::RequestDelay { minutes } => {
                s.request_delay(minutes);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::BlockApp { app_id } => {
                s.block_app(&app_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::UnblockApp { app_id } => {
                s.unblock_app(&app_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::BlockWeb { pattern } => {
                s.block_web(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::UnblockWeb { pattern } => {
                s.unblock_web(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::AddUserRule { pattern } => {
                s.add_user_rule(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::DeleteUserRule { pattern } => {
                s.delete_user_rule(&pattern);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::EnableElement { id } => {
                s.enable_element(&id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::DisableElement { id } => {
                s.disable_element(&id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::SetRemoteCosmetics { enabled } => {
                s.set_remote_cosmetics_enabled(enabled);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::SetFirewallLockdown { enabled } => {
                s.set_firewall_lockdown(enabled);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::CreateList { name, source_url } => {
                let list_id = s.create_list(&name, source_url);
                mutated = true;
                Response::CreatedList {
                    list_id,
                    snapshot: s.snapshot(),
                }
            }
            Request::RenameList { list_id, name } => {
                s.rename_list(&list_id, &name);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::DeleteList { list_id } => {
                s.delete_list(&list_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::AssignToList { facet, list_id } => {
                s.assign_to_list(&facet, &list_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::Unassign { facet } => {
                s.unassign(&facet);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::RequestListDelay { list_id, minutes } => {
                s.request_list_delay(&list_id, minutes);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::RequestWindow { key, window } => {
                s.request_window(&key, window);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::RequestQuota { key, minutes } => {
                s.request_quota(&key, minutes);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::ImportBlocklistText {
                name,
                source_url,
                raw_text,
            } => {
                let domains = parse_blocklist(&raw_text);
                let list_id = s.create_list(&name, Some(source_url));
                s.set_import_domains(&list_id, domains);
                mutated = true;
                Response::CreatedList {
                    list_id,
                    snapshot: s.snapshot(),
                }
            }
            Request::RemoveImportedList { list_id } => {
                s.remove_imported_list(&list_id);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::AddHistory { url } => {
                s.add_history(url);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::ClearHistory => {
                s.clear_history();
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::AddBookmark { url, title } => {
                s.add_bookmark(url, title);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::RemoveBookmark { url } => {
                s.remove_bookmark(&url);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::AddDownload { url, name } => {
                s.add_download(url, name);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::ClearDownloads => {
                s.clear_downloads();
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
            Request::SaveTabs { urls, current } => {
                s.save_tabs(urls, current);
                mutated = true;
                Response::Snapshot {
                    snapshot: s.snapshot(),
                }
            }
        };

        if mutated {
            let _ = s.reconcile();
            s.save_to_file(&self.local_state_path)
                .map_err(|e| format!("failed to persist state: {e}"))?;
        }
        Ok(resp)
    }
}
