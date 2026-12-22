mod apps;
mod backend;
mod browser;
mod cosmetics;

use serde::Serialize;
use std::env;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Arc;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder};
use tst_core::{
    blocklist_presets, element_catalog, parse_blocklist, BlocklistPreset, ElementRule, Snapshot,
    Window as ScheduleWindow,
};
use tst_daemon::protocol::{Request, Response};

use crate::apps::{discover_installed_apps, InstalledApp};
use crate::backend::CoreBackend;
use crate::browser::{
    dev_webkit_data_dir, downloads_dir, BrowserRect, TabRegistry, MAIN_WINDOW_LABEL,
};

pub struct AppState {
    pub backend: Arc<CoreBackend>,
    pub tabs: TabRegistry,
}

#[derive(Debug, Clone, Serialize)]
pub struct TickOutcome {
    pub newly_hidden_elements: Vec<String>,
    pub url_now_blocked: bool,
}

fn default_state_path() -> PathBuf {
    if let Ok(p) = env::var("TST_STATE_PATH") {
        return PathBuf::from(p);
    }
    let filename = if cfg!(debug_assertions) {
        "dev-state.json"
    } else {
        "state.json"
    };
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home)
            .join(".local/share/tstfaasaopwsw")
            .join(filename);
    }
    PathBuf::from(filename)
}

// -----------------------------------------------------------------------------
// Frameless window controls (Chrome-style integrated tab strip)
// -----------------------------------------------------------------------------

#[tauri::command]
fn window_start_dragging(app: AppHandle) -> Result<(), String> {
    let win = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "main window not found".to_string())?;
    win.start_dragging().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_minimize(app: AppHandle) -> Result<(), String> {
    let win = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "main window not found".to_string())?;
    win.minimize().map_err(|e| e.to_string())
}

#[tauri::command]
fn window_toggle_maximize(app: AppHandle) -> Result<bool, String> {
    let win = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "main window not found".to_string())?;
    let is_max = win.is_maximized().unwrap_or(false);
    if is_max {
        win.unmaximize().map_err(|e| e.to_string())?;
        Ok(false)
    } else {
        win.maximize().map_err(|e| e.to_string())?;
        Ok(true)
    }
}

#[tauri::command]
fn window_close(app: AppHandle) -> Result<(), String> {
    let win = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "main window not found".to_string())?;
    win.close().map_err(|e| e.to_string())
}

// -----------------------------------------------------------------------------
// Core state & rules commands
// -----------------------------------------------------------------------------

#[derive(serde::Serialize)]
struct AppInfo {
    app_version: String,
    core_version: String,
    is_dev: bool,
    dev_system_daemon: bool,
}

#[tauri::command]
fn get_app_info(state: State<'_, AppState>) -> AppInfo {
    AppInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        core_version: tst_core::CORE_VERSION.to_string(),
        is_dev: cfg!(debug_assertions),
        dev_system_daemon: cfg!(debug_assertions) && state.backend.uses_system_daemon(),
    }
}

#[tauri::command]
fn check_for_updates(state: State<'_, AppState>) -> Result<String, String> {
    state.backend.check_for_updates()
}

#[tauri::command]
fn get_backend_mode(state: State<'_, AppState>) -> String {
    if state.backend.is_daemon_active() {
        "daemon".into()
    } else {
        "local".into()
    }
}

#[tauri::command]
fn get_snapshot(state: State<'_, AppState>) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::GetSnapshot)
}

#[tauri::command]
fn get_element_catalog() -> Vec<ElementRule> {
    element_catalog()
}

#[tauri::command]
fn get_delay_choices(state: State<'_, AppState>) -> Vec<i64> {
    #[cfg(debug_assertions)]
    {
        if state.backend.uses_system_daemon() {
            vec![0]
        } else {
            vec![0, 5, 10, 15, 20, 30]
        }
    }
    #[cfg(not(debug_assertions))]
    {
        let _ = state;
        tst_core::DELAY_CHOICES_MINUTES.to_vec()
    }
}

#[tauri::command]
fn get_blocklist_presets() -> Vec<BlocklistPreset> {
    blocklist_presets()
}

#[tauri::command]
fn get_installed_apps() -> Vec<InstalledApp> {
    discover_installed_apps()
}

