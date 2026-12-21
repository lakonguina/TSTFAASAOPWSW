//! Periodic 24-hour auto-refresh for imported blocklists (parity with Android `ImportedLists`).

use std::collections::BTreeSet;
use std::process::Command;
use std::sync::{Arc, Mutex};

use tst_core::{parse_blocklist, time};

use crate::DaemonState;

/// Re-fetch each imported list at most once per 24 hours.
pub const REFRESH_INTERVAL_MS: i64 = 24 * 3_600_000;

/// Checks all imported blocklists due for refresh, fetches their upstream text outside the
/// state lock, and applies updated domain sets cleanly. Silent on network errors.
pub fn refresh_due_blocklists(state: &Arc<Mutex<DaemonState>>) {
    let due: Vec<(String, String)> = {
        let Ok(mut guard) = state.lock() else {
            return;
        };
        let now = time::now_ms();
        let mut to_fetch = Vec::new();
        let lists = guard.store.rule_lists();
        for list in lists {
            let Some(url) = list.source_url else {
                continue;
            };
            if now - guard.store.last_import_refresh(&list.id) < REFRESH_INTERVAL_MS {
                continue;
            }
            // Stamp first so a failing URL isn't retried every tick.
            guard.store.mark_import_refreshed(&list.id, now);
            to_fetch.push((list.id, url));
        }
        if !to_fetch.is_empty() {
            let _ = guard.store.save_to_file(&guard.state_path);
        }
        to_fetch
    };

    for (list_id, url) in due {
        let Some(raw) = fetch_url_text(&url) else {
            continue;
        };
        let domains: BTreeSet<String> = parse_blocklist(&raw).into_iter().collect();
        if domains.is_empty() {
            continue;
        }
        if let Ok(mut guard) = state.lock() {
            if guard.store.import_domains(&list_id) != domains {
                guard.store.set_import_domains(&list_id, domains);
                let plan = guard.store.reconcile();
                let _ = guard.enforcer.apply(&plan);
                let _ = guard.store.save_to_file(&guard.state_path);
            }
        }
    }
}

fn fetch_url_text(url: &str) -> Option<String> {
    let out = Command::new("curl")
        .args(["-fsSL", "--max-time", "15", url])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    String::from_utf8(out.stdout).ok()
}
