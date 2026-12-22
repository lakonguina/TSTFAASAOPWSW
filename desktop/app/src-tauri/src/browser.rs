//! Multi-tab embedded browser controller built on Tauri v2 child webviews.
//!
//! Each open browser tab owns a dedicated child webview (`tab-<id>`) so switching tabs
//! is instantaneous without reloading pages. Top-level navigations and SPA `pushState`
//! transitions are checked via `CoreBackend::check_url`, `target="_blank"` / `window.open`
//! links open in a new tab, downloads are saved into `~/Downloads` and recorded in core
//! state, and active cosmetic CSS/JS rules are injected at `document_start`.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::env;
use std::fs;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::webview::{DownloadEvent, NewWindowResponse};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, Rect, WebviewBuilder, WebviewUrl,
};
use tst_daemon::protocol::Request;

use crate::backend::CoreBackend;
use crate::cosmetics::build_injection_script;

pub const MAIN_WINDOW_LABEL: &str = "main";
const SPA_CHECK_HOST: &str = "tst-spa-check.invalid";
const MOBILE_USER_AGENT: &str =
    "Mozilla/5.0 (Android 14; Mobile; rv:128.0) Gecko/128.0 Firefox/128.0";

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub struct BrowserRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlockedNavPayload {
    pub tab_id: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TabUrlPayload {
    pub tab_id: String,
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct TabTitlePayload {
    pub tab_id: String,
    pub title: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct NewTabPayload {
    pub url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DownloadPayload {
    pub url: String,
    pub name: String,
}

pub fn downloads_dir() -> PathBuf {
    if let Ok(dir) = env::var("XDG_DOWNLOAD_DIR") {
        if !dir.trim().is_empty() {
            return PathBuf::from(dir);
        }
    }
    if let Ok(home) = env::var("HOME") {
        return PathBuf::from(home).join("Downloads");
    }
    PathBuf::from("/tmp")
}

/// Separate WebKitGTK profile directory in debug builds (Chrome Stable vs Canary style)
/// so running `cargo tauri dev` alongside the installed app never collides on SQLite locks.
pub fn dev_webkit_data_dir() -> Option<PathBuf> {
    if !cfg!(debug_assertions) {
        return None;
    }
    let base = env::var("HOME")
        .map(|h| PathBuf::from(h).join(".local/share/tstfaasaopwsw/webkit-dev"))
        .unwrap_or_else(|_| PathBuf::from("/tmp/tstfaasaopwsw-webkit-dev"));
    let _ = fs::create_dir_all(&base);
    Some(base)
}

fn evaluate_and_notify_url(
    backend: &CoreBackend,
    app: &AppHandle,
    tab_id: &str,
    label: &str,
    url_s: String,
) -> bool {
    let is_blocked = backend.check_url(&url_s).unwrap_or(false);
    if is_blocked {
        let _ = app.emit(
            "browser:blocked",
            BlockedNavPayload {
                tab_id: tab_id.to_string(),
                url: url_s,
            },
        );
        if let Some(wv) = app.get_webview(label) {
            let _ = wv.hide();
        }
        false
    } else {
        let _ = backend.dispatch(Request::AddHistory { url: url_s.clone() });
        let _ = app.emit(
            "browser:url",
            TabUrlPayload {
                tab_id: tab_id.to_string(),
                url: url_s,
            },
        );
        true
    }
}

/// Tracks open browser tab webview labels, mobile-UA overrides, and which tab is visible.
#[derive(Default)]
pub struct TabRegistry {
    open_labels: Mutex<HashSet<String>>,
    mobile_tabs: Mutex<HashMap<String, bool>>,
    active_label: Mutex<Option<String>>,
}

impl TabRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    fn label_for(tab_id: &str) -> String {
        format!("tab-{tab_id}")
    }

    pub fn set_mobile_mode(&self, tab_id: &str, mobile: bool) {
        if let Ok(mut map) = self.mobile_tabs.lock() {
            if mobile {
                map.insert(tab_id.to_string(), true);
            } else {
                map.remove(tab_id);
            }
        }
    }

    fn is_mobile_mode(&self, tab_id: &str) -> bool {
        self.mobile_tabs
            .lock()
            .ok()
            .and_then(|m| m.get(tab_id).copied())
            .unwrap_or(false)
    }

    fn hide_all_except(&self, app: &AppHandle, keep_label: Option<&str>) {
        let labels: Vec<String> = self
            .open_labels
            .lock()
            .map(|s| s.iter().cloned().collect())
            .unwrap_or_default();
        for label in labels {
            if keep_label == Some(label.as_str()) {
                continue;
            }
            if let Some(wv) = app.get_webview(&label) {
                let _ = wv.hide();
            }
        }
    }

    pub fn open_or_navigate(
        &self,
        app: &AppHandle,
        backend: Arc<CoreBackend>,
        tab_id: &str,
        url_str: &str,
        rect: BrowserRect,
    ) -> Result<bool, String> {
        let parsed = url::Url::parse(url_str).map_err(|e| format!("invalid URL: {e}"))?;
        let label = Self::label_for(tab_id);

        let blocked = backend.check_url(parsed.as_str())?;
        if blocked {
            self.hide_all(app)?;
            let _ = app.emit(
                "browser:blocked",
                BlockedNavPayload {
                    tab_id: tab_id.to_string(),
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

        // Recreate this tab's webview so updated cosmetic rules or UA mode apply cleanly.
        if let Some(existing) = app.get_webview(&label) {
            let _ = existing.close();
        }
        self.hide_all_except(app, Some(&label));

        let window = app
            .get_window(MAIN_WINDOW_LABEL)
            .ok_or_else(|| "main window not found".to_string())?;

        let nav_backend = Arc::clone(&backend);
        let nav_app = app.clone();
        let nav_tab_id = tab_id.to_string();
        let nav_label = label.clone();

        let title_backend = Arc::clone(&backend);
        let title_app = app.clone();
        let title_tab_id = tab_id.to_string();
        let title_label = label.clone();

        let new_win_app = app.clone();

        let dl_backend = Arc::clone(&backend);
        let dl_app = app.clone();

        let mut builder = WebviewBuilder::new(&label, WebviewUrl::External(parsed))
            .initialization_script(&init_script)
            .on_document_title_changed(move |wv, title| {
                let trimmed = title.trim();
                if !trimmed.is_empty() && trimmed != "about:blank" {
                    let _ = title_app.emit(
                        "browser:title",
                        TabTitlePayload {
                            tab_id: title_tab_id.clone(),
                            title: trimmed.to_string(),
                        },
                    );
                }
                if let Ok(live_url) = wv.url() {
                    let scheme = live_url.scheme();
                    if (scheme == "http" || scheme == "https")
                        && live_url.host_str() != Some(SPA_CHECK_HOST)
                    {
                        let _ = evaluate_and_notify_url(
                            &title_backend,
                            &title_app,
                            &title_tab_id,
                            &title_label,
                            live_url.to_string(),
                        );
                    }
                }
            })
            .on_navigation(move |target_url| {
                let scheme = target_url.scheme();
                if scheme != "http" && scheme != "https" {
                    return true;
                }
                if target_url.host_str() == Some(SPA_CHECK_HOST) {
                    for (k, v) in target_url.query_pairs() {
                        if k == "u" && (v.starts_with("http://") || v.starts_with("https://")) {
                            let _ = evaluate_and_notify_url(
                                &nav_backend,
                                &nav_app,
                                &nav_tab_id,
                                &nav_label,
                                v.into_owned(),
                            );
                        }
                    }
                    return false;
                }
                evaluate_and_notify_url(
                    &nav_backend,
                    &nav_app,
                    &nav_tab_id,
                    &nav_label,
                    target_url.as_str().to_string(),
                )
            })
            .on_new_window(move |url, _features| {
                let scheme = url.scheme();
                if scheme == "http" || scheme == "https" {
                    let _ = new_win_app.emit(
                        "browser:new-tab",
                        NewTabPayload {
                            url: url.to_string(),
                        },
                    );
                }
                NewWindowResponse::Deny
            })
            .on_download(move |_wv, event| match event {
                DownloadEvent::Requested { url, destination } => {
                    let dir = downloads_dir();
                    let _ = fs::create_dir_all(&dir);
                    let file_name = destination
                        .file_name()
                        .and_then(|s| s.to_str())
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .or_else(|| {
                            url.path_segments()
                                .and_then(|mut segs| segs.next_back())
                                .filter(|s| !s.is_empty())
                                .map(str::to_string)
                        })
                        .unwrap_or_else(|| "download".to_string());
                    *destination = dir.join(&file_name);
                    let url_s = url.to_string();
                    let _ = dl_backend.dispatch(Request::AddDownload {
                        url: url_s.clone(),
                        name: file_name.clone(),
                    });
                    let _ = dl_app.emit(
                        "browser:download",
                        DownloadPayload {
                            url: url_s,
                            name: file_name,
                        },
                    );
                    true
                }
                DownloadEvent::Finished { .. } => true,
                _ => true,
            });

        if self.is_mobile_mode(tab_id) {
            builder = builder.user_agent(MOBILE_USER_AGENT);
        }
        if let Some(dev_dir) = dev_webkit_data_dir() {
            builder = builder.data_directory(dev_dir);
        }

        // Route the tab through the daemon's root-exempt proxy explicitly (WebKitGTK custom
        // proxy mode). Relying on the process `http_proxy` env alone fails on Linux when no
        // glib-networking GProxyResolver is active: the webview then resolves DNS directly and
        // hits the daemon's sinkhole (NXDOMAIN) even for feed-only controlled sites it should open.
        if let Some(proxy) = backend.daemon_proxy_url() {
            if let Ok(proxy_url) = url::Url::parse(&proxy) {
                builder = builder.proxy_url(proxy_url);
            }
        }

        let _webview = window
            .add_child(
                builder,
                LogicalPosition::new(rect.x, rect.y),
                LogicalSize::new(rect.width.max(100.0), rect.height.max(100.0)),
            )
            .map_err(|e| format!("failed to add child browser webview: {e}"))?;

        if let Ok(mut set) = self.open_labels.lock() {
            set.insert(label.clone());
        }
        if let Ok(mut active) = self.active_label.lock() {
            *active = Some(label);
        }

        Ok(true)
    }

    pub fn show_tab(
        &self,
        app: &AppHandle,
        tab_id: &str,
        rect: BrowserRect,
    ) -> Result<bool, String> {
        let label = Self::label_for(tab_id);
        self.hide_all_except(app, Some(&label));

        let Some(wv) = app.get_webview(&label) else {
            if let Ok(mut active) = self.active_label.lock() {
                *active = None;
            }
            return Ok(false);
        };

        wv.set_bounds(Rect {
            position: LogicalPosition::new(rect.x, rect.y).into(),
            size: LogicalSize::new(rect.width.max(100.0), rect.height.max(100.0)).into(),
        })
        .map_err(|e| e.to_string())?;
        wv.show().map_err(|e| e.to_string())?;

        if let Ok(mut active) = self.active_label.lock() {
            *active = Some(label);
        }
        Ok(true)
    }

    pub fn close_tab(&self, app: &AppHandle, tab_id: &str) -> Result<(), String> {
        let label = Self::label_for(tab_id);
        if let Some(wv) = app.get_webview(&label) {
            let _ = wv.close();
        }
        if let Ok(mut set) = self.open_labels.lock() {
            set.remove(&label);
        }
        if let Ok(mut map) = self.mobile_tabs.lock() {
            map.remove(tab_id);
        }
        if let Ok(mut active) = self.active_label.lock() {
            if active.as_deref() == Some(label.as_str()) {
                *active = None;
            }
        }
        Ok(())
    }

    pub fn resize_active(&self, app: &AppHandle, rect: BrowserRect) -> Result<(), String> {
        let current = self.active_label.lock().ok().and_then(|g| g.clone());
        if let Some(label) = current {
            if let Some(wv) = app.get_webview(&label) {
                wv.set_bounds(Rect {
                    position: LogicalPosition::new(rect.x, rect.y).into(),
                    size: LogicalSize::new(rect.width.max(100.0), rect.height.max(100.0)).into(),
                })
                .map_err(|e| e.to_string())?;
                let _ = wv.show();
            }
        }
        Ok(())
    }

    pub fn hide_all(&self, app: &AppHandle) -> Result<(), String> {
        self.hide_all_except(app, None);
        Ok(())
    }

    pub fn nav_action(&self, app: &AppHandle, tab_id: &str, action: &str) -> Result<(), String> {
        let label = Self::label_for(tab_id);
        let Some(wv) = app.get_webview(&label) else {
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

    pub fn set_zoom(&self, app: &AppHandle, tab_id: &str, factor: f64) -> Result<(), String> {
        let label = Self::label_for(tab_id);
        let Some(wv) = app.get_webview(&label) else {
            return Ok(());
        };
        wv.set_zoom(factor.clamp(0.5, 2.5))
            .map_err(|e| e.to_string())
    }

    pub fn find_in_page(
        &self,
        app: &AppHandle,
        tab_id: &str,
        query: &str,
        backwards: bool,
    ) -> Result<(), String> {
        let label = Self::label_for(tab_id);
        let Some(wv) = app.get_webview(&label) else {
            return Ok(());
        };
        let q = serde_json::to_string(query).map_err(|e| e.to_string())?;
        let dir = if backwards { "true" } else { "false" };
        let js = format!("window.find({q}, false, {dir}, true, false, false, false);");
        wv.eval(&js).map_err(|e| e.to_string())
    }
}