#[tauri::command]
fn request_delay(state: State<'_, AppState>, minutes: i64) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RequestDelay { minutes })
}

#[tauri::command]
fn block_web(state: State<'_, AppState>, pattern: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::BlockWeb { pattern })
}

#[tauri::command]
fn unblock_web(state: State<'_, AppState>, pattern: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::UnblockWeb { pattern })
}

#[tauri::command]
fn add_user_rule(state: State<'_, AppState>, pattern: String) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::AddUserRule { pattern })
}

#[tauri::command]
fn delete_user_rule(state: State<'_, AppState>, pattern: String) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::DeleteUserRule { pattern })
}

#[tauri::command]
fn block_app(state: State<'_, AppState>, app_id: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::BlockApp { app_id })
}

#[tauri::command]
fn unblock_app(state: State<'_, AppState>, app_id: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::UnblockApp { app_id })
}

#[tauri::command]
fn enable_element(state: State<'_, AppState>, id: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::EnableElement { id })
}

#[tauri::command]
fn disable_element(state: State<'_, AppState>, id: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::DisableElement { id })
}

#[tauri::command]
fn set_remote_cosmetics(state: State<'_, AppState>, enabled: bool) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::SetRemoteCosmetics { enabled })
}

#[tauri::command]
fn set_firewall_lockdown(state: State<'_, AppState>, enabled: bool) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::SetFirewallLockdown { enabled })
}

#[tauri::command]
fn create_list(state: State<'_, AppState>, name: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::CreateList {
        name,
        source_url: None,
    })
}

#[tauri::command]
fn rename_list(
    state: State<'_, AppState>,
    list_id: String,
    name: String,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RenameList { list_id, name })
}

#[tauri::command]
fn delete_list(state: State<'_, AppState>, list_id: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::DeleteList { list_id })
}

#[tauri::command]
fn assign_to_list(
    state: State<'_, AppState>,
    facet: String,
    list_id: String,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::AssignToList { facet, list_id })
}

#[tauri::command]
fn unassign_facet(state: State<'_, AppState>, facet: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::Unassign { facet })
}

#[tauri::command]
fn request_list_delay(
    state: State<'_, AppState>,
    list_id: String,
    minutes: Option<i64>,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RequestListDelay { list_id, minutes })
}

#[tauri::command]
fn request_window(
    state: State<'_, AppState>,
    key: String,
    window: Option<ScheduleWindow>,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RequestWindow { key, window })
}

#[tauri::command]
fn request_quota(
    state: State<'_, AppState>,
    key: String,
    minutes: Option<i32>,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RequestQuota { key, minutes })
}

#[tauri::command]
fn tick_usage(
    state: State<'_, AppState>,
    url: String,
    seconds: i32,
) -> Result<TickOutcome, String> {
    match state
        .backend
        .dispatch(Request::TickUsage { url, seconds })?
    {
        Response::TickResult {
            newly_hidden_elements,
            url_now_blocked,
        } => Ok(TickOutcome {
            newly_hidden_elements,
            url_now_blocked,
        }),
        other => Err(format!("unexpected response: {other:?}")),
    }
}

#[tauri::command]
fn import_blocklist_text(
    state: State<'_, AppState>,
    name: String,
    source_url: String,
    raw_text: String,
) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::ImportBlocklistText {
        name,
        source_url,
        raw_text,
    })
}

#[tauri::command]
async fn import_blocklist_url(
    state: State<'_, AppState>,
    name: String,
    url: String,
) -> Result<Snapshot, String> {
    let trimmed = url.trim().to_string();
    if !trimmed.starts_with("https://") && !trimmed.starts_with("http://") {
        return Err("URL must start with http:// or https://".into());
    }
    let fetch_url = trimmed.clone();
    let raw_text = tauri::async_runtime::spawn_blocking(move || {
        let out = Command::new("curl")
            .args(["-fsSL", "--max-time", "20", &fetch_url])
            .output()
            .map_err(|e| format!("failed to run curl: {e}"))?;
        if !out.status.success() {
            return Err("Couldn't download blocklist URL".into());
        }
        String::from_utf8(out.stdout).map_err(|e| format!("invalid UTF-8 blocklist: {e}"))
    })
    .await
    .map_err(|e| format!("fetch task failed: {e}"))??;

    if parse_blocklist(&raw_text).is_empty() {
        return Err("No valid domains found in that blocklist".into());
    }

    let clean_name = if name.trim().is_empty() {
        "Imported list".to_string()
    } else {
        name.trim().to_string()
    };
    state.backend.snapshot_from(Request::ImportBlocklistText {
        name: clean_name,
        source_url: trimmed,
        raw_text,
    })
}

