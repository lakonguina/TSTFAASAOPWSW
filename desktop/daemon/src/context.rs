//! Lightweight, non-blocking Linux device context collector for canonical Telemetry v2.
//!
//! Architecture invariant:
//! - `LinuxContextCollector::snapshot()` ONLY performs microsecond `/sys` and `/proc` file reads
//!   and NEVER spawns subprocesses while holding `DaemonState`'s mutex.
//! - Subprocess probes (`bluetoothctl`, `loginctl`) run strictly outside the mutex on the
//!   background telemetry thread via `run_command_with_timeout()` with `Stdio::null()` stdin
//!   and a hard wall-clock kill deadline, then push cached results into `LinuxContextCollector`.

use dorabora_core::telemetry::AppSample;
use serde_json::{json, Map, Value};
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const CMD_TIMEOUT: Duration = Duration::from_millis(1_500);

#[derive(Debug, Default)]
pub struct LinuxContextCollector {
    bt_devices: Vec<String>,
    screen_locked: bool,
}

impl LinuxContextCollector {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_cached_bluetooth(&mut self, devices: Vec<String>) {
        self.bt_devices = devices;
    }

    pub fn set_cached_locked(&mut self, locked: bool) {
        self.screen_locked = locked;
    }

    pub fn is_session_locked(&self) -> bool {
        self.screen_locked
    }

    /// Collects the canonical `extra.ctx` snapshot using pure sysfs/procfs reads + cached BT state.
    /// Safe to call while holding `DaemonState`'s mutex (zero subprocesses, zero network).
    pub fn snapshot(
        &self,
        open_app_count: usize,
        open_tab_count: usize,
        audible_tab_count: usize,
    ) -> Value {
        let mut ctx = Map::new();

        let net_type = detect_network_type();
        ctx.insert("network".to_string(), json!({ "type": net_type }));

        if let Some((pct, charging)) = detect_power_state() {
            let mut power = Map::new();
            if let Some(p) = pct {
                power.insert("batteryPct".to_string(), json!(p));
            }
            power.insert("charging".to_string(), json!(charging));
            ctx.insert("power".to_string(), Value::Object(power));
        }

        let playing = detect_alsa_audio_playing() || audible_tab_count > 0;
        let mut audio = Map::new();
        audio.insert("playing".to_string(), json!(playing));
        if !self.bt_devices.is_empty() {
            audio.insert("btDevices".to_string(), json!(self.bt_devices));
        }
        ctx.insert("audio".to_string(), Value::Object(audio));

        let mut workspace = Map::new();
        workspace.insert("openAppCount".to_string(), json!(open_app_count));
        if open_tab_count > 0 {
            workspace.insert("openTabCount".to_string(), json!(open_tab_count));
        }
        if audible_tab_count > 0 {
            workspace.insert("audibleTabCount".to_string(), json!(audible_tab_count));
        }
        ctx.insert("workspace".to_string(), Value::Object(workspace));

        Value::Object(ctx)
    }
}

const MAX_FOCUS_FILE_BYTES: u64 = 16_384;

/// Validates that a client-supplied GNOME Wayland focus-bridge path stays strictly under
/// `/home/` or `/run/`, has no `..` traversal, and targets `active-window.json`.
pub fn is_safe_focus_bridge_path(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    if path.file_name().and_then(|n| n.to_str()) != Some("active-window.json") {
        return false;
    }
    path.starts_with("/home") || path.starts_with("/run")
}

/// Reads GNOME Wayland Focus Bridge's `active-window.json` into an [`AppSample`].
/// Rejects symlinks, special files (FIFOs/devices), traversal paths, and oversized files.
pub fn read_focus_bridge_file(path: &Path) -> Option<AppSample> {
    if !is_safe_focus_bridge_path(path) {
        return None;
    }
    read_focus_bridge_file_bounded(path)
}

fn read_focus_bridge_file_bounded(path: &Path) -> Option<AppSample> {
    let meta = fs::symlink_metadata(path).ok()?;
    if !meta.file_type().is_file() || meta.len() > MAX_FOCUS_FILE_BYTES {
        return None;
    }
    let file = fs::File::open(path).ok()?;
    let mut raw = String::new();
    file.take(MAX_FOCUS_FILE_BYTES)
        .read_to_string(&mut raw)
        .ok()?;
    let parsed: Value = serde_json::from_str(&raw).ok()?;
    let app_id = parsed.get("appId")?.as_str()?.trim().to_ascii_lowercase();
    if app_id.is_empty() {
        return None;
    }
    let app_label = parsed
        .get("appLabel")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    Some(AppSample { app_id, app_label })
}

