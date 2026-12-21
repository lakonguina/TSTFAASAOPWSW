package com.tstfaasaopwsw

/**
 * Lists ("playlists") that organise rules, Spotify-style. Delegated to the shared Rust core.
 */
data class RuleList(
    val id: String,
    val name: String,
    val isDefault: Boolean,
    val sourceUrl: String? = null,
) {
    /** An imported blocklist (domains fetched from [sourceUrl]), not a hand-built list. */
    val imported: Boolean get() = sourceUrl != null
}

const val DEFAULT_LIST_ID = "default"

fun Store.ruleLists(): List<RuleList> =
    core.snapshot().ruleLists.map { RuleList(it.id, it.name, it.isDefault, it.sourceUrl) }

fun Store.createList(name: String, sourceUrl: String? = null): String =
    core.createList(name, sourceUrl)

fun Store.renameList(id: String, name: String) = core.renameList(id, name)

/** Deletes a list (not the default); its rules fall back to the default list. */
fun Store.deleteList(id: String) = core.deleteList(id)

/**
 * Removing an imported blocklist unblocks thousands of domains at once, so it is a loosening
 * and defers under the reflection delay.
 */
fun Store.removeImportedList(id: String) = core.removeImportedList(id)

/** Effective instant a pending imported-list removal matures, or null. */
fun Store.pendingImportRemovalAt(id: String): Long? = core.snapshot().pendingListRemovals[id]

/** The list a facet belongs to; the default list when it was never assigned elsewhere. */
fun Store.listIdOf(facet: String): String =
    core.snapshot().listMembers.entries.firstOrNull { facet in it.value }?.key ?: DEFAULT_LIST_ID

fun Store.assignToList(facet: String, listId: String) = core.assignToList(facet, listId)

/** Drops a facet's list membership (used when its rule is deleted). */
fun Store.unassign(facet: String) = core.unassign(facet)

/** Every facet that currently has a rule of any kind (block, feed hide, window or quota). */
fun Store.activeFacets(): Set<String> =
    core.snapshot().listMembers.values.flatten().toSet()

/** The rules filed under [listId]. */
fun Store.membersOf(listId: String): List<String> =
    core.snapshot().listMembers[listId] ?: emptyList()

/** Every app package under any rule — the set the app-apply loop must iterate to suspend. */
fun Store.allAppFacets(): Set<String> =
    activeFacets().filter { it.startsWith("app:") }.map { it.removePrefix("app:") }.toSet()

// --- list-level schedule (window + shared quota), keyed "list:<id>" ---

/** The schedule key for a list's own window/quota. */
fun listKey(listId: String) = "list:$listId"

/** Seconds spent today across all of a list's members (its shared budget). */
fun Store.listUsedSeconds(listId: String): Int = core.listUsedSeconds(listId)

/** Seconds left on a list's shared quota today (floored at 0), or null if the list has none. */
fun Store.listQuotaRemainingSeconds(listId: String): Int? =
    core.listQuotaRemainingSeconds(listId)

/** A facet's list closes it right now via the list window (any member) or its shared quota. */
fun Store.listBlocksFacet(facet: String, nowMin: Int, quotaCounts: Boolean): Boolean =
    core.listBlocksFacetAt(facet, nowMin, quotaCounts)

/** App packages that are members of a list carrying a shared quota (for usage metering). */
fun Store.quotaListAppPackages(): Set<String> {
    val snap = core.snapshot()
    return snap.listMembers.entries
        .filter { (listId, _) -> snap.quotas.containsKey(listKey(listId)) }
        .flatMap { (_, members) -> members }
        .filter { it.startsWith("app:") }
        .map { it.removePrefix("app:") }
        .toSet()
}
