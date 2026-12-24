package com.tstfaasaopwsw

import android.content.SharedPreferences
import com.tstfaasaopwsw.core.CoreStore

/**
 * One-shot migration from the pre-Rust Android [SharedPreferences] ("forcelist") into the
 * shared Rust [CoreStore] JSON format. Runs once when `tst_core_state.json` does not exist
 * yet so existing Android installations keep every rule, list, schedule, delay, imported
 * blocklist, pending action, bookmark, tab, and history entry intact.
 */
internal object LegacyMigration {

    private const val SEP = "\u001F"
    private val VALID_PENDING_KINDS = setOf("UB", "DD", "WR", "ED", "LR", "LD", "WS", "QS")

    private const val KEY_MIGRATED = "legacy_migrated_v1"

    fun migrateIfNeeded(sp: SharedPreferences, core: CoreStore) {
        if (sp.getBoolean(KEY_MIGRATED, false)) return
        val allEntries = sp.all
        if (allEntries.isEmpty()) return

        // Check whether any legacy domain key exists before importing.
        val hasLegacyState = allEntries.keys.any { key ->
            key in LEGACY_DOMAIN_KEYS || key.startsWith("imp:") || key.startsWith("impts:")
        }
        if (!hasLegacyState) return

        val json = buildStateJson(sp, allEntries)
        runCatching { core.importJson(json) }.onSuccess {
            sp.edit().putBoolean(KEY_MIGRATED, true).apply()
        }
    }

