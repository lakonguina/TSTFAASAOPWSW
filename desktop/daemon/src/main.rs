//! TSTFAASAOPWSW Linux daemon entry point.
//!
//! Runs a Unix socket IPC server backed by `tst_core::Store` and applies `ReconcilePlan`
//! periodically via `LinuxEnforcer`.

use std::env;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tst_core::Store;
use tst_daemon::enforcer::LinuxEnforcer;
use tst_daemon::{bind_socket, handle_connection, DaemonState};

fn default_state_path() -> PathBuf {
    if let Ok(p) = env::var("TST_STATE_PATH") {
        return PathBuf::from(p);
    }
    if env::var("USER").as_deref() == Ok("root") || env::var("HOME").as_deref() == Ok("/root") {
        return PathBuf::from("/var/lib/tstfaasaopwsw/state.json");
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join(".local/share/tstfaasaopwsw/state.json");
    }
    PathBuf::from("/var/lib/tstfaasaopwsw/state.json")
}

fn default_socket_path() -> PathBuf {
    if let Ok(p) = env::var("TST_SOCKET_PATH") {
        return PathBuf::from(p);
    }
    if env::var("USER").as_deref() == Ok("root") || env::var("HOME").as_deref() == Ok("/root") {
        return PathBuf::from("/run/tstfaasaopwsw/daemon.sock");
    }
    if let Ok(runtime) = env::var("XDG_RUNTIME_DIR") {
        return PathBuf::from(runtime).join("tstfaasaopwsw.sock");
    }
    PathBuf::from("/run/tstfaasaopwsw/daemon.sock")
}

fn main() -> std::io::Result<()> {
    let state_path = default_state_path();
    let socket_path = default_socket_path();
    let dry_run = env::var("TST_DRY_RUN").map(|v| v == "1").unwrap_or(true);
    let hosts_path = env::var("TST_HOSTS_PATH").ok().map(PathBuf::from);

    let store = Store::load_from_file(&state_path)?;
    let enforcer = Box::new(LinuxEnforcer::new(dry_run, hosts_path));
    let state = Arc::new(Mutex::new(DaemonState::new(
        store,
        state_path.clone(),
        enforcer,
    )));

    // Initial reconcile at startup
    {
        let mut guard = state.lock().expect("lock poisoned");
        let plan = guard.store.reconcile();
        let _ = guard.enforcer.apply(&plan);
    }

    // Background reconcile ticker (matures pending actions + window edges every 15s)
    let bg_state = Arc::clone(&state);
    thread::spawn(move || loop {
        thread::sleep(Duration::from_secs(15));
        if let Ok(mut guard) = bg_state.lock() {
            let plan = guard.store.reconcile();
            let _ = guard.enforcer.apply(&plan);
            let _ = guard.store.save_to_file(&guard.state_path);
        }
    });

    let listener = bind_socket(&socket_path)?;
    eprintln!(
        "tst_daemon listening on {} (state: {}, dry_run: {})",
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
