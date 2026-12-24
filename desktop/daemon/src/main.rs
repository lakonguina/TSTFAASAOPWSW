//! Dorabora Linux daemon entry point.
//!
//! Runs a Unix socket IPC server backed by `dorabora_core::Store`, a local UDP DNS filter,
//! an authenticated exempt proxy for the embedded browser, Linux app usage metering,
//! and 24-hour blocklist auto-refresh.

use std::env;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use dorabora_core::Store;
use dorabora_daemon::blocklists::refresh_due_blocklists;
use dorabora_daemon::dns::start_dns_filter;
use dorabora_daemon::enforcer::LinuxEnforcer;
use dorabora_daemon::proxy::start_browser_proxy;
use dorabora_daemon::updater::{
    check_and_apply_deb_update, installed_deb_version, UPDATE_CHECK_INTERVAL_SECS,
};
use dorabora_daemon::usage::meter_running_apps;
use dorabora_daemon::{bind_socket, handle_connection, DaemonState, DEV_MAX_DELAY_SECS};

const TICK_INTERVAL_SECS: u64 = 5;
const REFRESH_CHECK_EVERY_TICKS: u64 = 60; // check 24h refresh due every ~5 min
const UPDATE_CHECK_EVERY_TICKS: u64 = UPDATE_CHECK_INTERVAL_SECS / TICK_INTERVAL_SECS; // every 6h

fn default_state_path() -> PathBuf {
    if let Ok(p) = env::var("DORABORA_STATE_PATH") {
        return PathBuf::from(p);
    }
    if env::var("USER").as_deref() == Ok("root") || env::var("HOME").as_deref() == Ok("/root") {
        return PathBuf::from("/var/lib/dorabora/state.json");
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join(".local/share/dorabora/state.json");
    }
    PathBuf::from("/var/lib/dorabora/state.json")
}

fn default_socket_path() -> PathBuf {
    if let Ok(p) = env::var("DORABORA_SOCKET_PATH") {
        return PathBuf::from(p);
    }
    if env::var("USER").as_deref() == Ok("root") || env::var("HOME").as_deref() == Ok("/root") {
        return PathBuf::from("/run/dorabora/daemon.sock");
    }
    if let Ok(runtime) = env::var("XDG_RUNTIME_DIR") {
        return PathBuf::from(runtime).join("dorabora.sock");
    }
    PathBuf::from("/run/dorabora/daemon.sock")
}

