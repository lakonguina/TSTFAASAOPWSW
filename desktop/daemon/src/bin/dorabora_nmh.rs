//! Chrome Native Messaging Host bridging the Dorabora Manifest V3 extension
//! to `dorabora_daemon` over its local Unix domain socket, plus user-session
//! Linux desktop helpers (XDG `.desktop` icons, GNOME Wayland Focus Bridge,
//! default-browser check, and RFC 8252 loopback OAuth callback listener).

use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use dorabora_daemon::apps::{discover_installed_apps, InstalledApp};
use dorabora_daemon::updater::installed_deb_version;
use serde_json::{json, Value};

const MAX_NATIVE_MSG_BYTES: usize = 1024 * 1024; // 1 MiB Chrome Native Messaging limit
const MAX_SINGLE_ICON_BYTES: u64 = 24 * 1024; // 24 KiB per icon
const MAX_TOTAL_ICON_BYTES: usize = 650 * 1024; // stay safely under 1 MiB stdout frame
const MAX_OAUTH_BODY_BYTES: usize = 64 * 1024;
const SOCKET_TIMEOUT: Duration = Duration::from_secs(15);
const OAUTH_TIMEOUT: Duration = Duration::from_secs(180);
const GNOME_EXT_UUID: &str = "dorabora-focus-bridge@dorabora.app";
const AUTH_HOSTING_ORIGIN: &str = "https://dorabora.firebaseapp.com";
const WEB_HOSTING_ORIGIN: &str = "https://dorabora.web.app";

fn candidate_sockets() -> Vec<(PathBuf, &'static str)> {
    if let Ok(explicit) = env::var("DORABORA_SOCKET_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            return vec![(PathBuf::from(trimmed), "dev")];
        }
    }
    let mut out = vec![(PathBuf::from("/run/dorabora/daemon.sock"), "daemon")];
    if let Ok(runtime) = env::var("XDG_RUNTIME_DIR") {
        let trimmed = runtime.trim();
        if !trimmed.is_empty() {
            out.push((PathBuf::from(trimmed).join("dorabora.sock"), "local"));
        }
    }
    out
}

fn read_native_message<R: Read>(reader: &mut R) -> io::Result<Option<Vec<u8>>> {
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_le_bytes(len_buf) as usize;
    if len == 0 || len > MAX_NATIVE_MSG_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            format!("invalid native message length: {len}"),
        ));
    }
    let mut payload = vec![0u8; len];
    reader.read_exact(&mut payload)?;
    Ok(Some(payload))
}

fn write_native_message<W: Write>(writer: &mut W, payload: &[u8]) -> io::Result<()> {
    let len = u32::try_from(payload.len())
        .map_err(|_| io::Error::new(io::ErrorKind::InvalidInput, "message too large"))?;
    writer.write_all(&len.to_le_bytes())?;
    writer.write_all(payload)?;
    writer.flush()
}