    internal fun buildStateJson(sp: SharedPreferences, allEntries: Map<String, *>): String {
        val delayMinutes = sp.getLong("delayMin", 0L)
        val blockedApps = stringSet(sp, "blocked")
        val knownApps = stringSet(sp, "known")
        val installBlocked = stringSet(sp, "installBlock")
        val blockedWeb = stringSet(sp, "web")
        val enabledElements = stringSet(sp, "elements")
        val userRules = stringSet(sp, "userRules")
        val firewallEnabled = sp.getBoolean("firewall", false)
        val firewallLockdown = sp.getBoolean("firewallLockdown", false)
        val remoteCosmeticsEnabled = sp.getBoolean("remoteCosmetics", true)
        val repaired = sp.getBoolean("repaired", false)

        val pending = stringSet(sp, "pending").mapNotNull { row ->
            val p = row.split(SEP)
            val ms = p.getOrNull(2)?.toLongOrNull()
            if (p.size == 3 && p[0] in VALID_PENDING_KINDS && ms != null) {
                Triple(p[0], p[1], ms)
            } else {
                null
            }
        }

        val tightenAt = parseLongMap(stringSet(sp, "tightenAt"))
        val listDelays = parseLongMap(stringSet(sp, "listDelay"))
        val quotas = parseIntMap(stringSet(sp, "quotas"))
        val windows = stringSet(sp, "windows").mapNotNull { row ->
            val p = row.split(SEP)
            val start = p.getOrNull(1)?.toIntOrNull()
            val end = p.getOrNull(2)?.toIntOrNull()
            if (p.size == 3 && start != null && end != null) p[0] to (start to end) else null
        }.toMap()

        val usageDay = sp.getInt("usageDay", 0)
        val usageSeconds = parseIntMap(stringSet(sp, "usage"))

        val ruleLists = stringSet(sp, "ruleLists").mapNotNull { row ->
            val p = row.split(SEP)
            if (p.size >= 3) {
                RuleList(p[0], p[1], p[2] == "1", p.getOrNull(3)?.ifEmpty { null })
            } else {
                null
            }
        }

        val ruleMembers = stringSet(sp, "ruleMembers").mapNotNull { row ->
            val p = row.split(SEP)
            if (p.size == 2) p[0] to p[1] else null
        }.toMap()

        val importedDomains = mutableMapOf<String, List<String>>()
        val importedLastRefresh = mutableMapOf<String, Long>()
        for ((key, value) in allEntries) {
            if (key.startsWith("imp:") && value is String && value.isNotEmpty()) {
                val listId = key.removePrefix("imp:")
                val domains = value.split('\n').filter { it.isNotEmpty() }.distinct().sorted()
                if (domains.isNotEmpty()) importedDomains[listId] = domains
            } else if (key.startsWith("impts:") && value is Long) {
                importedLastRefresh[key.removePrefix("impts:")] = value
            }
        }

        val services = stringSet(sp, "services").mapNotNull { row ->
            val p = row.split(SEP)
            if (p.size != 4) return@mapNotNull null
            val pkgs = p[2].split(",").map { it.trim() }.filter { it.isNotEmpty() }
            ServiceDef(p[0], p[1], pkgs, p[3].ifEmpty { null })
        }

        val savedTabs = sp.getString("tabsUrls", "").orEmpty().split('\n').filter { it.isNotEmpty() }
        val savedTabIndex = sp.getInt("tabCurrent", 0).coerceAtLeast(0)
        val history = sp.getString("history", "").orEmpty().split('\n').filter { it.isNotEmpty() }
        val bookmarks = sp.getString("bookmarks", "").orEmpty().split('\n')
            .filter { it.isNotEmpty() }
            .map { row ->
                val p = row.split(SEP)
                p[0] to p.getOrNull(1).orEmpty()
            }

        val sb = StringBuilder(2048)
        sb.append('{')
        sb.append("\"schema_version\":1,")
        sb.append("\"delay_minutes\":").append(delayMinutes).append(',')
        sb.append("\"blocked_apps\":").append(jsonStringList(blockedApps)).append(',')
        sb.append("\"known_apps\":").append(jsonStringList(knownApps)).append(',')
        sb.append("\"install_blocked\":").append(jsonStringList(installBlocked)).append(',')
        sb.append("\"blocked_web\":").append(jsonStringList(blockedWeb)).append(',')
        sb.append("\"enabled_elements\":").append(jsonStringList(enabledElements)).append(',')
        sb.append("\"user_rules\":").append(jsonStringList(userRules)).append(',')
        sb.append("\"firewall_enabled\":").append(firewallEnabled).append(',')
        sb.append("\"firewall_lockdown\":").append(firewallLockdown).append(',')
        sb.append("\"remote_cosmetics_enabled\":").append(remoteCosmeticsEnabled).append(',')
        sb.append("\"repaired\":").append(repaired).append(',')

        sb.append("\"pending\":[")
        pending.forEachIndexed { idx, (kind, payload, ms) ->
            if (idx > 0) sb.append(',')
            sb.append("{\"kind\":").append(jsonString(kind))
            sb.append(",\"payload\":").append(jsonString(payload))
            sb.append(",\"effective_ms\":").append(ms).append('}')
        }
        sb.append("],")

        sb.append("\"tighten_at\":").append(jsonLongMap(tightenAt)).append(',')
        sb.append("\"list_delays\":").append(jsonLongMap(listDelays)).append(',')

        sb.append("\"windows\":{")
        var wFirst = true
        for ((k, win) in windows) {
            if (!wFirst) sb.append(',')
            wFirst = false
            sb.append(jsonString(k)).append(":{\"start_min\":").append(win.first)
                .append(",\"end_min\":").append(win.second).append('}')
        }
        sb.append("},")

        sb.append("\"quotas\":").append(jsonIntMap(quotas)).append(',')
        sb.append("\"usage_day\":").append(usageDay).append(',')
        sb.append("\"usage_seconds\":").append(jsonIntMap(usageSeconds)).append(',')

        sb.append("\"rule_lists\":[")
        ruleLists.forEachIndexed { idx, list ->
            if (idx > 0) sb.append(',')
            sb.append("{\"id\":").append(jsonString(list.id))
            sb.append(",\"name\":").append(jsonString(list.name))
            sb.append(",\"is_default\":").append(list.isDefault)
            sb.append(",\"source_url\":").append(list.sourceUrl?.let(::jsonString) ?: "null")
            sb.append('}')
        }
        sb.append("],")

        sb.append("\"rule_members\":").append(jsonStringMap(ruleMembers)).append(',')

        sb.append("\"imported_domains\":{")
        var iFirst = true
        for ((listId, domains) in importedDomains) {
            if (!iFirst) sb.append(',')
            iFirst = false
            sb.append(jsonString(listId)).append(':').append(jsonStringList(domains))
        }
        sb.append("},")

        sb.append("\"imported_last_refresh\":").append(jsonLongMap(importedLastRefresh)).append(',')

        sb.append("\"services\":[")
        services.forEachIndexed { idx, svc ->
            if (idx > 0) sb.append(',')
            sb.append("{\"id\":").append(jsonString(svc.id))
            sb.append(",\"label\":").append(jsonString(svc.label))
            sb.append(",\"packages\":").append(jsonStringList(svc.packages))
            sb.append(",\"linux_apps\":[]")
            sb.append(",\"domain\":").append(svc.domain?.let(::jsonString) ?: "null")
            sb.append('}')
        }
        sb.append("],")

        sb.append("\"saved_tabs\":").append(jsonStringList(savedTabs)).append(',')
        sb.append("\"saved_tab_index\":").append(savedTabIndex).append(',')
        sb.append("\"history\":").append(jsonStringList(history)).append(',')

        sb.append("\"bookmarks\":[")
        bookmarks.forEachIndexed { idx, (url, title) ->
            if (idx > 0) sb.append(',')
            sb.append("{\"url\":").append(jsonString(url))
            sb.append(",\"title\":").append(jsonString(title)).append('}')
        }
        sb.append("]}")
        return sb.toString()
    }