fn main() -> std::io::Result<()> {
    let dev_sandbox = env::var("DORABORA_DEV_SANDBOX")
        .map(|v| v == "1")
        .unwrap_or(false);
    let sentry_dsn = env::var("DORABORA_SENTRY_DSN")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            option_env!("SENTRY_DSN_DAEMON")
                .or(option_env!("SENTRY_DSN"))
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(String::from)
        });
    let _sentry_guard = sentry_dsn.map(|dsn| {
        let mut opts = sentry::ClientOptions::default();
        opts.release = Some(format!("dorabora-daemon@{}", env!("CARGO_PKG_VERSION")).into());
        opts.environment = Some(if dev_sandbox { "dev" } else { "production" }.into());
        opts.attach_stacktrace = true;
        sentry::init((dsn, opts))
    });
    let state_path = default_state_path();
    let socket_path = default_socket_path();
    let dry_run = env::var("DORABORA_DRY_RUN")
        .map(|v| v == "1")
        .unwrap_or(true);
    let parent_pid = env::var("DORABORA_PARENT_PID")
        .ok()
        .and_then(|s| s.parse::<u32>().ok());
    let hosts_path = env::var("DORABORA_HOSTS_PATH").ok().map(PathBuf::from);
    let nft_enabled = env::var("DORABORA_NFT_ENABLED")
        .map(|v| v == "1")
        .unwrap_or(false);

    let store = Store::load_from_file(&state_path)?;
    let mut store = if dev_sandbox {
        store.with_dev_delay_seconds_cap(Some(DEV_MAX_DELAY_SECS))
    } else {
        store
    };
    if store.seed_builtin_blocklists() {
        let _ = store.save_to_file(&state_path);
    }

    let uninstall_flag_path = state_path.parent().map(|d| d.join("uninstall_authorized"));
    let mut enforcer =
        LinuxEnforcer::new(dry_run, hosts_path).with_uninstall_flag(uninstall_flag_path);

    if let Ok(dns_addr_str) = env::var("DORABORA_DNS_LISTEN") {
        if let Ok(dns_addr) = dns_addr_str.parse::<SocketAddr>() {
            let upstream: SocketAddr = env::var("DORABORA_DNS_UPSTREAM")
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or_else(|| "1.1.1.1:53".parse().expect("valid default upstream DNS"));
            match start_dns_filter(dns_addr, upstream) {
                Ok(handle) => {
                    eprintln!(
                        "dorabora_daemon DNS filter listening on {} (upstream: {}, nft: {})",
                        handle.listen_addr(),
                        upstream,
                        nft_enabled && !dry_run
                    );
                    enforcer = enforcer.with_dns(handle, nft_enabled);
                }
                Err(e) => eprintln!("warning: failed to start DNS filter on {dns_addr}: {e}"),
            }
        }
    }

    let state = Arc::new(Mutex::new(
        DaemonState::new(store, state_path.clone(), Box::new(enforcer))
            .with_dry_run(dry_run)
            .with_dev_sandbox(dev_sandbox),
    ));

    // Start exempt authenticated HTTP/CONNECT proxy for the embedded browser when configured.
    let _proxy_guard = env::var("DORABORA_PROXY_LISTEN")
        .ok()
        .and_then(|s| s.parse::<SocketAddr>().ok())
        .and_then(|addr| match start_browser_proxy(addr, Arc::clone(&state)) {
            Ok(handle) => {
                if let Ok(mut guard) = state.lock() {
                    guard.set_proxy_url(Some(handle.proxy_url()));
                }
                eprintln!(
                    "dorabora_daemon browser proxy listening on {}",
                    handle.listen_addr()
                );
                Some(handle)
            }
            Err(e) => {
                eprintln!("warning: failed to start browser proxy on {addr}: {e}");
                None
            }
        });

    // Initial reconcile at startup
    {
        let mut guard = state.lock().expect("lock poisoned");
        let plan = guard.store.reconcile();
        let _ = guard.enforcer.apply(&plan);
    }

    // Kick off initial 24h blocklist freshness check + silent self-update check off main thread.
    if !dev_sandbox {
        let refresh_state = Arc::clone(&state);
        let update_dir = state_path
            .parent()
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from("/tmp"));
        thread::spawn(move || {
            refresh_due_blocklists(&refresh_state);
            if !dry_run {
                let cur = installed_deb_version(env!("CARGO_PKG_VERSION"));
                let outcome = check_and_apply_deb_update(&cur, &update_dir, dry_run);
                eprintln!("dorabora_daemon auto-update check: {}", outcome.summary());
            }
        });
    }

    // Background loop: meter Linux apps + mature pending actions + window edges every 5s.
    let bg_state = Arc::clone(&state);
    let bg_socket = socket_path.clone();
    let bg_update_dir = state_path
        .parent()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"));
    thread::spawn(move || {
        let mut tick: u64 = 0;
        loop {
            thread::sleep(Duration::from_secs(TICK_INTERVAL_SECS));
            if let Some(ppid) = parent_pid {
                if !PathBuf::from(format!("/proc/{ppid}")).exists() {
                    if let Ok(mut guard) = bg_state.lock() {
                        guard.telemetry.flush_all(dorabora_core::time::now_ms());
                        let _ = guard.telemetry.save_queue(&guard.telemetry_queue_path);
                        if guard.usage_dirty {
                            let _ = guard.store.save_to_file(&guard.state_path);
                            guard.usage_dirty = false;
                        }
                    }
                    let _ = std::fs::remove_file(&bg_socket);
                    std::process::exit(0);
                }
            }
            tick = tick.wrapping_add(1);
            if let Ok(mut guard) = bg_state.lock() {
                let metered = if dry_run {
                    false
                } else {
                    meter_running_apps(&mut guard.store, TICK_INTERVAL_SECS as i32)
                };
                let (_, matured_actions) = guard
                    .store
                    .mature_with_events(dorabora_core::time::now_ms());
                let matured = !matured_actions.is_empty();
                if matured {
                    guard.record_matured_rule_changes(&matured_actions);
                }
                let plan = guard.store.reconcile();
                if let Ok(report) = guard.enforcer.apply(&plan) {
                    for killed_app in &report.killed_apps {
                        guard.record_block_hit("daemon_enforcer", None, Some(killed_app));
                    }
                }
                let flush_dirty_usage = guard.usage_dirty && tick.is_multiple_of(3);
                if metered || matured || flush_dirty_usage {
                    let _ = guard.store.save_to_file(&guard.state_path);
                    guard.usage_dirty = false;
                }
            }
            if !dev_sandbox && tick.is_multiple_of(REFRESH_CHECK_EVERY_TICKS) {
                let refresh_state = Arc::clone(&bg_state);
                thread::spawn(move || refresh_due_blocklists(&refresh_state));
            }
            if !dev_sandbox && !dry_run && tick.is_multiple_of(UPDATE_CHECK_EVERY_TICKS) {
                let dir = bg_update_dir.clone();
                thread::spawn(move || {
                    let cur = installed_deb_version(env!("CARGO_PKG_VERSION"));
                    let outcome = check_and_apply_deb_update(&cur, &dir, dry_run);
                    eprintln!("dorabora_daemon auto-update check: {}", outcome.summary());
                });
            }
        }
    });

    // Dedicated 1s background telemetry loop: refreshes subprocess probes (`loginctl`,
    // `bluetoothctl`) strictly OUTSIDE `state.lock()` with hard timeouts, then captures
    // sub-5s window focus switches even when the Electron browser window is closed.
    let bg_telemetry_state = Arc::clone(&state);
    thread::spawn(move || {
        let mut bg_tick: u64 = 0;
        loop {
            thread::sleep(Duration::from_secs(1));
            bg_tick = bg_tick.wrapping_add(1);
            let cached_locked = if bg_tick == 1 || bg_tick.is_multiple_of(10) {
                dorabora_daemon::context::probe_loginctl_locked()
            } else {
                None
            };
            let cached_bt = if bg_tick == 1 || bg_tick.is_multiple_of(30) {
                Some(dorabora_daemon::context::probe_connected_bluetooth_devices())
            } else {
                None
            };
            if let Ok(mut guard) = bg_telemetry_state.lock() {
                guard.poll_background_telemetry(cached_locked, cached_bt);
            }
        }
    });

    let listener = bind_socket(&socket_path)?;
    eprintln!(
        "dorabora_daemon listening on {} (state: {}, dry_run: {})",
        socket_path.display(),
        state_path.display(),
        dry_run
    );

    for stream in listener.incoming() {
        match stream {
            Ok(stream) => {
                let conn_state = Arc::clone(&state);
                thread::spawn(move || {
                    let _ = handle_connection(stream, conn_state);
                });
            }
            Err(e) => eprintln!("accept error: {e}"),
        }
    }
    Ok(())
}