#[tauri::command]
fn remove_imported_list(state: State<'_, AppState>, list_id: String) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RemoveImportedList { list_id })
}

// -----------------------------------------------------------------------------
// Browser history, bookmarks, tabs, and embedded webview commands
// -----------------------------------------------------------------------------

#[tauri::command]
fn add_history(state: State<'_, AppState>, url: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::AddHistory { url })
}

#[tauri::command]
fn clear_history(state: State<'_, AppState>) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::ClearHistory)
}

#[tauri::command]
fn add_bookmark(
    state: State<'_, AppState>,
    url: String,
    title: String,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::AddBookmark { url, title })
}

#[tauri::command]
fn remove_bookmark(state: State<'_, AppState>, url: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::RemoveBookmark { url })
}

#[tauri::command]
fn clear_downloads(state: State<'_, AppState>) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::ClearDownloads)
}

#[tauri::command]
fn open_downloads_folder() -> Result<(), String> {
    let dir = downloads_dir();
    let _ = std::fs::create_dir_all(&dir);
    Command::new("xdg-open")
        .arg(&dir)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("failed to open Downloads folder: {e}"))
}

#[tauri::command]
fn save_tabs(
    state: State<'_, AppState>,
    urls: Vec<String>,
    current: usize,
) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::SaveTabs { urls, current })
}

#[tauri::command]
fn browser_tab_open(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    url: String,
    rect: BrowserRect,
) -> Result<bool, String> {
    state
        .tabs
        .open_or_navigate(&app, Arc::clone(&state.backend), &tab_id, &url, rect)
}

#[tauri::command]
fn browser_tab_show(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    rect: BrowserRect,
) -> Result<bool, String> {
    state.tabs.show_tab(&app, &tab_id, rect)
}

#[tauri::command]
fn browser_tab_close(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
) -> Result<(), String> {
    state.tabs.close_tab(&app, &tab_id)
}

#[tauri::command]
fn browser_resize(
    app: AppHandle,
    state: State<'_, AppState>,
    rect: BrowserRect,
) -> Result<(), String> {
    state.tabs.resize_active(&app, rect)
}

#[tauri::command]
fn browser_hide(app: AppHandle, state: State<'_, AppState>) -> Result<(), String> {
    state.tabs.hide_all(&app)
}

#[tauri::command]
fn browser_nav_action(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    action: String,
) -> Result<(), String> {
    state.tabs.nav_action(&app, &tab_id, &action)
}

#[tauri::command]
fn browser_set_zoom(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    factor: f64,
) -> Result<(), String> {
    state.tabs.set_zoom(&app, &tab_id, factor)
}

#[tauri::command]
fn browser_find(
    app: AppHandle,
    state: State<'_, AppState>,
    tab_id: String,
    query: String,
    backwards: bool,
) -> Result<(), String> {
    state.tabs.find_in_page(&app, &tab_id, &query, backwards)
}

#[tauri::command]
fn browser_set_mobile_mode(
    state: State<'_, AppState>,
    tab_id: String,
    mobile: bool,
) -> Result<(), String> {
    state.tabs.set_mobile_mode(&tab_id, mobile);
    Ok(())
}

#[cfg(debug_assertions)]
#[tauri::command]
fn dev_set_system_daemon(state: State<'_, AppState>, enabled: bool) -> Result<Snapshot, String> {
    state.backend.dev_set_use_system_daemon(enabled);
    state.backend.snapshot_from(Request::GetSnapshot)
}

#[cfg(debug_assertions)]
#[tauri::command]
fn dev_fast_forward_pending(state: State<'_, AppState>) -> Result<Snapshot, String> {
    state.backend.dev_fast_forward_pending()
}

