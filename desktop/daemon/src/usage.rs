//! Linux process inspection & app quota usage metering.
//!
//! Mirrors Android's `AppUsage` + `PolicyManager` quota-folding: every app belonging to
//! a list with a shared daily quota (or carrying its own per-app quota) accumulates daily
//! seconds while running, and is closed as soon as its quota is exhausted.

use std::collections::HashSet;
use std::fs;
use std::path::Path;

use dorabora_core::{time, ScheduleKeys, Store};

/// Returns lowercased process names (`comm` and `/proc/<pid>/exe` basename) currently running.
pub fn running_process_names() -> HashSet<String> {
    let mut names = HashSet::new();
    let Ok(entries) = fs::read_dir("/proc") else {
        return names;
    };
    let self_pid = std::process::id();
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        let Ok(pid) = name.parse::<u32>() else {
            continue;
        };
        if pid == self_pid {
            continue;
        }
        collect_pid_names(&entry.path(), &mut names);
    }
    names
}

/// Collects lowercased `comm` and `exe` basename for a single `/proc/<pid>` directory,
/// skipping zombie (`Z`) and dead (`X`) processes so unreaped processes never drain quotas.
pub fn collect_pid_names(proc_dir: &Path, out: &mut HashSet<String>) {
    if let Ok(stat) = fs::read_to_string(proc_dir.join("stat")) {
        if let Some(after_comm) = stat.rsplit_once(')').map(|(_, rest)| rest.trim_start()) {
            if let Some(state_ch) = after_comm.chars().next() {
                if state_ch == 'Z' || state_ch == 'X' {
                    return;
                }
            }
        }
    }
    if let Ok(comm) = fs::read_to_string(proc_dir.join("comm")) {
        let trimmed = comm.trim().to_ascii_lowercase();
        if !trimmed.is_empty() {
            out.insert(trimmed);
        }
    }
    if let Ok(exe_path) = fs::read_link(proc_dir.join("exe")) {
        if let Some(base) = exe_path.file_name().and_then(|s| s.to_str()) {
            let cleaned = base.trim_end_matches(" (deleted)").to_ascii_lowercase();
            if !cleaned.is_empty() {
                out.insert(cleaned);
            }
        }
    }
    if let Ok(cmdline) = fs::read(proc_dir.join("cmdline")) {
        if let Some(arg0) = cmdline.split(|&b| b == 0).next() {
            if let Ok(arg0_str) = std::str::from_utf8(arg0) {
                if let Some(base) = Path::new(arg0_str.trim())
                    .file_name()
                    .and_then(|s| s.to_str())
                {
                    let cleaned = base.to_ascii_lowercase();
                    if !cleaned.is_empty() {
                        out.insert(cleaned);
                    }
                }
            }
        }
    }
}

/// Credits `elapsed_secs` against every metered app present in `running_names` that is not
/// already effectively blocked. Returns `true` if any usage counter changed.
pub fn meter_apps_with_snapshot(
    store: &mut Store,
    running_names: &HashSet<String>,
    elapsed_secs: i32,
) -> bool {
    if elapsed_secs <= 0 || running_names.is_empty() {
        return false;
    }
    let metered = store.metered_apps();
    if metered.is_empty() {
        return false;
    }
    let now_min = time::now_minute_of_day();
    let already_blocked = store.effective_blocked_apps(now_min);
    let mut changed = false;
    for app in metered {
        if already_blocked.contains(&app) {
            continue;
        }
        let needle = app.trim().to_ascii_lowercase();
        if !needle.is_empty() && running_names.contains(&needle) {
            store.add_usage_seconds(&ScheduleKeys::app(&app), elapsed_secs);
            changed = true;
        }
    }
    changed
}

/// Scans `/proc` and credits `elapsed_secs` against running metered apps.
pub fn meter_running_apps(store: &mut Store, elapsed_secs: i32) -> bool {
    let running = running_process_names();
    meter_apps_with_snapshot(store, &running, elapsed_secs)
}
