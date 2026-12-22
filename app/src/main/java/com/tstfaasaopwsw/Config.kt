package com.tstfaasaopwsw

object Config {

    /**
     * PUBLIC GitHub repo the app auto-updates from (OWNER/REPO). The updater reads
     * `releases/latest` and installs the APK when tag `vN` is newer than
     * [BuildConfig.VERSION_CODE]. Change this if the repo moves.
     */
    const val githubRepo = "lakonguina/TSTFAASAOPWSW"

    /** Quick choices for the delay picker (minutes); a free field allows any other value. */
    val delayChoicesMinutes: List<Long> = listOf(0, 5, 10, 20, 30, 60, 120, 360, 720, 1440)

    /**
     * Ready-made domain blocklists to import (label -> raw hosts-file URL). A `hosts` format
     * (`0.0.0.0 domain`) or a plain domain-per-line list both parse. Any other URL works too.
     */
    val blocklistPresets: List<Pair<String, String>> = listOf(
        "No porn" to "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/porn-only/hosts",
        "No gambling" to "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/gambling-only/hosts",
        "No social" to "https://raw.githubusercontent.com/StevenBlack/hosts/master/alternates/social-only/hosts",
    )

    fun formatDelay(min: Long): String = when {
        min <= 0L -> "none"
        min == 1L -> "1 min (test)"
        min < 60L -> "$min min"
        min % 60L == 0L -> "${min / 60} h"
        else -> "${min / 60} h ${min % 60}"
    }

    /**
     * One hideable element, backed by a bundled CSS/JS rule [extId] embedded in `tst_core`
     * and injected at `document_start` on [site]. [name] labels the UI toggle.
     */
    data class ElementRule(val site: String, val name: String, val extId: String) {
        /** Stable id used as the enabled-set key and the toggle key. */
        val id: String get() = "$site|$name"
    }

    /**
     * Built-in catalog of hideable elements. Each rule (`rules/<extId>`) is embedded in
     * `tst_core` and injected into Chromium at `document_start`: sitewide rules ship a
     * `hide.css`, path-scoped ones a `hide.js` (watches SPA navigation, hides only on the
     * named paths). Selectors lean on stable hooks (custom elements, `data-testid`, `role`,
     * real `<article>` tags) so they survive localisation and class-name churn.
     */
    val elementCatalog: List<ElementRule> = listOf(
        // X / Twitter
        ElementRule("x.com", "Feed", "feedx"),
        ElementRule("x.com", "Right sidebar", "sidebarx"),
        ElementRule("x.com", "Explore page", "xexplore"),
        // YouTube
        ElementRule("youtube.com", "Home feed", "ytfeed"),
        ElementRule("youtube.com", "Thumbnails", "ytthumbs"),
        ElementRule("youtube.com", "Shorts", "ytshorts"),
        ElementRule("youtube.com", "Comments", "ytcomments"),
        ElementRule("youtube.com", "Up-next sidebar", "ytrelated"),
        // Reddit
        ElementRule("reddit.com", "Home feed", "rdfeed"),
        // Instagram
        ElementRule("instagram.com", "Home feed", "igfeed"),
        ElementRule("instagram.com", "Explore page", "igexplore"),
        ElementRule("instagram.com", "Reels page", "igreels"),
        // TikTok
        ElementRule("tiktok.com", "For You feed", "ttforyou"),
        // Facebook
        ElementRule("facebook.com", "Feed", "fbfeed"),
        ElementRule("facebook.com", "Marketplace", "fbmarket"),
    )

    /**
     * A service groups, under one name, the app [packages] and the website [domain] of
     * the same product (e.g. Twitter: com.twitter.android + x.com). The services list is
     * built from this catalog so a service shows even when its app is not installed,
     * letting its web rules be set in advance. [domain] null = app with no known site.
     */
    data class Service(val label: String, val packages: List<String>, val domain: String?)

    val catalog: List<Service> = listOf(
        Service("Google", listOf("com.google.android.googlequicksearchbox"), "google.com"),
        Service("YouTube", listOf("com.google.android.youtube"), "youtube.com"),
        Service("Instagram", listOf("com.instagram.android"), "instagram.com"),
        Service("Twitter / X", listOf("com.twitter.android"), "x.com"),
        Service("TikTok", listOf("com.zhiliaoapp.musically"), "tiktok.com"),
        Service("Facebook", listOf("com.facebook.katana"), "facebook.com"),
        Service("Reddit", listOf("com.reddit.frontpage"), "reddit.com"),
        Service("Snapchat", listOf("com.snapchat.android"), "snapchat.com"),
    )

    /** Hideable surfaces (feed, navbar…) bound to a given site domain. */
    fun elementsFor(domain: String): List<ElementRule> = elementCatalog.filter { it.site == domain }
}
