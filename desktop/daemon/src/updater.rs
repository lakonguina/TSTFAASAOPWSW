//! Automatic self-updater from GitHub Releases (`releases/latest`), mirroring Android's `Updater`.
//!
//! - **Debian package mode (`dorabora_daemon` as root)**: checks `releases/latest`, downloads a newer
//!   `_amd64.deb`, validates it with `dpkg-deb --info`, and installs it silently in an independent
//!   transient systemd unit (`systemd-run`) so restarting `dorabora-daemon` mid-upgrade never
//!   interrupts `dpkg`.
//! - **Portable `.AppImage` mode**: when `$APPIMAGE` is set, downloads a newer `.AppImage` next to
//!   the running binary, marks it executable (`0755`), and atomically renames it into place.

use std::env;
use std::fs;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use dorabora_core::GITHUB_REPO;
use serde::{Deserialize, Serialize};

static UPDATE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);

#[derive(Default)]
struct AsyncUpdateState {
    target_version: Option<String>,
    last_error: Option<String>,
}

fn async_update_state() -> &'static Mutex<AsyncUpdateState> {
    static STATE: OnceLock<Mutex<AsyncUpdateState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(AsyncUpdateState::default()))
}

struct InFlightGuard;
impl Drop for InFlightGuard {
    fn drop(&mut self) {
        UPDATE_IN_FLIGHT.store(false, Ordering::SeqCst);
    }
}

/// Minimum interval between automatic background checks (6 hours, matching Android).
pub const UPDATE_CHECK_INTERVAL_SECS: u64 = 6 * 3600;

/// Result of an update check (automatic or user-triggered).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum UpdateOutcome {
    UpToDate {
        current_version: String,
    },
    Installing {
        current_version: String,
        target_version: String,
    },
    AppImageUpdated {
        current_version: String,
        target_version: String,
    },
    Available {
        current_version: String,
        target_version: String,
        download_url: String,
    },
    Error {
        message: String,
    },
}