    private fun stringSet(sp: SharedPreferences, key: String): Set<String> =
        sp.getStringSet(key, emptySet())?.toSet() ?: emptySet()

    private fun parseLongMap(rows: Set<String>): Map<String, Long> =
        rows.mapNotNull { row ->
            val p = row.split(SEP)
            if (p.size == 2) p[1].toLongOrNull()?.let { p[0] to it } else null
        }.toMap()

    private fun parseIntMap(rows: Set<String>): Map<String, Int> =
        rows.mapNotNull { row ->
            val p = row.split(SEP)
            if (p.size == 2) p[1].toIntOrNull()?.let { p[0] to it } else null
        }.toMap()

    private fun jsonString(value: String): String {
        val out = StringBuilder(value.length + 2)
        out.append('"')
        for (ch in value) {
            when (ch) {
                '\\' -> out.append("\\\\")
                '"' -> out.append("\\\"")
                '\b' -> out.append("\\b")
                '\u000C' -> out.append("\\f")
                '\n' -> out.append("\\n")
                '\r' -> out.append("\\r")
                '\t' -> out.append("\\t")
                else -> if (ch.code < 0x20) {
                    out.append("\\u%04x".format(ch.code))
                } else {
                    out.append(ch)
                }
            }
        }
        out.append('"')
        return out.toString()
    }

    private fun jsonStringList(items: Collection<String>): String =
        items.joinToString(prefix = "[", postfix = "]", separator = ",") { jsonString(it) }

    private fun jsonStringMap(map: Map<String, String>): String =
        map.entries.joinToString(prefix = "{", postfix = "}", separator = ",") { (k, v) ->
            "${jsonString(k)}:${jsonString(v)}"
        }

    private fun jsonLongMap(map: Map<String, Long>): String =
        map.entries.joinToString(prefix = "{", postfix = "}", separator = ",") { (k, v) ->
            "${jsonString(k)}:$v"
        }

    private fun jsonIntMap(map: Map<String, Int>): String =
        map.entries.joinToString(prefix = "{", postfix = "}", separator = ",") { (k, v) ->
            "${jsonString(k)}:$v"
        }

    private val LEGACY_DOMAIN_KEYS = setOf(
        "delayMin",
        "blocked",
        "known",
        "installBlock",
        "web",
        "elements",
        "userRules",
        "firewall",
        "firewallLockdown",
        "remoteCosmetics",
        "repaired",
        "pending",
        "tightenAt",
        "listDelay",
        "windows",
        "quotas",
        "usage",
        "usageDay",
        "ruleLists",
        "ruleMembers",
        "services",
        "tabsUrls",
        "tabCurrent",
        "history",
        "bookmarks",
    )
}
