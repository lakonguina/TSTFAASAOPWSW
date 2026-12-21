package com.tstfaasaopwsw

import com.tstfaasaopwsw.core.FfiWindow

/**
 * "Tighten / loosen" mutations of [Store]. Tightening is immediate; loosening with a
 * delay > 0 goes through the Rust core's `PendingQueue` instead of acting right away.
 */

// --- per-list reflection delay ---

/** A list's own delay (minutes), or null when it inherits the general delay. */
fun Store.listDelayMinutes(listId: String): Long? = core.snapshot().listDelays[listId]

internal fun Store.setListDelay(listId: String, minutes: Long?) =
    core.setListDelayDirect(listId, minutes)

/** The delay (minutes) that governs a list's rules: its own override, else the general delay. */
fun Store.effectiveDelayMin(listId: String): Long = core.effectiveDelayMin(listId)

/** Minutes of delay that govern loosening [key]: its list's override, else the general delay. */
internal fun Store.effectiveDelayFor(key: String): Long = core.effectiveDelayFor(key)

/**
 * Change a list's delay override ([minutes] null = inherit the general delay). The change
 * itself obeys the GENERAL delay.
 */
fun Store.requestListDelay(listId: String, minutes: Long?) =
    core.requestListDelay(listId, minutes)

/** Effective instant a pending list-delay lowering matures, or null. */
fun Store.pendingListDelayAt(listId: String): Long? = core.snapshot().pendingListDelays[listId]

// --- apps (block = freeze + prevent return via reinstall) ---
fun Store.block(pkg: String) = core.blockApp(pkg)
fun Store.unblock(pkg: String) = core.unblockApp(pkg)

// --- web ---
fun Store.blockWeb(pattern: String) = core.blockWeb(pattern)
fun Store.unblockWeb(pattern: String) = core.unblockWeb(pattern)

// --- hideable elements (enabling = tighten/immediate; disabling = loosen/deferred) ---
fun Store.enableElement(id: String) = core.enableElement(id)
fun Store.disableElement(id: String) = core.disableElement(id)

// --- delay (raising = immediate; lowering = deferred) ---
fun Store.requestDelay(newMin: Long) = core.requestDelay(newMin)

// --- daily schedule: a facet's or a list's allowed hours + daily minutes limit ---

/**
 * Requested allowed-hours change for [key]. Narrowing or leaving the window unchanged applies
 * now; widening it (allowing any minute it blocked before) defers by the governing delay.
 */
fun Store.requestWindow(key: String, window: Window?) =
    core.requestWindow(key, window?.let { FfiWindow(it.startMin, it.endMin) })

/**
 * Requested daily-limit change for [key]. A smaller limit applies now; raising it or removing
 * it (unlimited) defers by the governing delay.
 */
fun Store.requestQuota(key: String, minutes: Int?) = core.requestQuota(key, minutes)