impl UpdateOutcome {
    /// Human-readable one-line summary for UI display.
    pub fn summary(&self) -> String {
        match self {
            Self::UpToDate { current_version } => {
                format!("Up to date (v{current_version})")
            }
            Self::Installing { target_version, .. } => {
                format!("Installing update v{target_version} in background…")
            }
            Self::AppImageUpdated { target_version, .. } => {
                format!("Updated to v{target_version}. Restart app to apply")
            }
            Self::Available { target_version, .. } => {
                format!("Update v{target_version} available on GitHub Releases")
            }
            Self::Error { message } => format!("Update check failed: {message}"),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
struct GithubRelease {
    tag_name: String,
    #[serde(default)]
    draft: bool,
    #[serde(default)]
    prerelease: bool,
    #[serde(default)]
    assets: Vec<GithubAsset>,
}

#[derive(Debug, Clone, Deserialize)]
struct GithubAsset {
    name: String,
    browser_download_url: String,
}

/// Parses `"major.minor.patch"` (ignoring an optional leading `v` or `desktop-v`).
pub fn parse_semver(raw: &str) -> Option<(u32, u32, u32)> {
    let cleaned = raw
        .trim()
        .strip_prefix("desktop-v")
        .or_else(|| raw.trim().strip_prefix('v'))
        .unwrap_or(raw.trim());
    let core = cleaned.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next().unwrap_or("0").parse::<u32>().ok()?;
    let patch = parts.next().unwrap_or("0").parse::<u32>().ok()?;
    Some((major, minor, patch))
}

/// Extracts semver from desktop release asset names like `Dorabora_0.3.2_amd64.deb`.
pub fn extract_asset_semver(asset_name: &str) -> Option<(u32, u32, u32)> {
    for token in asset_name.split('_') {
        if token.chars().next().is_some_and(|c| c.is_ascii_digit()) {
            if let Some(ver) = parse_semver(token) {
                return Some(ver);
            }
        }
    }
    None
}

fn format_semver(v: (u32, u32, u32)) -> String {
    format!("{}.{}.{}", v.0, v.1, v.2)
}

fn fetch_recent_releases() -> Result<Vec<GithubRelease>, String> {
    let url = format!("https://api.github.com/repos/{GITHUB_REPO}/releases?per_page=20");
    let mut last_err = String::from("could not reach GitHub Releases");
    for attempt in 0..3 {
        if attempt > 0 {
            thread::sleep(Duration::from_millis(600 * attempt));
        }
        let out = match Command::new("curl")
            .args([
                "-fsSL",
                "--connect-timeout",
                "8",
                "--max-time",
                "15",
                "-H",
                "Accept: application/vnd.github+json",
                "-H",
                "User-Agent: Dorabora-Updater",
                &url,
            ])
            .output()
        {
            Ok(o) => o,
            Err(e) => {
                last_err = format!("curl error: {e}");
                continue;
            }
        };
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            last_err = if stderr.is_empty() {
                "could not reach GitHub Releases".into()
            } else {
                format!("GitHub Releases unreachable ({stderr})")
            };
            continue;
        }
        return serde_json::from_slice::<Vec<GithubRelease>>(&out.stdout)
            .map_err(|e| format!("invalid releases JSON: {e}"));
    }
    Err(last_err)
}

/// Picks the highest-semver non-draft, non-prerelease asset matching `predicate`,
/// ignoring Android-only releases (`v12` with only `.apk`) so mixed platform releases coexist.
fn select_best_release_asset<'a>(
    releases: &'a [GithubRelease],
    predicate: impl Fn(&str) -> bool,
) -> Option<((u32, u32, u32), &'a GithubAsset)> {
    let mut best: Option<((u32, u32, u32), &'a GithubAsset)> = None;
    for rel in releases {
        if rel.draft || rel.prerelease {
            continue;
        }
        let Some(asset) = rel.assets.iter().find(|a| predicate(&a.name)) else {
            continue;
        };
        let Some(ver) = extract_asset_semver(&asset.name).or_else(|| parse_semver(&rel.tag_name))
        else {
            continue;
        };
        if best.as_ref().is_none_or(|(b_ver, _)| ver > *b_ver) {
            best = Some((ver, asset));
        }
    }
    best
}

fn download_file(url: &str, dest: &Path) -> Result<(), String> {
    if let Some(parent) = dest.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| format!("mkdir failed: {e}"))?;
        }
    }
    let dest_str = dest
        .to_str()
        .ok_or_else(|| "invalid destination path".to_string())?;
    for attempt in 0..2 {
        if attempt > 0 {
            thread::sleep(Duration::from_secs(1));
        }
        let status = Command::new("curl")
            .args([
                "-fsSL",
                "--connect-timeout",
                "10",
                "--max-time",
                "180",
                "-H",
                "User-Agent: Dorabora-Updater",
                "-o",
                dest_str,
                url,
            ])
            .status()
            .map_err(|e| format!("download failed: {e}"))?;
        if status.success() {
            return Ok(());
        }
        let _ = fs::remove_file(dest);
    }
    Err("download interrupted".into())
}

/// Returns the installed Debian package version (`dorabora`) when present,
/// falling back to the daemon's compiled version.
pub fn installed_deb_version(fallback: &str) -> String {
    if let Ok(out) = Command::new("dpkg-query")
        .args(["-W", "-f=${Version}", "dorabora"])
        .output()
    {
        if out.status.success() {
            let ver = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if parse_semver(&ver).is_some() {
                return ver;
            }
        }
    }
    fallback.to_string()
}