fn send_json<W: Write>(writer: &mut W, val: &Value) -> io::Result<()> {
    let encoded = serde_json::to_vec(val)
        .unwrap_or_else(|_| br#"{"status":"error","message":"serialization failed"}"#.to_vec());
    write_native_message(writer, &encoded)
}

fn forward_to_daemon_with_mode(request_json: &str) -> (Value, &'static str) {
    let mut last_err = String::from("dorabora_daemon socket not found");
    for (path, mode) in candidate_sockets() {
        if !path.exists() {
            continue;
        }
        match UnixStream::connect(&path) {
            Ok(mut stream) => {
                let _ = stream.set_read_timeout(Some(SOCKET_TIMEOUT));
                let _ = stream.set_write_timeout(Some(SOCKET_TIMEOUT));
                let mut wire = request_json.trim().to_string();
                wire.push('\n');
                if let Err(e) = stream
                    .write_all(wire.as_bytes())
                    .and_then(|_| stream.flush())
                {
                    last_err = format!("daemon write failed: {e}");
                    continue;
                }
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                match reader.read_line(&mut line) {
                    Ok(0) => {
                        last_err = "daemon closed connection without response".to_string();
                    }
                    Ok(_) => match serde_json::from_str::<Value>(line.trim()) {
                        Ok(val) => return (val, mode),
                        Err(e) => {
                            return (
                                json!({
                                    "status": "error",
                                    "message": format!("invalid daemon JSON: {e}")
                                }),
                                mode,
                            );
                        }
                    },
                    Err(e) => {
                        last_err = format!("daemon read failed: {e}");
                    }
                }
            }
            Err(e) => {
                last_err = format!("cannot connect to {}: {e}", path.display());
            }
        }
    }
    (
        json!({
            "status": "error",
            "message": last_err
        }),
        "offline",
    )
}

fn base64_encode(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

fn sniff_icon_mime(path: &Path, buf: &[u8]) -> Option<&'static str> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "png" => return Some("image/png"),
        "svg" => return Some("image/svg+xml"),
        "webp" => return Some("image/webp"),
        "ico" => return Some("image/x-icon"),
        _ => {}
    }
    if buf.len() >= 8 && &buf[..4] == b"\x89PNG" {
        return Some("image/png");
    }
    if buf.len() >= 12 && &buf[..4] == b"RIFF" && &buf[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    let head = String::from_utf8_lossy(&buf[..buf.len().min(256)]);
    if head.trim_start().starts_with("<svg") || head.contains("<svg") {
        return Some("image/svg+xml");
    }
    None
}

fn encode_icon_data_url(icon_path: &str, used_budget: &mut usize) -> (Option<String>, bool) {
    if *used_budget >= MAX_TOTAL_ICON_BYTES {
        return (None, false);
    }
    let path = Path::new(icon_path);
    if !path.is_absolute() {
        return (None, false);
    }
    let Ok(meta) = fs::metadata(path) else {
        return (None, false);
    };
    if !meta.is_file() || meta.len() == 0 || meta.len() > MAX_SINGLE_ICON_BYTES {
        return (None, false);
    }
    let Ok(buf) = fs::read(path) else {
        return (None, false);
    };
    let Some(mime) = sniff_icon_mime(path, &buf) else {
        return (None, false);
    };
    let b64 = base64_encode(&buf);
    if *used_budget + b64.len() > MAX_TOTAL_ICON_BYTES {
        return (None, false);
    }
    *used_budget += b64.len();
    let is_symbolic = icon_path.ends_with("-symbolic.svg");
    (Some(format!("data:{mime};base64,{b64}")), is_symbolic)
}

fn handle_nmh_installed_apps() -> Value {
    let (daemon_resp, _) = forward_to_daemon_with_mode(r#"{"op":"get_desktop_meta"}"#);
    let mut merged: BTreeMap<String, InstalledApp> = BTreeMap::new();

    if let Some(arr) = daemon_resp.get("installed_apps").and_then(Value::as_array) {
        for item in arr {
            if let Ok(parsed) = serde_json::from_value::<InstalledApp>(item.clone()) {
                merged.insert(parsed.app_id.clone(), parsed);
            }
        }
    }
    for user_app in discover_installed_apps() {
        merged
            .entry(user_app.app_id.clone())
            .and_modify(|existing| {
                if existing.icon_path.is_none() && user_app.icon_path.is_some() {
                    existing.icon_path = user_app.icon_path.clone();
                }
            })
            .or_insert(user_app);
    }

    let mut apps_vec: Vec<InstalledApp> = merged.into_values().collect();
    apps_vec.sort_by(|a, b| {
        a.label
            .to_ascii_lowercase()
            .cmp(&b.label.to_ascii_lowercase())
    });

    let mut icon_budget = 0usize;
    let serialized: Vec<Value> = apps_vec
        .into_iter()
        .map(|app| {
            let (icon_url, icon_symbolic) = app
                .icon_path
                .as_deref()
                .map(|p| encode_icon_data_url(p, &mut icon_budget))
                .unwrap_or((None, false));
            json!({
                "app_id": app.app_id,
                "label": app.label,
                "icon_url": icon_url,
                "icon_symbolic": icon_symbolic,
            })
        })
        .collect();

    json!({
        "status": "installed_apps",
        "apps": serialized,
    })
}

fn user_home_dir() -> PathBuf {
    env::var("HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("/tmp"))
}

fn gnome_focus_file_path() -> PathBuf {
    let cache_root = env::var("XDG_CACHE_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home_dir().join(".cache"));
    cache_root.join("dorabora").join("active-window.json")
}

fn is_gnome_wayland() -> bool {
    let wayland = env::var("XDG_SESSION_TYPE")
        .map(|v| v.eq_ignore_ascii_case("wayland"))
        .unwrap_or(false);
    let gnome = env::var("XDG_CURRENT_DESKTOP")
        .map(|v| v.to_ascii_lowercase().contains("gnome"))
        .unwrap_or(false);
    wayland && gnome
}

fn gnome_extension_target_dir() -> PathBuf {
    let data_home = env::var("XDG_DATA_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| user_home_dir().join(".local/share"));
    data_home
        .join("gnome-shell")
        .join("extensions")
        .join(GNOME_EXT_UUID)
}

fn find_gnome_extension_source_dir() -> Option<PathBuf> {
    let mut candidates = vec![
        PathBuf::from("/usr/share/dorabora/gnome-focus-extension"),
        PathBuf::from("/opt/Dorabora/resources/gnome-focus-extension"),
    ];
    if let Ok(exe) = env::current_exe() {
        if let Some(root) = exe
            .parent()
            .and_then(|p| p.parent())
            .and_then(|p| p.parent())
        {
            candidates.push(root.join("desktop/packaging/gnome-focus-extension"));
        }
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("metadata.json").is_file() && dir.join("extension.js").is_file())
}

fn run_cmd_stdout(bin: &str, args: &[&str]) -> Option<String> {
    let out = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).to_string())
}

fn query_desktop_focus_status() -> (bool, bool) {
    if !is_gnome_wayland() {
        return (true, false);
    }
    let target = gnome_extension_target_dir();
    let installed = target.join("metadata.json").is_file() && target.join("extension.js").is_file();
    if !installed {
        return (false, false);
    }
    let enabled_in_settings = run_cmd_stdout(
        "gsettings",
        &["get", "org.gnome.shell", "enabled-extensions"],
    )
    .map(|s| s.contains(GNOME_EXT_UUID))
    .unwrap_or(false);
    let mut active_now = run_cmd_stdout("gnome-extensions", &["info", GNOME_EXT_UUID])
        .map(|s| {
            let up = s.to_ascii_uppercase();
            up.contains("STATE: ENABLED") || up.contains("STATE: ACTIVE")
        })
        .unwrap_or(false);
    if !active_now && enabled_in_settings {
        if let Ok(meta) = fs::metadata(gnome_focus_file_path()) {
            if let Ok(mtime) = meta.modified() {
                if mtime
                    .elapsed()
                    .map(|d| d < Duration::from_secs(86_400))
                    .unwrap_or(false)
                {
                    active_now = true;
                }
            }
        }
    }
    let granted = installed && (enabled_in_settings || active_now);
    let needs_relogin = granted && !active_now;
    (granted, needs_relogin)
}

fn enable_desktop_focus() -> Result<(bool, bool), String> {
    if !is_gnome_wayland() {
        return Ok((true, false));
    }
    let src = find_gnome_extension_source_dir()
        .ok_or_else(|| "GNOME focus extension assets not found".to_string())?;
    let dst = gnome_extension_target_dir();
    fs::create_dir_all(&dst).map_err(|e| format!("failed to create extension dir: {e}"))?;
    for file in ["metadata.json", "extension.js"] {
        fs::copy(src.join(file), dst.join(file))
            .map_err(|e| format!("failed to copy {file}: {e}"))?;
    }
    let _ = Command::new("gnome-extensions")
        .args(["enable", GNOME_EXT_UUID])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    if let Some(cur) = run_cmd_stdout(
        "gsettings",
        &["get", "org.gnome.shell", "enabled-extensions"],
    ) {
        if !cur.contains(GNOME_EXT_UUID) {
            let trimmed = cur.trim();
            let next = if trimmed.starts_with("@as") || trimmed == "[]" {
                format!("['{GNOME_EXT_UUID}']")
            } else if let Some(prefix) = trimmed.strip_suffix(']') {
                format!("{prefix}, '{GNOME_EXT_UUID}']")
            } else {
                String::new()
            };
            if !next.is_empty() {
                let _ = Command::new("gsettings")
                    .args(["set", "org.gnome.shell", "enabled-extensions", &next])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
    }
    Ok(query_desktop_focus_status())
}

fn is_default_browser() -> bool {
    run_cmd_stdout("xdg-settings", &["get", "default-web-browser"])
        .map(|s| s.to_ascii_lowercase().contains("dorabora"))
        .unwrap_or(false)
}

fn set_default_browser() -> bool {
    let _ = Command::new("xdg-settings")
        .args(["set", "default-web-browser", "dorabora.desktop"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
    is_default_browser()
}

fn random_hex_nonce() -> String {
    let mut buf = [0u8; 16];
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        let _ = f.read_exact(&mut buf);
    } else {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        buf.copy_from_slice(&nanos.to_le_bytes());
    }
    let mut out = String::with_capacity(32);
    for b in buf {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

fn constant_time_eq(a: &str, b: &str) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.bytes().zip(b.bytes()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn url_encode_component(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len() + 16);
    for b in raw.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

fn handle_oauth_listen<W: Write>(writer: &mut W) -> io::Result<()> {
    let listener = match TcpListener::bind("127.0.0.1:0") {
        Ok(l) => l,
        Err(e) => {
            return send_json(
                writer,
                &json!({ "status": "error", "message": format!("bind loopback failed: {e}") }),
            );
        }
    };
    let port = listener.local_addr().map(|a| a.port()).unwrap_or(0);
    let _ = listener.set_nonblocking(true);
    let state_nonce = random_hex_nonce();
    let callback_url = format!("http://127.0.0.1:{port}/callback");
    let auth_url = format!(
        "{AUTH_HOSTING_ORIGIN}/auth.html?callback={}&state={}&auto=1",
        url_encode_component(&callback_url),
        url_encode_component(&state_nonce),
    );

    send_json(
        writer,
        &json!({
            "status": "oauth_listening",
            "auth_url": auth_url,
        }),
    )?;

    let deadline = Instant::now() + OAUTH_TIMEOUT;
    while Instant::now() < deadline {
        match listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));

                let mut reader = BufReader::new(match stream.try_clone() {
                    Ok(s) => s,
                    Err(_) => continue,
                });
                let mut req_line = String::new();
                if reader.read_line(&mut req_line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut parts = req_line.split_whitespace();
                let method = parts.next().unwrap_or("");
                let path = parts.next().unwrap_or("");

                let mut origin = String::new();
                let mut content_len = 0usize;
                loop {
                    let mut hdr = String::new();
                    if reader.read_line(&mut hdr).unwrap_or(0) == 0 || hdr == "\r\n" || hdr == "\n"
                    {
                        break;
                    }
                    if let Some((k, v)) = hdr.split_once(':') {
                        let kl = k.trim().to_ascii_lowercase();
                        let vt = v.trim();
                        if kl == "origin" {
                            origin = vt.to_string();
                        } else if kl == "content-length" {
                            content_len = vt.parse::<usize>().unwrap_or(0);
                        }
                    }
                }

                let allowed_origin = origin == AUTH_HOSTING_ORIGIN || origin == WEB_HOSTING_ORIGIN;
                let cors_origin = if allowed_origin {
                    origin.as_str()
                } else {
                    AUTH_HOSTING_ORIGIN
                };
                let cors_headers = format!(
                    "Access-Control-Allow-Origin: {cors_origin}\r\n\
                     Access-Control-Allow-Methods: POST, OPTIONS\r\n\
                     Access-Control-Allow-Headers: content-type\r\n\
                     Access-Control-Allow-Private-Network: true\r\n\
                     Connection: close\r\n"
                );

                if method == "OPTIONS" {
                    let resp = format!("HTTP/1.1 204 No Content\r\n{cors_headers}\r\n");
                    let _ = stream.write_all(resp.as_bytes());
                    continue;
                }
                if method != "POST" || path != "/callback" {
                    let _ =
                        stream.write_all(b"HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
                    continue;
                }
                if !allowed_origin {
                    let _ = stream.write_all(
                        b"HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\nforbidden_origin",
                    );
                    continue;
                }
                if content_len == 0 || content_len > MAX_OAUTH_BODY_BYTES {
                    let resp = format!(
                        "HTTP/1.1 413 Payload Too Large\r\n{cors_headers}\r\npayload_too_large"
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    continue;
                }

                let mut body_buf = vec![0u8; content_len];
                if reader.read_exact(&mut body_buf).is_err() {
                    continue;
                }
                let Ok(parsed) = serde_json::from_slice::<Value>(&body_buf) else {
                    let resp =
                        format!("HTTP/1.1 400 Bad Request\r\n{cors_headers}\r\ninvalid_json");
                    let _ = stream.write_all(resp.as_bytes());
                    continue;
                };
                let recv_state = parsed.get("state").and_then(Value::as_str).unwrap_or("");
                let uid = parsed.get("uid").and_then(Value::as_str).unwrap_or("");
                let refresh = parsed
                    .get("refreshToken")
                    .and_then(Value::as_str)
                    .unwrap_or("");
                if !constant_time_eq(recv_state, &state_nonce)
                    || uid.is_empty()
                    || refresh.is_empty()
                {
                    let resp =
                        format!("HTTP/1.1 400 Bad Request\r\n{cors_headers}\r\ninvalid_state");
                    let _ = stream.write_all(resp.as_bytes());
                    continue;
                }

                let ok_body = r#"{"ok":true}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n{cors_headers}\r\n{ok_body}",
                    ok_body.len()
                );
                let _ = stream.write_all(resp.as_bytes());
                let _ = stream.flush();

                return send_json(
                    writer,
                    &json!({
                        "status": "oauth_complete",
                        "uid": uid,
                        "email": parsed.get("email").and_then(Value::as_str).unwrap_or(""),
                        "refreshToken": refresh,
                        "idToken": parsed.get("idToken").and_then(Value::as_str).unwrap_or(""),
                    }),
                );
            }
            Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(80));
            }
            Err(_) => {
                std::thread::sleep(Duration::from_millis(80));
            }
        }
    }

    send_json(
        writer,
        &json!({
            "status": "error",
            "message": "Google Sign-In timed out"
        }),
    )
}

fn handle_nmh_command<W: Write>(cmd: &str, writer: &mut W) -> io::Result<()> {
    match cmd {
        "nmh_host_info" => {
            let (meta, mode) = forward_to_daemon_with_mode(r#"{"op":"get_desktop_meta"}"#);
            let is_dev = mode == "dev"
                || env::var("DORABORA_DEV_SANDBOX")
                    .map(|v| v == "1")
                    .unwrap_or(false);
            let core_ver = meta
                .get("core_version")
                .and_then(Value::as_str)
                .unwrap_or(env!("CARGO_PKG_VERSION"));
            let app_ver = installed_deb_version(env!("CARGO_PKG_VERSION"));
            let (granted, needs_relogin) = query_desktop_focus_status();
            let summary = match mode {
                "daemon" => {
                    "Systemd dorabora_daemon active · nftables DNS filter + app blocker enforced."
                }
                "dev" => "Local DEV sandbox active · isolated dev-state.json (max 30s delay).",
                "local" => "Local user daemon active · install .deb package for root DNS firewall.",
                _ => "dorabora_daemon offline.",
            };
            send_json(
                writer,
                &json!({
                    "status": "host_info",
                    "platform": "desktop",
                    "inlineWebview": false,
                    "appVersion": app_ver,
                    "coreVersion": core_ver,
                    "isDev": is_dev,
                    "devSystemDaemon": false,
                    "enforcementActive": mode == "daemon" || is_dev,
                    "enforcementSummary": summary,
                    "chromeExtension": true,
                    "hostname": run_cmd_stdout("hostname", &[]).map(|s| s.trim().to_string()).unwrap_or_else(|| "linux-pc".into()),
                    "osVersion": run_cmd_stdout("uname", &["-sr"]).map(|s| s.trim().to_string()).unwrap_or_else(|| "Linux".into()),
                    "focusFilePath": gnome_focus_file_path().to_string_lossy(),
                    "desktopFocusGranted": granted,
                    "desktopFocusNeedsRelogin": needs_relogin,
                    "isDefaultBrowser": is_default_browser(),
                    "defaultCloudApiUrl": dorabora_core::cloud::DEFAULT_CLOUD_API_URL,
                    "requiredTermsVersion": dorabora_core::cloud::REQUIRED_TERMS_VERSION,
                }),
            )
        }
        "nmh_installed_apps" => send_json(writer, &handle_nmh_installed_apps()),
        "nmh_desktop_focus_status" => {
            let (granted, needs_relogin) = query_desktop_focus_status();
            send_json(
                writer,
                &json!({
                    "status": "focus_status",
                    "desktopFocusGranted": granted,
                    "desktopFocusNeedsRelogin": needs_relogin,
                    "focusFilePath": gnome_focus_file_path().to_string_lossy(),
                    "isDefaultBrowser": is_default_browser(),
                }),
            )
        }
        "nmh_enable_desktop_focus" => match enable_desktop_focus() {
            Ok((granted, needs_relogin)) => send_json(
                writer,
                &json!({
                    "status": "focus_status",
                    "desktopFocusGranted": granted,
                    "desktopFocusNeedsRelogin": needs_relogin,
                    "focusFilePath": gnome_focus_file_path().to_string_lossy(),
                    "isDefaultBrowser": is_default_browser(),
                }),
            ),
            Err(msg) => send_json(writer, &json!({ "status": "error", "message": msg })),
        },
        "nmh_set_default_browser" => send_json(
            writer,
            &json!({
                "status": "default_browser",
                "isDefaultBrowser": set_default_browser(),
            }),
        ),
        "nmh_oauth_listen" => handle_oauth_listen(writer),
        _ => send_json(
            writer,
            &json!({
                "status": "error",
                "message": format!("unknown nmh_op: {cmd}")
            }),
        ),
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut reader = stdin.lock();
    let mut writer = stdout.lock();

    while let Ok(Some(raw)) = read_native_message(&mut reader) {
        let Ok(text) = std::str::from_utf8(&raw) else {
            if send_json(
                &mut writer,
                &json!({ "status": "error", "message": "request was not valid UTF-8" }),
            )
            .is_err()
            {
                break;
            }
            continue;
        };

        if let Ok(parsed) = serde_json::from_str::<Value>(text) {
            if let Some(nmh_op) = parsed.get("nmh_op").and_then(Value::as_str) {
                if handle_nmh_command(nmh_op, &mut writer).is_err() {
                    break;
                }
                continue;
            }
        }

        let (reply, _) = forward_to_daemon_with_mode(text);
        if send_json(&mut writer, &reply).is_err() {
            break;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn roundtrips_native_messaging_frame() {
        let mut buf = Vec::new();
        let body = br#"{"op":"ping"}"#;
        write_native_message(&mut buf, body).unwrap();
        assert_eq!(&buf[..4], &(body.len() as u32).to_le_bytes());
        let mut cursor = Cursor::new(buf);
        let decoded = read_native_message(&mut cursor).unwrap().unwrap();
        assert_eq!(decoded, body);
        assert!(read_native_message(&mut cursor).unwrap().is_none());
    }

    #[test]
    fn rejects_oversized_native_frame() {
        let oversized = (MAX_NATIVE_MSG_BYTES as u32 + 1).to_le_bytes();
        let mut cursor = Cursor::new(oversized.to_vec());
        assert!(read_native_message(&mut cursor).is_err());
    }

    #[test]
    fn base64_and_constant_time_helpers_are_exact() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"dorabora"), "ZG9yYWJvcmE=");
        assert!(constant_time_eq("abc123", "abc123"));
        assert!(!constant_time_eq("abc123", "abc124"));
        assert!(!constant_time_eq("abc", "abcd"));
    }
}
