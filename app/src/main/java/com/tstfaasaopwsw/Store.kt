package com.tstfaasaopwsw

import android.content.Context
import android.content.SharedPreferences
import com.tstfaasaopwsw.core.CoreStore
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Persistent state + self-commitment rules, Pluckeye-style:
 *   - TIGHTEN (block, raise the delay) = immediate.
 *   - LOOSEN (unblock, lower the delay) = deferred by the current delay; meanwhile the
 *     action is "pending" and stays locked.
 *
 * All domain state and rules live in the shared Rust [CoreStore] (persisted atomically to
 * `tst_core_state.json`), while [sp] is kept for Android-local metadata ([DownloadLog],
 * one-shot builtin seeding, and one-shot migration from legacy SharedPreferences).
 */
class Store private constructor(
    internal val sp: SharedPreferences,
    internal val core: CoreStore,
) {

    internal val pending = PendingQueue(sp, core)
    private val downloadLog = DownloadLog(sp)

    // --- state reads ---
    val delayMinutes: Long get() = core.snapshot().delayMinutes
    val blocked: Set<String> get() = core.snapshot().blockedApps.toSet()
    val known: Set<String> get() = core.knownApps().toSet()
    val installBlocked: Set<String> get() = core.installBlocked().toSet()
    fun isInstallBlocked(pkg: String): Boolean = pkg in installBlocked
    val blockedWeb: Set<String> get() = core.snapshot().blockedWeb.toSet()
    val enabledElements: Set<String> get() = core.snapshot().enabledElements.toSet()
    val firewallEnabled: Boolean get() = core.snapshot().firewallEnabled
    fun setFirewallEnabled(on: Boolean) = core.setFirewallEnabled(on)

    /**
     * Firewall lockdown: when on, the always-on VPN blocks all traffic if the filter fails
     * (maximum enforcement, but a filter bug cuts the network).
     */
    val firewallLockdown: Boolean get() = core.snapshot().firewallLockdown
    fun setFirewallLockdown(on: Boolean) = core.setFirewallLockdown(on)

    /** Remote cosmetic rules (fetched from GitHub, applied by the remotecosmetics extension). */
    val remoteCosmeticsEnabled: Boolean get() = core.snapshot().remoteCosmeticsEnabled
    fun setRemoteCosmeticsEnabled(on: Boolean) = core.setRemoteCosmeticsEnabled(on)

    /** False until the post-reinstall orphan thaw has run. */
    val repaired: Boolean get() = core.repaired()
    fun markRepaired() = core.markRepaired()

    // --- open tabs (delegated to Rust core) ---
    fun savedTabs(): List<String> = core.snapshot().savedTabs
    fun savedTabIndex(): Int = core.snapshot().savedTabIndex.toInt()
    fun saveTabs(urls: List<String>, current: Int) =
        core.saveTabs(urls, current.coerceAtLeast(0).toUInt())

    // --- history (delegated to Rust core) ---
    fun history(): List<String> = core.snapshot().history
    fun addHistory(url: String) = core.addHistory(url)
    fun clearHistory() = core.clearHistory()

    // --- bookmarks (delegated to Rust core) ---
    fun bookmarks(): List<Bookmarks.Entry> =
        core.snapshot().bookmarks.map { Bookmarks.Entry(it.url, it.title) }
    fun isBookmarked(url: String): Boolean = core.snapshot().bookmarks.any { it.url == url }
    fun addBookmark(url: String, title: String) = core.addBookmark(url, title)
    fun removeBookmark(url: String) = core.removeBookmark(url)

    // --- downloads (Android-local) ---
    fun downloads(): List<DownloadLog.Entry> = downloadLog.entries()
    fun addDownload(url: String, name: String) = downloadLog.add(url, name)
    fun clearDownloads() = downloadLog.clear()

    // --- pending actions (delegated to Rust core) ---
    fun pendingUnblockAt(pkg: String): Long? = core.snapshot().pendingUnblocks[pkg]
    fun pendingWebRemovalAt(pattern: String): Long? = core.snapshot().pendingWebRemovals[pattern]
    fun pendingElementAt(id: String): Long? = core.snapshot().pendingElements[id]
    fun pendingUnblocks(): Map<String, Long> = core.snapshot().pendingUnblocks
    fun pendingWebRemovals(): Map<String, Long> = core.snapshot().pendingWebRemovals
    fun pendingElements(): Map<String, Long> = core.snapshot().pendingElements
    fun pendingListRemovals(): Map<String, Long> = core.snapshot().pendingListRemovals
    fun pendingDelay(): Pair<Long, Long>? =
        core.snapshot().pendingDelay?.let { it.targetMinutes to it.effectiveMs }

    /** Effective instant of a pending schedule change (window or quota) for [key], or null. */
    fun pendingScheduleAt(key: String): Long? = core.snapshot().pendingSchedules[key]

    /** Applies due pending actions. Returns the next due instant. */
    fun mature(): Long? = core.mature()

    companion object {
        private const val STATE_FILE_NAME = "tst_core_state.json"
        private val instances = ConcurrentHashMap<String, Store>()

        fun get(context: Context): Store {
            val app = context.applicationContext
            val stateFile = File(app.filesDir, STATE_FILE_NAME)
            val key = stateFile.absolutePath
            return instances.computeIfAbsent(key) {
                val sp = app.getSharedPreferences("forcelist", Context.MODE_PRIVATE)
                val isFresh = !stateFile.exists()
                val core = CoreStore.open(key)
                if (isFresh) {
                    LegacyMigration.migrateIfNeeded(sp, core)
                }
                Store(sp, core)
            }
        }

        /** For unit tests: a Store backed by an isolated in-memory Rust [CoreStore]. */
        internal fun fromPrefs(sp: SharedPreferences) = Store(sp, CoreStore.inMemory())
    }
}

/** Saved bookmark entry of the embedded browser (persisted in the shared Rust core). */
object Bookmarks {
    data class Entry(val url: String, val title: String)
}