#[cfg(debug_assertions)]
#[tauri::command]
fn dev_reset_state(state: State<'_, AppState>) -> Result<Snapshot, String> {
    state.backend.dev_reset_local_state()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let backend = Arc::new(CoreBackend::new(default_state_path()));

    // Each embedded browser tab configures WebKitGTK's custom proxy dynamically via
    // `WebviewBuilder::proxy_url(backend.daemon_proxy_url())` in `browser.rs`, avoiding
    // global `http_proxy` environment variables that would affect `curl` or go stale.
    if !cfg!(debug_assertions) && !backend.is_daemon_active() {
        // Standalone / AppImage release mode: check GitHub Releases silently in the background.
        std::thread::spawn(|| {
            let _ =
                tst_daemon::updater::check_and_apply_standalone_update(env!("CARGO_PKG_VERSION"));
        });
    }

    #[cfg(debug_assertions)]
    let builder = tauri::Builder::default().invoke_handler(tauri::generate_handler![
        window_start_dragging,
        window_minimize,
        window_toggle_maximize,
        window_close,
        get_app_info,
        check_for_updates,
        get_backend_mode,
        get_snapshot,
        get_element_catalog,
        get_delay_choices,
        get_blocklist_presets,
        get_installed_apps,
        request_delay,
        block_web,
        unblock_web,
        add_user_rule,
        delete_user_rule,
        block_app,
        unblock_app,
        enable_element,
        disable_element,
        set_remote_cosmetics,
        set_firewall_lockdown,
        create_list,
        rename_list,
        delete_list,
        assign_to_list,
        unassign_facet,
        request_list_delay,
        request_window,
        request_quota,
        tick_usage,
        import_blocklist_text,
        import_blocklist_url,
        remove_imported_list,
        add_history,
        clear_history,
        add_bookmark,
        remove_bookmark,
        clear_downloads,
        open_downloads_folder,
        save_tabs,
        browser_tab_open,
        browser_tab_show,
        browser_tab_close,
        browser_resize,
        browser_hide,
        browser_nav_action,
        browser_set_zoom,
        browser_find,
        browser_set_mobile_mode,
        dev_set_system_daemon,
        dev_fast_forward_pending,
        dev_reset_state,
    ]);

    #[cfg(not(debug_assertions))]
    let builder = tauri::Builder::default().invoke_handler(tauri::generate_handler![
        window_start_dragging,
        window_minimize,
        window_toggle_maximize,
        window_close,
        get_app_info,
        check_for_updates,
        get_backend_mode,
        get_snapshot,
        get_element_catalog,
        get_delay_choices,
        get_blocklist_presets,
        get_installed_apps,
        request_delay,
        block_web,
        unblock_web,
        add_user_rule,
        delete_user_rule,
        block_app,
        unblock_app,
        enable_element,
        disable_element,
        set_remote_cosmetics,
        set_firewall_lockdown,
        create_list,
        rename_list,
        delete_list,
        assign_to_list,
        unassign_facet,
        request_list_delay,
        request_window,
        request_quota,
        tick_usage,
        import_blocklist_text,
        import_blocklist_url,
        remove_imported_list,
        add_history,
        clear_history,
        add_bookmark,
        remove_bookmark,
        clear_downloads,
        open_downloads_folder,
        save_tabs,
        browser_tab_open,
        browser_tab_show,
        browser_tab_close,
        browser_resize,
        browser_hide,
        browser_nav_action,
        browser_set_zoom,
        browser_find,
        browser_set_mobile_mode,
    ]);

    builder
        .manage(AppState {
            backend,
            tabs: TabRegistry::new(),
        })
        .setup(|app| {
            // Using WebviewWindowBuilder (instead of WindowBuilder + add_child) locks the
            // primary UI webview to exact (0, 0, 1.0, 1.0) bounds in tauri-runtime-wry so
            // Wayland fractional scaling never leaves a grey margin on bottom/right.
            let title = if cfg!(debug_assertions) {
                "TSTFAASAOPWSW [DEV]"
            } else {
                "TSTFAASAOPWSW"
            };
            let mut win_builder = WebviewWindowBuilder::new(
                app,
                MAIN_WINDOW_LABEL,
                WebviewUrl::App("index.html".into()),
            )
            .title(title)
            .decorations(false)
            .inner_size(1220.0, 780.0)
            .min_inner_size(640.0, 480.0);
            if let Some(dev_dir) = dev_webkit_data_dir() {
                win_builder = win_builder.data_directory(dev_dir);
            }
            let _main = win_builder.build()?;

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
