package com.tstfaasaopwsw

import android.content.Context
import com.tstfaasaopwsw.core.parseBlocklist as coreParseBlocklist
import com.tstfaasaopwsw.core.suffixMatch as coreSuffixMatch

/**
 * Imported domain blocklists (e.g. a "no porn" hosts list from GitHub). Storage, parsing,
 * caching and label-walk matching all run in the shared Rust core.
 */
object ImportCache {
    /** No-op retained for callers/tests; the Rust core invalidates its own cache on write. */
    fun invalidate() {}
}

fun Store.importDomains(listId: String): Set<String> = core.importDomains(listId).toSet()

fun Store.importCount(listId: String): Int =
    core.snapshot().listImportCounts[listId]?.toInt() ?: 0

fun Store.setImportDomains(listId: String, domains: Set<String>) =
    core.setImportDomains(listId, domains.toList())

fun Store.clearImportDomains(listId: String) = core.setImportDomains(listId, emptyList())

private const val REFRESH_INTERVAL_MS = 24 * 3_600_000L

private fun Store.lastRefresh(listId: String): Long = core.lastImportRefresh(listId)
private fun Store.markRefreshed(listId: String) = core.markImportRefreshed(listId)

/**
 * Re-fetches every imported blocklist whose source hasn't been pulled in [REFRESH_INTERVAL_MS],
 * off the main thread.
 */
object ImportedLists {
    fun refreshInBackground(context: Context) {
        val app = context.applicationContext
        Thread { runCatching { refresh(app) } }.apply { isDaemon = true }.start()
    }

    /** Asset-bundled blocklist the app ships with and seeds once (see [seedBuiltins]). */
    private const val NITTER_ASSET = "blocklists/nitter.txt"
    private const val NITTER_SEEDED = "nitterSeeded"
    val nitterSourceUrl
        get() = "https://raw.githubusercontent.com/${Config.githubRepo}/main/$NITTER_ASSET"

    fun seedBuiltins(context: Context) {
        val store = Store.get(context)
        if (store.sp.getBoolean(NITTER_SEEDED, false)) return
        store.sp.edit().putBoolean(NITTER_SEEDED, true).apply()
        val domains = runCatching {
            context.assets.open(NITTER_ASSET).bufferedReader().use { parseBlocklist(it.readText()) }
        }.getOrDefault(emptySet())
        if (domains.isEmpty()) return
        val id = store.createList("Nitter instances", nitterSourceUrl)
        store.setImportDomains(id, domains)
        PolicyManager.reconcile(context)
    }

    private fun refresh(context: Context) {
        val store = Store.get(context)
        val now = System.currentTimeMillis()
        var changed = false
        for (list in store.ruleLists().filter { it.imported }) {
            val url = list.sourceUrl ?: continue
            if (now - store.lastRefresh(list.id) < REFRESH_INTERVAL_MS) continue
            store.markRefreshed(list.id)
            val domains = Downloads.getText(url)?.let { parseBlocklist(it) } ?: continue
            if (domains.isEmpty()) continue
            if (domains != store.importDomains(list.id)) {
                store.setImportDomains(list.id, domains)
                changed = true
            }
        }
        if (changed) PolicyManager.reconcile(context)
    }
}

/** Every blocked domain across all imported lists, as one set. */
fun Store.allImportedDomains(): Set<String> = core.allImportedDomains().toSet()

/** True when [host] (or any parent domain) is in the imported blocklists. O(labels). */
fun Store.isDomainImportBlocked(host: String): Boolean = core.isDomainImportBlocked(host)

/** True when the imported blocklists cover [url]'s host. */
fun Store.isUrlImportBlocked(url: String): Boolean = core.isUrlImportBlocked(url)

/** Walks a host up its labels (a.b.c -> a.b.c, b.c, c) testing each against [set]. */
fun suffixMatch(host: String, set: Set<String>): Boolean = coreSuffixMatch(host, set.toList())

/** Parses a hosts-file / domain-list blocklist into bare domains via the Rust core. */
fun parseBlocklist(text: String): Set<String> = coreParseBlocklist(text).toSet()
