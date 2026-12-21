//! Built-in catalog of services, hideable cosmetic elements, and blocklist presets.

use serde::{Deserialize, Serialize};

pub const GITHUB_REPO: &str = "lakonguina/TSTFAASAOPWSW";

pub const DELAY_CHOICES_MINUTES: &[i64] = &[0, 5, 10, 20, 30, 60, 120, 360, 720, 1440];

pub const REMOTE_COSMETICS_ID: &str = "remotecosmetics@tstfaasaopwsw";
pub const REMOTE_COSMETICS_URL: &str =
    "https://raw.githubusercontent.com/lakonguina/TSTFAASAOPWSW/main/cosmetics.json";
pub const NITTER_SOURCE_URL: &str =
    "https://raw.githubusercontent.com/lakonguina/TSTFAASAOPWSW/main/blocklists/nitter.txt";
pub const BUNDLED_NITTER_LIST: &str = include_str!("../../blocklists/nitter.txt");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlocklistPreset {
    pub label: String,
    pub url: String,
}

pub fn blocklist_presets() -> Vec<BlocklistPreset> {
    vec![
        BlocklistPreset {
            label: "No porn".into(),
            url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts".into(),
        },
        BlocklistPreset {
            label: "No gambling".into(),
            url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/gambling-only/hosts".into(),
        },
        BlocklistPreset {
            label: "No social".into(),
            url: "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/social-only/hosts".into(),
        },
    ]
}

pub fn format_delay(min: i64) -> String {
    if min <= 0 {
        "none".into()
    } else if min == 1 {
        "1 min (test)".into()
    } else if min < 60 {
        format!("{min} min")
    } else if min % 60 == 0 {
        format!("{} h", min / 60)
    } else {
        format!("{} h {}", min / 60, min % 60)
    }
}

/// One hideable surface on a site, backed by a bundled rule in `rules/<ext_id>/`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ElementRule {
    pub site: String,
    pub name: String,
    pub ext_id: String,
}

impl ElementRule {
    pub fn new(site: &str, name: &str, ext_id: &str) -> Self {
        Self {
            site: site.into(),
            name: name.into(),
            ext_id: ext_id.into(),
        }
    }

    /// Stable id used as the enabled-set key and toggle key (e.g. `"x.com|Feed"`).
    pub fn id(&self) -> String {
        format!("{}|{}", self.site, self.name)
    }

    pub fn gecko_id(&self) -> String {
        format!("{}@tstfaasaopwsw", self.ext_id)
    }
}

pub fn element_catalog() -> Vec<ElementRule> {
    vec![
        // X / Twitter
        ElementRule::new("x.com", "Feed", "feedx"),
        ElementRule::new("x.com", "Right sidebar", "sidebarx"),
        ElementRule::new("x.com", "Explore page", "xexplore"),
        // YouTube
        ElementRule::new("youtube.com", "Home feed", "ytfeed"),
        ElementRule::new("youtube.com", "Thumbnails", "ytthumbs"),
        ElementRule::new("youtube.com", "Shorts", "ytshorts"),
        ElementRule::new("youtube.com", "Comments", "ytcomments"),
        ElementRule::new("youtube.com", "Up-next sidebar", "ytrelated"),
        // Reddit
        ElementRule::new("reddit.com", "Home feed", "rdfeed"),
        // Instagram
        ElementRule::new("instagram.com", "Home feed", "igfeed"),
        ElementRule::new("instagram.com", "Explore page", "igexplore"),
        ElementRule::new("instagram.com", "Reels page", "igreels"),
        // TikTok
        ElementRule::new("tiktok.com", "For You feed", "ttforyou"),
        // Facebook
        ElementRule::new("facebook.com", "Feed", "fbfeed"),
        ElementRule::new("facebook.com", "Marketplace", "fbmarket"),
    ]
}

pub fn elements_for(domain: &str) -> Vec<ElementRule> {
    element_catalog()
        .into_iter()
        .filter(|e| e.site == domain)
        .collect()
}

/// Built-in service definition template (cross-platform: Android packages + Linux app names).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServiceDef {
    pub id: String,
    pub label: String,
    pub packages: Vec<String>,
    #[serde(default)]
    pub linux_apps: Vec<String>,
    pub domain: Option<String>,
}

struct ServiceSeed {
    label: &'static str,
    packages: &'static [&'static str],
    linux_apps: &'static [&'static str],
    domain: Option<&'static str>,
}

pub fn default_services() -> Vec<ServiceDef> {
    const ENTRIES: &[ServiceSeed] = &[
        ServiceSeed {
            label: "Google",
            packages: &["com.google.android.googlequicksearchbox"],
            linux_apps: &[],
            domain: Some("google.com"),
        },
        ServiceSeed {
            label: "YouTube",
            packages: &["com.google.android.youtube"],
            linux_apps: &["freetube"],
            domain: Some("youtube.com"),
        },
        ServiceSeed {
            label: "Instagram",
            packages: &["com.instagram.android"],
            linux_apps: &[],
            domain: Some("instagram.com"),
        },
        ServiceSeed {
            label: "Twitter / X",
            packages: &["com.twitter.android"],
            linux_apps: &[],
            domain: Some("x.com"),
        },
        ServiceSeed {
            label: "TikTok",
            packages: &["com.zhiliaoapp.musically"],
            linux_apps: &[],
            domain: Some("tiktok.com"),
        },
        ServiceSeed {
            label: "Facebook",
            packages: &["com.facebook.katana"],
            linux_apps: &[],
            domain: Some("facebook.com"),
        },
        ServiceSeed {
            label: "Reddit",
            packages: &["com.reddit.frontpage"],
            linux_apps: &[],
            domain: Some("reddit.com"),
        },
        ServiceSeed {
            label: "Snapchat",
            packages: &["com.snapchat.android"],
            linux_apps: &[],
            domain: Some("snapchat.com"),
        },
    ];

    ENTRIES
        .iter()
        .map(|entry| {
            let id = entry.domain.map(str::to_string).unwrap_or_else(|| {
                entry
                    .packages
                    .first()
                    .copied()
                    .unwrap_or(entry.label)
                    .to_string()
            });
            ServiceDef {
                id,
                label: entry.label.to_string(),
                packages: entry.packages.iter().map(|s| (*s).to_string()).collect(),
                linux_apps: entry.linux_apps.iter().map(|s| (*s).to_string()).collect(),
                domain: entry.domain.map(str::to_string),
            }
        })
        .collect()
}
