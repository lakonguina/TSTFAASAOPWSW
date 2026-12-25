//! Built-in catalog of services, hideable cosmetic elements, and blocklist presets.

use serde::{Deserialize, Serialize};

pub const GITHUB_REPO: &str = "lakonguina/dorabora";

pub const DELAY_CHOICES_MINUTES: &[i64] = &[0, 5, 10, 20, 30, 60, 120, 360, 720, 1440];

pub const REMOTE_COSMETICS_URL: &str =
    "https://raw.githubusercontent.com/lakonguina/dorabora/main/cosmetics.json";
pub const NITTER_SOURCE_URL: &str =
    "https://raw.githubusercontent.com/lakonguina/dorabora/main/blocklists/nitter.txt";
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
        // Search & AI
        ServiceSeed {
            label: "Google",
            packages: &["com.google.android.googlequicksearchbox"],
            linux_apps: &[],
            domain: Some("google.com"),
        },
        ServiceSeed {
            label: "ChatGPT",
            packages: &["com.openai.chatgpt"],
            linux_apps: &["chatgpt"],
            domain: Some("chatgpt.com"),
        },
        // Social Media & Short-Video
        ServiceSeed {
            label: "Instagram",
            packages: &["com.instagram.android"],
            linux_apps: &["instagram"],
            domain: Some("instagram.com"),
        },
        ServiceSeed {
            label: "TikTok",
            packages: &["com.zhiliaoapp.musically", "com.ss.android.ugc.trill"],
            linux_apps: &["tiktok"],
            domain: Some("tiktok.com"),
        },
        ServiceSeed {
            label: "Snapchat",
            packages: &["com.snapchat.android"],
            linux_apps: &["snapchat"],
            domain: Some("snapchat.com"),
        },
        ServiceSeed {
            label: "Twitter / X",
            packages: &["com.twitter.android"],
            linux_apps: &["twitter"],
            domain: Some("x.com"),
        },
        ServiceSeed {
            label: "Reddit",
            packages: &["com.reddit.frontpage"],
            linux_apps: &["reddit"],
            domain: Some("reddit.com"),
        },
        ServiceSeed {
            label: "Facebook",
            packages: &["com.facebook.katana", "com.facebook.lite"],
            linux_apps: &["facebook"],
            domain: Some("facebook.com"),
        },
        ServiceSeed {
            label: "Threads",
            packages: &["com.instagram.barcelona"],
            linux_apps: &["threads"],
            domain: Some("threads.net"),
        },
        ServiceSeed {
            label: "BeReal",
            packages: &["com.bereal.ft"],
            linux_apps: &["bereal"],
            domain: Some("bereal.com"),
        },
        ServiceSeed {
            label: "Pinterest",
            packages: &["com.pinterest"],
            linux_apps: &["pinterest"],
            domain: Some("pinterest.com"),
        },
        ServiceSeed {
            label: "LinkedIn",
            packages: &["com.linkedin.android"],
            linux_apps: &["linkedin"],
            domain: Some("linkedin.com"),
        },
        ServiceSeed {
            label: "Bluesky",
            packages: &["xyz.blueskyweb.app"],
            linux_apps: &["bluesky"],
            domain: Some("bsky.app"),
        },
        ServiceSeed {
            label: "Tumblr",
            packages: &["com.tumblr"],
            linux_apps: &["tumblr"],
            domain: Some("tumblr.com"),
        },
        // Messaging & Communities
        ServiceSeed {
            label: "Discord",
            packages: &["com.discord"],
            linux_apps: &["discord", "vesktop", "webcord"],
            domain: Some("discord.com"),
        },
        ServiceSeed {
            label: "Telegram",
            packages: &["org.telegram.messenger", "org.thunderdog.challegram"],
            linux_apps: &["telegram-desktop", "org.telegram.desktop"],
            domain: Some("telegram.org"),
        },
        ServiceSeed {
            label: "WhatsApp",
            packages: &["com.whatsapp", "com.whatsapp.w4b"],
            linux_apps: &["whatsapp-for-linux", "zapzap", "whatsie"],
            domain: Some("whatsapp.com"),
        },
        ServiceSeed {
            label: "Messenger",
            packages: &["com.facebook.orca"],
            linux_apps: &["caprine", "messenger"],
            domain: Some("messenger.com"),
        },
        // Video, Music & Live Streaming
        ServiceSeed {
            label: "YouTube",
            packages: &["com.google.android.youtube"],
            linux_apps: &["freetube"],
            domain: Some("youtube.com"),
        },
        ServiceSeed {
            label: "YouTube Music",
            packages: &["com.google.android.apps.youtube.music"],
            linux_apps: &["youtube-music"],
            domain: Some("music.youtube.com"),
        },
        ServiceSeed {
            label: "Twitch",
            packages: &["tv.twitch.android.app"],
            linux_apps: &["twitch", "chatterino"],
            domain: Some("twitch.tv"),
        },
        ServiceSeed {
            label: "Kick",
            packages: &["com.kick.mobile"],
            linux_apps: &["kick"],
            domain: Some("kick.com"),
        },
        ServiceSeed {
            label: "Netflix",
            packages: &["com.netflix.mediaclient"],
            linux_apps: &["netflix"],
            domain: Some("netflix.com"),
        },
        ServiceSeed {
            label: "Prime Video",
            packages: &["com.amazon.avod.thirdpartyclient"],
            linux_apps: &["primevideo"],
            domain: Some("primevideo.com"),
        },
        ServiceSeed {
            label: "Disney+",
            packages: &["com.disney.disneyplus"],
            linux_apps: &["disneyplus"],
            domain: Some("disneyplus.com"),
        },
        ServiceSeed {
            label: "Crunchyroll",
            packages: &["com.crunchyroll.crunchyroid"],
            linux_apps: &["crunchyroll"],
            domain: Some("crunchyroll.com"),
        },
        ServiceSeed {
            label: "Spotify",
            packages: &["com.spotify.music"],
            linux_apps: &["spotify"],
            domain: Some("spotify.com"),
        },
        // Dating
        ServiceSeed {
            label: "Tinder",
            packages: &["com.tinder"],
            linux_apps: &["tinder"],
            domain: Some("tinder.com"),
        },
        ServiceSeed {
            label: "Bumble",
            packages: &["com.bumble.app"],
            linux_apps: &["bumble"],
            domain: Some("bumble.com"),
        },
        ServiceSeed {
            label: "Hinge",
            packages: &["co.hinge.app"],
            linux_apps: &["hinge"],
            domain: Some("hinge.co"),
        },
        // Video Games & Game Launchers (PC + Mobile)
        ServiceSeed {
            label: "Steam",
            packages: &[
                "com.valvesoftware.android.steam.community",
                "com.valvesoftware.steamlink",
            ],
            linux_apps: &["steam"],
            domain: Some("steampowered.com"),
        },
        ServiceSeed {
            label: "League of Legends",
            packages: &["com.riotgames.league.wildrift"],
            linux_apps: &["leagueclient", "leagueoflegends"],
            domain: Some("leagueoflegends.com"),
        },
        ServiceSeed {
            label: "Valorant",
            packages: &["com.riotgames.mobile.leagueconnect"],
            linux_apps: &["valorant"],
            domain: Some("playvalorant.com"),
        },
        ServiceSeed {
            label: "Riot Client",
            packages: &["com.riotgames.legendsofruneterra"],
            linux_apps: &["riotclientservices"],
            domain: Some("riotgames.com"),
        },
        ServiceSeed {
            label: "Epic Games",
            packages: &["com.epicgames.portal", "com.epicgames.fortnite"],
            linux_apps: &["heroic", "epicgameslauncher"],
            domain: Some("epicgames.com"),
        },
        ServiceSeed {
            label: "Battle.net",
            packages: &["com.blizzard.messenger"],
            linux_apps: &["battlenet"],
            domain: Some("battle.net"),
        },
        ServiceSeed {
            label: "Lutris",
            packages: &[],
            linux_apps: &["lutris", "net.lutris.Lutris"],
            domain: Some("lutris.net"),
        },
        ServiceSeed {
            label: "Roblox",
            packages: &["com.roblox.client"],
            linux_apps: &["sober", "vinegar", "roblox-player"],
            domain: Some("roblox.com"),
        },
        ServiceSeed {
            label: "Minecraft",
            packages: &["com.mojang.minecraftpe"],
            linux_apps: &["minecraft-launcher", "prismlauncher"],
            domain: Some("minecraft.net"),
        },
        ServiceSeed {
            label: "Brawl Stars",
            packages: &["com.supercell.brawlstars"],
            linux_apps: &["brawlstars"],
            domain: Some("supercell.com"),
        },
        ServiceSeed {
            label: "Clash Royale",
            packages: &["com.supercell.clashroyale"],
            linux_apps: &["clashroyale"],
            domain: Some("clashroyale.com"),
        },
        ServiceSeed {
            label: "Clash of Clans",
            packages: &["com.supercell.clashofclans"],
            linux_apps: &["clashofclans"],
            domain: Some("clashofclans.com"),
        },
        ServiceSeed {
            label: "Genshin Impact",
            packages: &["com.miHoYo.GenshinImpact"],
            linux_apps: &["an-anime-game-launcher", "genshinimpact"],
            domain: Some("genshin.hoyoverse.com"),
        },
        ServiceSeed {
            label: "Call of Duty Mobile",
            packages: &["com.activision.callofduty.shooter"],
            linux_apps: &["callofduty"],
            domain: Some("callofduty.com"),
        },
        ServiceSeed {
            label: "PUBG Mobile",
            packages: &["com.tencent.ig"],
            linux_apps: &["pubg"],
            domain: Some("pubg.com"),
        },
        ServiceSeed {
            label: "Chess.com",
            packages: &["com.chess"],
            linux_apps: &["chess"],
            domain: Some("chess.com"),
        },
        // Gambling & Sports Betting
        ServiceSeed {
            label: "Winamax",
            packages: &["fr.winamax.android"],
            linux_apps: &["winamax"],
            domain: Some("winamax.fr"),
        },
        ServiceSeed {
            label: "Betclic",
            packages: &["com.betclic.sport"],
            linux_apps: &["betclic"],
            domain: Some("betclic.fr"),
        },
        ServiceSeed {
            label: "Unibet",
            packages: &["com.unibet.unibetpro"],
            linux_apps: &["unibet"],
            domain: Some("unibet.fr"),
        },
        ServiceSeed {
            label: "PokerStars",
            packages: &[
                "com.pyrsoftware.pokerstars.fr",
                "com.pyrsoftware.pokerstars.net",
            ],
            linux_apps: &["pokerstars"],
            domain: Some("pokerstars.com"),
        },
    ];

    ENTRIES
        .iter()
        .map(|entry| {
            let id = entry.domain.map(str::to_string).unwrap_or_else(|| {
                entry
                    .packages
                    .first()
                    .or_else(|| entry.linux_apps.first())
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
