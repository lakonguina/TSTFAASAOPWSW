mod backend;
mod browser;
mod cosmetics;

use std::env;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{
    window::WindowBuilder, AppHandle, LogicalPosition, LogicalSize, State, WebviewBuilder,
    WebviewUrl, WindowEvent,
};
use tst_core::{
    element_catalog, ElementRule, Snapshot, Window as ScheduleWindow, DELAY_CHOICES_MINUTES,
};
use tst_daemon::protocol::Request;

use crate::backend::CoreBackend;
use crate::browser::{
    hide_browser, nav_action, open_or_navigate, resize_browser, BrowserRect, MAIN_WINDOW_LABEL,
};

pub struct AppState {
    pub backend: Arc<CoreBackend>,
}

fn default_state_path() -> PathBuf {
    if let Ok(p) = env::var("TST_STATE_PATH") {
        return PathBuf::from(p);
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join(".local/share/tstfaasaopwsw/state.json");
    }
    PathBuf::from("tst_state.json")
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
fn get_delay_choices() -> Vec<i64> {
    DELAY_CHOICES_MINUTES.to_vec()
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
fn create_list(state: State<'_, AppState>, name: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::CreateList {
        name,
        source_url: None,
    })
}

#[tauri::command]
fn delete_list(state: State<'_, AppState>, list_id: String) -> Result<Snapshot, String> {
    state.backend.snapshot_from(Request::DeleteList { list_id })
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
fn remove_imported_list(state: State<'_, AppState>, list_id: String) -> Result<Snapshot, String> {
    state
        .backend
        .snapshot_from(Request::RemoveImportedList { list_id })
}

#[tauri::command]
fn browser_open(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
    rect: BrowserRect,
) -> Result<bool, String> {
    open_or_navigate(&app, Arc::clone(&state.backend), &url, rect)
}

#[tauri::command]
fn browser_resize(app: AppHandle, rect: BrowserRect) -> Result<(), String> {
    resize_browser(&app, rect)
}

#[tauri::command]
fn browser_hide(app: AppHandle) -> Result<(), String> {
    hide_browser(&app)
}

#[tauri::command]
fn browser_nav_action(app: AppHandle, action: String) -> Result<(), String> {
    nav_action(&app, &action)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let backend = Arc::new(CoreBackend::new(default_state_path()));

    tauri::Builder::default()
        .manage(AppState { backend })
        .setup(|app| {
            let init_w = 1280.0;
            let init_h = 820.0;
            let window = WindowBuilder::new(app, MAIN_WINDOW_LABEL)
                .title("TSTFAASAOPWSW")
                .inner_size(init_w, init_h)
                .build()?;

            let ui_builder = WebviewBuilder::new("ui", WebviewUrl::App("index.html".into()));
            let ui_webview = window.add_child(
                ui_builder,
                LogicalPosition::new(0.0, 0.0),
                LogicalSize::new(init_w, init_h),
            )?;

            let ui_for_resize = ui_webview.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::Resized(size) = event {
                    let scale = ui_for_resize.window().scale_factor().unwrap_or(1.0);
                    let lw = size.width as f64 / scale;
                    let lh = size.height as f64 / scale;
                    let _ = ui_for_resize.set_size(LogicalSize::new(lw, lh));
                }
            });

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_backend_mode,
            get_snapshot,
            get_element_catalog,
            get_delay_choices,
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
            create_list,
            delete_list,
            request_list_delay,
            request_window,
            request_quota,
            import_blocklist_text,
            remove_imported_list,
            browser_open,
            browser_resize,
            browser_hide,
            browser_nav_action,
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
