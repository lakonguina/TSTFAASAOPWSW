//! Backend bridge: talks to the privileged `tst_daemon` over Unix socket when running,
//! or falls back seamlessly to an embedded local `tst_core::Store` (e.g. AppImage / dev).

use std::env;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use tst_core::{parse_blocklist, time, Snapshot, Store};
use tst_daemon::protocol::{Request, Response};
use tst_daemon::updater::check_and_apply_standalone_update;

pub struct CoreBackend {
    local_store: Mutex<Store>,
    local_state_path: PathBuf,
}

impl CoreBackend {
    pub fn new(local_state_path: PathBuf) -> Self {
        let mut store = Store::load_from_file(&local_state_path).unwrap_or_else(|_| Store::new());
        if store.seed_builtin_blocklists() {
            let _ = store.save_to_file(&local_state_path);
        }
        Self {
            local_store: Mutex::new(store),
            local_state_path,
        }
    }

    fn candidate_sockets() -> Vec<PathBuf> {
        let mut out = Vec::new();
        if let Ok(p) = env::var("TST_SOCKET_PATH") {
            out.push(PathBuf::from(p));
        }
        out.push(PathBuf::from("/run/tstfaasaopwsw/daemon.sock"));
        if let Ok(runtime) = env::var("XDG_RUNTIME_DIR") {
            out.push(PathBuf::from(runtime).join("tstfaasaopwsw.sock"));
        }
        out
    }

    fn try_daemon(&self, req: &Request) -> Option<Response> {
        for path in Self::candidate_sockets() {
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

    pub fn is_daemon_active(&self) -> bool {
        matches!(self.try_daemon(&Request::Ping), Some(Response::Pong))
    }

    pub fn daemon_proxy_url(&self) -> Option<String> {
        match self.try_daemon(&Request::GetProxyInfo) {
            Some(Response::ProxyInfo { proxy_url }) => proxy_url,
            _ => None,
        }
    }

    pub fn dispatch(&self, req: Request) -> Result<Response, String> {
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