/// Runs a short external command with closed stdin and a strict wall-clock kill timeout.
/// MUST be invoked outside `DaemonState`'s mutex.
fn run_command_with_timeout(bin: &str, args: &[&str], timeout: Duration) -> Option<String> {
    let mut child = Command::new(bin)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    // Drain stdout on a helper thread so outputs > 64 KiB never block child exit on full pipe.
    let stdout_handle = child.stdout.take().map(|mut pipe| {
        thread::spawn(move || {
            let mut buf = String::new();
            let _ = pipe.read_to_string(&mut buf);
            buf
        })
    });
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                return stdout_handle
                    .and_then(|h| h.join().ok())
                    .or_else(|| Some(String::new()));
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

/// Parses `bluetoothctl devices Connected` output into up to 4 deduplicated device names.
pub fn parse_bluetoothctl_devices(output: &str) -> Vec<String> {
    let mut devices = Vec::new();
    for line in output.lines() {
        let mut parts = line.splitn(3, ' ');
        if parts.next() == Some("Device") {
            let _mac = parts.next();
            if let Some(name) = parts.next() {
                let clean: String = name.trim().chars().take(48).collect();
                if !clean.is_empty() && !devices.contains(&clean) {
                    devices.push(clean);
                    if devices.len() >= 4 {
                        break;
                    }
                }
            }
        }
    }
    devices
}

/// Probes connected Bluetooth devices via `bluetoothctl` with a 1.5s kill timeout.
/// Call ONLY outside `DaemonState`'s mutex.
pub fn probe_connected_bluetooth_devices() -> Vec<String> {
    run_command_with_timeout("bluetoothctl", &["devices", "Connected"], CMD_TIMEOUT)
        .map(|out| parse_bluetoothctl_devices(&out))
        .unwrap_or_default()
}

/// Probes whether the active graphical session is locked via `loginctl` with a 1.5s kill timeout.
/// Call ONLY outside `DaemonState`'s mutex.
pub fn probe_loginctl_locked() -> Option<bool> {
    let text =
        run_command_with_timeout("loginctl", &["list-sessions", "--no-legend"], CMD_TIMEOUT)?;
    let mut any_active = false;
    let mut all_locked = true;
    for line in text.lines() {
        let Some(sid) = line.split_whitespace().next() else {
            continue;
        };
        let Some(body) = run_command_with_timeout(
            "loginctl",
            &[
                "show-session",
                sid,
                "-p",
                "Active",
                "-p",
                "Type",
                "-p",
                "LockedHint",
            ],
            CMD_TIMEOUT,
        ) else {
            continue;
        };
        let is_active = body.lines().any(|l| l.trim() == "Active=yes");
        let is_graphical = body
            .lines()
            .any(|l| matches!(l.trim(), "Type=wayland" | "Type=x11"));
        if is_active && is_graphical {
            any_active = true;
            let locked = body.lines().any(|l| l.trim() == "LockedHint=yes");
            if !locked {
                all_locked = false;
            }
        }
    }
    Some(any_active && all_locked)
}

fn detect_network_type() -> &'static str {
    let Ok(entries) = fs::read_dir("/sys/class/net") else {
        return "unknown";
    };
    let mut has_ethernet = false;
    for entry in entries.flatten() {
        let Ok(name) = entry.file_name().into_string() else {
            continue;
        };
        if name == "lo"
            || name.starts_with("docker")
            || name.starts_with("br-")
            || name.starts_with("veth")
            || name.starts_with("virbr")
            || name.starts_with("tun")
            || name.starts_with("wg")
        {
            continue;
        }
        let dir = entry.path();
        let state = fs::read_to_string(dir.join("operstate"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if state != "up" {
            continue;
        }
        if dir.join("wireless").exists() || name.starts_with("wl") {
            return "wifi";
        }
        has_ethernet = true;
    }
    if has_ethernet {
        "ethernet"
    } else {
        "offline"
    }
}

fn detect_power_state() -> Option<(Option<u8>, bool)> {
    let entries = fs::read_dir("/sys/class/power_supply").ok()?;
    let mut battery_pct: Option<u8> = None;
    let mut charging: Option<bool> = None;
    let mut ac_online: Option<bool> = None;

    for entry in entries.flatten() {
        let dir = entry.path();
        let kind = fs::read_to_string(dir.join("type"))
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        if kind == "battery" {
            if let Ok(cap) = fs::read_to_string(dir.join("capacity")) {
                if let Ok(val) = cap.trim().parse::<u8>() {
                    battery_pct = Some(val.min(100));
                }
            }
            if let Ok(status) = fs::read_to_string(dir.join("status")) {
                let s = status.trim().to_ascii_lowercase();
                charging = Some(s == "charging" || s == "full");
            }
        } else if kind == "mains" {
            if let Ok(online) = fs::read_to_string(dir.join("online")) {
                ac_online = Some(online.trim() == "1");
            }
        }
    }

    match (battery_pct, charging, ac_online) {
        (Some(pct), Some(ch), _) => Some((Some(pct), ch)),
        (Some(pct), None, Some(ac)) => Some((Some(pct), ac)),
        (None, _, Some(ac)) => Some((None, ac)),
        _ => None,
    }
}

fn detect_alsa_audio_playing() -> bool {
    let Ok(cards) = fs::read_dir("/proc/asound") else {
        return false;
    };
    for card in cards.flatten() {
        let Ok(name) = card.file_name().into_string() else {
            continue;
        };
        if !name.starts_with("card") {
            continue;
        }
        let Ok(pcms) = fs::read_dir(card.path()) else {
            continue;
        };
        for pcm in pcms.flatten() {
            let Ok(pname) = pcm.file_name().into_string() else {
                continue;
            };
            if !pname.starts_with("pcm") || !pname.ends_with('p') {
                continue;
            }
            let Ok(subs) = fs::read_dir(pcm.path()) else {
                continue;
            };
            for sub in subs.flatten() {
                if let Ok(status) = fs::read_to_string(sub.path().join("status")) {
                    if status.contains("RUNNING") {
                        return true;
                    }
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_focus_bridge_json_cleanly() {
        let tmp = std::env::temp_dir().join("dorabora_focus_bridge_test.json");
        fs::write(
            &tmp,
            r#"{"appId":"Code","appLabel":"Visual Studio Code","tsMs":123}"#,
        )
        .unwrap();
        let sample = read_focus_bridge_file_bounded(&tmp).expect("must parse active-window.json");
        assert_eq!(sample.app_id, "code");
        assert_eq!(sample.app_label.as_deref(), Some("Visual Studio Code"));
        let _ = fs::remove_file(&tmp);
    }

    #[test]
    fn validates_focus_bridge_paths_strictly() {
        assert!(is_safe_focus_bridge_path(Path::new(
            "/home/alice/.cache/dorabora/active-window.json"
        )));
        assert!(is_safe_focus_bridge_path(Path::new(
            "/run/user/1000/dorabora/active-window.json"
        )));
        assert!(!is_safe_focus_bridge_path(Path::new("/etc/shadow")));
        assert!(!is_safe_focus_bridge_path(Path::new(
            "/home/alice/../../etc/active-window.json"
        )));
        assert!(!is_safe_focus_bridge_path(Path::new(
            "/home/alice/.cache/dorabora/other.json"
        )));
        assert!(!is_safe_focus_bridge_path(Path::new(
            "/tmp/active-window.json"
        )));
    }

    #[test]
    fn parses_bluetoothctl_connected_devices_and_deduplicates() {
        let raw = "\
Device AA:BB:CC:DD:EE:01 WH-1000XM5
Device AA:BB:CC:DD:EE:02 WH-1000XM5
Device AA:BB:CC:DD:EE:03 Car Audio
";
        assert_eq!(
            parse_bluetoothctl_devices(raw),
            vec!["WH-1000XM5".to_string(), "Car Audio".to_string()]
        );
    }

    #[test]
    fn builds_canonical_linux_context_object_without_subprocesses() {
        let mut collector = LinuxContextCollector::new();
        collector.set_cached_bluetooth(vec!["WH-1000XM5".into()]);
        let ctx = collector.snapshot(5, 3, 1);
        assert!(ctx
            .pointer("/network/type")
            .and_then(Value::as_str)
            .is_some());
        assert_eq!(
            ctx.pointer("/workspace/openAppCount")
                .and_then(Value::as_u64),
            Some(5)
        );
        assert_eq!(
            ctx.pointer("/workspace/openTabCount")
                .and_then(Value::as_u64),
            Some(3)
        );
        assert_eq!(
            ctx.pointer("/audio/playing").and_then(Value::as_bool),
            Some(true)
        );
        assert_eq!(
            ctx.pointer("/audio/btDevices/0").and_then(Value::as_str),
            Some("WH-1000XM5")
        );
    }
}
