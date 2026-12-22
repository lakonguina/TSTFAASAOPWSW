//! Discovers installed launchable Linux desktop applications and their XDG icons from `.desktop`
//! entries, mirroring Android's `PackageManager` app & icon resolution.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstalledApp {
    /// Lowercased executable basename matched against `/proc/<pid>/comm`, `exe`, and `cmdline`.
    pub app_id: String,
    /// Human-readable display name from `Name=` in the `.desktop` entry.
    pub label: String,
    /// Resolved absolute path to the application's PNG/SVG icon on disk, if found.
    #[serde(default)]
    pub icon_path: Option<String>,
}

const IGNORED_BINARIES: &[&str] = &[
    "tst-desktop",
    "tst_daemon",
    "tstfaasaopwsw",
    "tstfaasaopwsw-desktop",
    "electron",
    "sh",
    "bash",
    "dash",
    "zsh",
    "env",
    "xdg-open",
    "gio",
    "gtk-launch",
    "dex",
];

fn xdg_data_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    if let Ok(data_home) = env::var("XDG_DATA_HOME") {
        if !data_home.trim().is_empty() {
            roots.push(PathBuf::from(data_home));
        }
    } else if let Ok(home) = env::var("HOME") {
        roots.push(PathBuf::from(home).join(".local/share"));
    }

    let data_dirs = env::var("XDG_DATA_DIRS").unwrap_or_else(|_| {
        "/usr/local/share:/usr/share:/var/lib/flatpak/exports/share:/var/lib/snapd/desktop"
            .to_string()
    });
    for part in data_dirs.split(':') {
        let trimmed = part.trim();
        if !trimmed.is_empty() {
            roots.push(PathBuf::from(trimmed));
        }
    }
    roots
}

fn xdg_application_dirs() -> Vec<PathBuf> {
    xdg_data_roots()
        .into_iter()
        .map(|root| root.join("applications"))
        .collect()
}

fn build_icon_search_dirs() -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let themes = ["hicolor", "Papirus", "Adwaita", "breeze", "Yaru", "gnome"];
    let sizes = [
        "128x128",
        "64x64",
        "48x48",
        "256x256",
        "192x192",
        "512x512",
        "1024x1024",
        "scalable",
        "96x96",
        "32x32",
        "symbolic",
    ];
    let contexts = [
        "apps",
        "categories",
        "devices",
        "places",
        "status",
        "legacy",
    ];
    for root in xdg_data_roots() {
        let icons_root = root.join("icons");
        for theme in themes {
            for size in sizes {
                for ctx in contexts {
                    let candidate = icons_root.join(theme).join(size).join(ctx);
                    if candidate.is_dir() {
                        dirs.push(candidate);
                    }
                }
            }
            let flat_apps = icons_root.join(theme).join("apps").join("48");
            if flat_apps.is_dir() {
                dirs.push(flat_apps);
            }
        }
        if icons_root.is_dir() {
            dirs.push(icons_root);
        }
        let pixmaps = root.join("pixmaps");
        if pixmaps.is_dir() {
            dirs.push(pixmaps);
        }
    }
    let usr_pixmaps = PathBuf::from("/usr/share/pixmaps");
    if usr_pixmaps.is_dir() && !dirs.contains(&usr_pixmaps) {
        dirs.push(usr_pixmaps);
    }
    dirs
}

fn is_supported_icon_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    matches!(
        path.extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "svg" | "webp" | "ico")
    )
}

/// Resolves a `.desktop` `Icon=` value (either an absolute path or an XDG theme icon name)
/// to an existing `.png` / `.svg` / `.webp` / `.ico` file on disk.
pub fn resolve_desktop_icon(icon_raw: &str, search_dirs: &[PathBuf]) -> Option<String> {
    let trimmed = icon_raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    let direct = Path::new(trimmed);
    if direct.is_absolute() {
        if is_supported_icon_file(direct) {
            return Some(trimmed.to_string());
        }
        return None;
    }

    let has_image_ext = matches!(
        direct
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .as_deref(),
        Some("png" | "svg" | "webp" | "ico")
    );
    for dir in search_dirs {
        if has_image_ext {
            let candidate = dir.join(trimmed);
            if is_supported_icon_file(&candidate) {
                return candidate.to_str().map(str::to_string);
            }
        } else {
            for ext in ["png", "svg", "webp", "ico"] {
                let candidate = dir.join(format!("{trimmed}.{ext}"));
                if candidate.is_file() {
                    return candidate.to_str().map(str::to_string);
                }
            }
        }
    }
    if !has_image_ext && !trimmed.ends_with("-symbolic") {
        for dir in search_dirs {
            let sym = dir.join(format!("{trimmed}-symbolic.svg"));
            if sym.is_file() {
                return sym.to_str().map(str::to_string);
            }
        }
    }
    None
}