/// Daemon-side check & non-blocking silent `.deb` self-upgrade (runs as root via `systemd-run`).
///
/// Downloads and installs in a detached worker thread so IPC callers get an immediate
/// `UpdateOutcome::Installing` response instead of hitting socket timeouts during the 100 MB fetch.
pub fn check_and_apply_deb_update(
    current_version: &str,
    work_dir: &Path,
    dry_run: bool,
) -> UpdateOutcome {
    let Some(cur_ver) = parse_semver(current_version) else {
        return UpdateOutcome::Error {
            message: format!("invalid current version: {current_version}"),
        };
    };

    if UPDATE_IN_FLIGHT.load(Ordering::SeqCst) {
        let target = async_update_state()
            .lock()
            .ok()
            .and_then(|s| s.target_version.clone())
            .unwrap_or_else(|| current_version.to_string());
        return UpdateOutcome::Installing {
            current_version: current_version.to_string(),
            target_version: target,
        };
    }

    let releases = match fetch_recent_releases() {
        Ok(r) => r,
        Err(message) => return UpdateOutcome::Error { message },
    };

    let arch_suffix = match env::consts::ARCH {
        "aarch64" => "_arm64.deb",
        _ => "_amd64.deb",
    };
    let Some((remote_ver, asset)) =
        select_best_release_asset(&releases, |name| name.ends_with(arch_suffix))
    else {
        return UpdateOutcome::UpToDate {
            current_version: current_version.to_string(),
        };
    };

    if remote_ver <= cur_ver {
        return UpdateOutcome::UpToDate {
            current_version: current_version.to_string(),
        };
    }

    let target_version = format_semver(remote_ver);
    let is_root = is_effective_root();

    if dry_run || !is_root || !Path::new("/usr/bin/dpkg").exists() {
        return UpdateOutcome::Available {
            current_version: current_version.to_string(),
            target_version,
            download_url: asset.browser_download_url.clone(),
        };
    }

    if UPDATE_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return UpdateOutcome::Installing {
            current_version: current_version.to_string(),
            target_version,
        };
    }
    if let Ok(mut st) = async_update_state().lock() {
        st.target_version = Some(target_version.clone());
        st.last_error = None;
    }

    let download_url = asset.browser_download_url.clone();
    let work_dir_owned = work_dir.to_path_buf();
    let target_clone = target_version.clone();
    thread::spawn(move || {
        let _guard = InFlightGuard;
        let res = download_and_install_deb(&download_url, &work_dir_owned);
        if let Err(err) = res {
            eprintln!("dorabora_daemon background .deb update v{target_clone} failed: {err}");
            if let Ok(mut st) = async_update_state().lock() {
                st.last_error = Some(err);
            }
        }
    });

    UpdateOutcome::Installing {
        current_version: current_version.to_string(),
        target_version,
    }
}

fn is_effective_root() -> bool {
    if let Ok(status) = fs::read_to_string("/proc/self/status") {
        for line in status.lines() {
            if let Some(rest) = line.strip_prefix("Uid:") {
                let mut fields = rest.split_whitespace();
                let _real = fields.next();
                if let Some(euid) = fields.next() {
                    return euid == "0";
                }
            }
        }
    }
    env::var("USER").as_deref() == Ok("root")
}

fn download_and_install_deb(download_url: &str, work_dir: &Path) -> Result<(), String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Clean up old downloaded `.deb` files from prior updates.
    if let Ok(entries) = fs::read_dir(work_dir) {
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with("pending-update-") && name.ends_with(".deb") {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    let part_path = work_dir.join(format!("pending-update-{stamp}.deb.part"));
    let deb_path = work_dir.join(format!("pending-update-{stamp}.deb"));

    download_file(download_url, &part_path)?;

    let valid = Command::new("dpkg-deb")
        .arg("--info")
        .arg(&part_path)
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false);
    if !valid {
        let _ = fs::remove_file(&part_path);
        return Err("downloaded .deb failed integrity check".into());
    }
    if let Err(e) = fs::rename(&part_path, &deb_path) {
        let _ = fs::remove_file(&part_path);
        return Err(format!("rename failed: {e}"));
    }

    let deb_str = deb_path
        .to_str()
        .ok_or_else(|| "invalid .deb path".to_string())?
        .to_string();

    // Temporarily clear ext4 immutability on daemon/service/prerm before invoking dpkg so
    // legitimate self-updates can replace binaries cleanly (postinst + daemon re-lock immediately).
    crate::enforcer::set_system_files_immutable(false);

    // Unique transient systemd unit name so prior units never block installation, and restarting
    // `dorabora-daemon` inside postinst never interrupts dpkg mid-transaction.
    let unit_arg = format!("--unit=dorabora-self-update-{stamp}");
    let launched =
        if Path::new("/usr/bin/systemd-run").exists() || Path::new("/bin/systemd-run").exists() {
            Command::new("systemd-run")
                .args([
                    "--no-block",
                    "--collect",
                    &unit_arg,
                    "/usr/bin/dpkg",
                    "-i",
                    &deb_str,
                ])
                .env("DEBIAN_FRONTEND", "noninteractive")
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        } else {
            Command::new("/usr/bin/dpkg")
                .args(["-i", &deb_str])
                .env("DEBIAN_FRONTEND", "noninteractive")
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
        };

    if launched {
        Ok(())
    } else {
        Err("failed to launch background dpkg installer".into())
    }
}

