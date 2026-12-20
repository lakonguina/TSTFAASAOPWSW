//! Embedded browser controller built on Tauri v2 child webviews (`Window::add_child`).
//!
//! - Intercepts top-level navigations with `on_navigation` against `CoreBackend`.
//! - Injects active cosmetic CSS/JS rules at `document_start` via `initialization_script`.

use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewBuilder, WebviewUrl,
};
use tst_daemon::protocol::Request;

use crate::backend::CoreBackend;
use crate::cosmetics::build_injection_script;

pub const BROWSER_LABEL: &str = "browser-view";
pub const MAIN_WINDOW_LABEL: &str = "main";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct BrowserRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlockedNavPayload {
    pub url: String,
}

pub fn open_or_navigate(
    app: &AppHandle,
    backend: Arc<CoreBackend>,
    url_str: &str,
    rect: BrowserRect,
) -> Result<bool, String> {
    let parsed = url::Url::parse(url_str).map_err(|e| format!("invalid URL: {e}"))?;
    let blocked = backend.check_url(parsed.as_str())?;

    if blocked {
        hide_browser(app)?;
        let _ = app.emit(
            "browser:blocked",
            BlockedNavPayload {
                url: parsed.to_string(),
            },
        );
        return Ok(false);
    }

    let snap = backend.snapshot_from(Request::GetSnapshot)?;
    let init_script = build_injection_script(
        app,
        &snap.effective_enabled_elements,
        snap.remote_cosmetics_enabled,
    );

    // Recreate child webview so fresh initialization_script rules apply cleanly on navigation.
    if let Some(existing) = app.get_webview(BROWSER_LABEL) {
        let _ = existing.close();
    }

    let window = app
        .get_window(MAIN_WINDOW_LABEL)
        .ok_or_else(|| "main window not found".to_string())?;

    let nav_backend = Arc::clone(&backend);
    let nav_app = app.clone();

    let builder = WebviewBuilder::new(BROWSER_LABEL, WebviewUrl::External(parsed))
        .initialization_script(&init_script)
        .on_navigation(move |target_url| {
            let url_s = target_url.as_str().to_string();
            let is_blocked = nav_backend.check_url(&url_s).unwrap_or(false);

            if is_blocked {
                let _ = nav_app.emit("browser:blocked", BlockedNavPayload { url: url_s });
                if let Some(wv) = nav_app.get_webview(BROWSER_LABEL) {
                    let _ = wv.hide();
                }
                false
            } else {
                let _ = nav_app.emit("browser:url", url_s);
                true
            }
        });

    let _webview = window
        .add_child(
            builder,
            LogicalPosition::new(rect.x, rect.y),
            LogicalSize::new(rect.width.max(100.0), rect.height.max(100.0)),
        )
        .map_err(|e| format!("failed to add child browser webview: {e}"))?;

    Ok(true)
}

pub fn resize_browser(app: &AppHandle, rect: BrowserRect) -> Result<(), String> {
    if let Some(wv) = app.get_webview(BROWSER_LABEL) {
        let _ = wv.show();
        wv.set_position(LogicalPosition::new(rect.x, rect.y))
            .map_err(|e| e.to_string())?;
        wv.set_size(LogicalSize::new(
            rect.width.max(100.0),
            rect.height.max(100.0),
        ))
        .map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn hide_browser(app: &AppHandle) -> Result<(), String> {
    if let Some(wv) = app.get_webview(BROWSER_LABEL) {
        wv.hide().map_err(|e| e.to_string())?;
    }
    Ok(())
}

pub fn nav_action(app: &AppHandle, action: &str) -> Result<(), String> {
    let Some(wv) = app.get_webview(BROWSER_LABEL) else {
        return Ok(());
    };
    let js = match action {
        "back" => "history.back()",
        "forward" => "history.forward()",
        "reload" => "location.reload()",
        _ => return Ok(()),
    };
    wv.eval(js).map_err(|e| e.to_string())
}