/// Extracts the target executable basename from a `.desktop` `Exec=` line.
pub fn parse_exec_binary(exec_raw: &str) -> Option<String> {
    let mut tokens = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;

    for ch in exec_raw.chars() {
        if escaped {
            cur.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                cur.push(ch);
            }
            continue;
        }
        if ch == '"' || ch == '\'' {
            quote = Some(ch);
            continue;
        }
        if ch.is_whitespace() {
            if !cur.is_empty() {
                tokens.push(std::mem::take(&mut cur));
            }
            continue;
        }
        cur.push(ch);
    }
    if !cur.is_empty() {
        tokens.push(cur);
    }

    let mut idx = 0;
    while idx < tokens.len() {
        let t = &tokens[idx];
        let base = Path::new(t)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or(t.as_str());
        if base == "env" || (t.contains('=') && !t.starts_with('/') && !t.starts_with('-')) {
            idx += 1;
            continue;
        }
        if base == "flatpak" {
            for arg in &tokens[idx + 1..] {
                if let Some(cmd) = arg.strip_prefix("--command=") {
                    if let Some(cmd_base) = Path::new(cmd).file_name().and_then(|s| s.to_str()) {
                        let lower = cmd_base.trim().to_ascii_lowercase();
                        if !lower.is_empty() && !IGNORED_BINARIES.contains(&lower.as_str()) {
                            return Some(lower);
                        }
                    }
                }
            }
            if let Some(app_ref) = tokens[idx + 1..]
                .iter()
                .rfind(|a| !a.starts_with('-') && !a.starts_with('%') && a.contains('.'))
            {
                if let Some(seg) = app_ref.rsplit('.').next() {
                    let lower = seg.trim().to_ascii_lowercase();
                    if !lower.is_empty() && !IGNORED_BINARIES.contains(&lower.as_str()) {
                        return Some(lower);
                    }
                }
            }
            return None;
        }

        if t.starts_with('%') {
            idx += 1;
            continue;
        }

        let lower = base.trim().to_ascii_lowercase();
        if lower.is_empty() || IGNORED_BINARIES.contains(&lower.as_str()) {
            return None;
        }
        return Some(lower);
    }
    None
}

/// Parses a single `.desktop` file's `[Desktop Entry]` group.
pub fn parse_desktop_entry(contents: &str) -> Option<(InstalledApp, Option<String>)> {
    let mut in_entry = false;
    let mut entry_type: Option<&str> = None;
    let mut no_display = false;
    let mut hidden = false;
    let mut name: Option<String> = None;
    let mut exec: Option<String> = None;
    let mut icon: Option<String> = None;

    for raw_line in contents.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            if line == "[Desktop Entry]" {
                in_entry = true;
                continue;
            }
            if in_entry {
                break;
            }
            continue;
        }
        if !in_entry {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let key = k.trim();
        let val = v.trim();
        match key {
            "Type" => entry_type = Some(val),
            "NoDisplay" => no_display = val.eq_ignore_ascii_case("true"),
            "Hidden" => hidden = val.eq_ignore_ascii_case("true"),
            "Name" if name.is_none() && !val.is_empty() => {
                name = Some(val.to_string());
            }
            "Exec" if exec.is_none() && !val.is_empty() => {
                exec = Some(val.to_string());
            }
            "Icon" if icon.is_none() && !val.is_empty() => {
                icon = Some(val.to_string());
            }
            _ => {}
        }
    }

    if !in_entry || no_display || hidden {
        return None;
    }
    if let Some(t) = entry_type {
        if t != "Application" {
            return None;
        }
    }
    let label = name?;
    let app_id = parse_exec_binary(&exec?)?;
    Some((
        InstalledApp {
            app_id,
            label,
            icon_path: None,
        },
        icon,
    ))
}

/// Scans standard XDG application folders and returns launchable apps sorted by label.
pub fn discover_installed_apps() -> Vec<InstalledApp> {
    let icon_dirs = build_icon_search_dirs();
    let mut by_id: BTreeMap<String, InstalledApp> = BTreeMap::new();
    for dir in xdg_application_dirs() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|s| s.to_str()) != Some("desktop") {
                continue;
            }
            let Ok(contents) = fs::read_to_string(&path) else {
                continue;
            };
            if let Some((mut app, raw_icon)) = parse_desktop_entry(&contents) {
                if by_id.contains_key(&app.app_id) {
                    continue;
                }
                if let Some(icon_name) = raw_icon {
                    app.icon_path = resolve_desktop_icon(&icon_name, &icon_dirs);
                }
                by_id.insert(app.app_id.clone(), app);
            }
        }
    }
    let mut list: Vec<InstalledApp> = by_id.into_values().collect();
    list.sort_by_key(|a| a.label.to_lowercase());
    list
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_native_and_flatpak_desktop_entries() {
        let discord = "\
[Desktop Entry]
Name=Discord
Exec=/usr/share/discord/Discord --no-sandbox %U
Icon=discord
Type=Application
";
        assert_eq!(
            parse_desktop_entry(discord),
            Some((
                InstalledApp {
                    app_id: "discord".into(),
                    label: "Discord".into(),
                    icon_path: None,
                },
                Some("discord".into()),
            ))
        );

        let flatpak = "\
[Desktop Entry]
Name=Telegram Desktop
Exec=/usr/bin/flatpak run --branch=stable --arch=x86_64 --command=telegram-desktop org.telegram.desktop -- %u
Type=Application
";
        assert_eq!(
            parse_desktop_entry(flatpak),
            Some((
                InstalledApp {
                    app_id: "telegram-desktop".into(),
                    label: "Telegram Desktop".into(),
                    icon_path: None,
                },
                None,
            ))
        );

        let hidden = "\
[Desktop Entry]
Name=Hidden Helper
Exec=/usr/bin/helper
Type=Application
NoDisplay=true
";
        assert_eq!(parse_desktop_entry(hidden), None);
    }
}