/// Standalone client-side check & atomic `.AppImage` self-replacement.
pub fn check_and_apply_standalone_update(current_version: &str) -> UpdateOutcome {
    let Some(cur_ver) = parse_semver(current_version) else {
        return UpdateOutcome::Error {
            message: format!("invalid current version: {current_version}"),
        };
    };

    let releases = match fetch_recent_releases() {
        Ok(r) => r,
        Err(message) => return UpdateOutcome::Error { message },
    };

    let appimage_env = env::var("APPIMAGE").ok().map(PathBuf::from);
    let picked = if appimage_env.is_some() {
        select_best_release_asset(&releases, |name| name.ends_with(".AppImage"))
    } else {
        select_best_release_asset(&releases, |name| {
            name.ends_with(".deb") || name.ends_with(".AppImage")
        })
    };

    let Some((remote_ver, asset)) = picked else {
        return UpdateOutcome::UpToDate {
            current_version: current_version.to_string(),
        };
    };

    if remote_ver <= cur_ver {
        return UpdateOutcome::UpToDate {
            current_version: current_version.to_string(),
        };
    }

    let target_version = format_semver(remote_ver);
    if let Some(appimage_path) = appimage_env {
        let tmp_path = appimage_path.with_extension("AppImage.new");
        if download_file(&asset.browser_download_url, &tmp_path).is_ok()
            && fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o755)).is_ok()
            && fs::rename(&tmp_path, &appimage_path).is_ok()
        {
            return UpdateOutcome::AppImageUpdated {
                current_version: current_version.to_string(),
                target_version,
            };
        }
        let _ = fs::remove_file(&tmp_path);
    }

    UpdateOutcome::Available {
        current_version: current_version.to_string(),
        target_version,
        download_url: asset.browser_download_url.clone(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_semver_and_asset_names() {
        assert_eq!(parse_semver("0.3.0"), Some((0, 3, 0)));
        assert_eq!(parse_semver("v1.2.3"), Some((1, 2, 3)));
        assert_eq!(parse_semver("desktop-v0.4.1"), Some((0, 4, 1)));
        assert_eq!(
            extract_asset_semver("Dorabora_0.3.1_amd64.deb"),
            Some((0, 3, 1))
        );
        assert_eq!(
            extract_asset_semver("Dorabora_1.0.0_amd64.AppImage"),
            Some((1, 0, 0))
        );
        assert!(parse_semver("0.3.1") > parse_semver("0.3.0"));
    }

    #[test]
    fn selects_desktop_release_even_when_android_release_is_newer() {
        let releases = vec![
            GithubRelease {
                tag_name: "v15".into(),
                draft: false,
                prerelease: false,
                assets: vec![GithubAsset {
                    name: "app-release.apk".into(),
                    browser_download_url: "https://example.com/app-release.apk".into(),
                }],
            },
            GithubRelease {
                tag_name: "desktop-v0.4.0-rc1".into(),
                draft: false,
                prerelease: true,
                assets: vec![GithubAsset {
                    name: "Dorabora_0.4.0_amd64.deb".into(),
                    browser_download_url: "https://example.com/rc.deb".into(),
                }],
            },
            GithubRelease {
                tag_name: "desktop-v0.3.2".into(),
                draft: false,
                prerelease: false,
                assets: vec![GithubAsset {
                    name: "Dorabora_0.3.2_amd64.deb".into(),
                    browser_download_url: "https://example.com/0.3.2.deb".into(),
                }],
            },
        ];

        let picked = select_best_release_asset(&releases, |n| n.ends_with(".deb")).unwrap();
        assert_eq!(picked.0, (0, 3, 2));
        assert_eq!(
            picked.1.browser_download_url,
            "https://example.com/0.3.2.deb"
        );
    }
}
