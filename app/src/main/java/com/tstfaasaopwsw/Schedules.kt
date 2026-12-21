package com.tstfaasaopwsw

import com.tstfaasaopwsw.core.FfiWindow
import java.util.Calendar

/**
 * Per-rule daily "allowed window": the app, site or feed is reachable only between
 * [startMin] and [endMin] (minutes of the day) and blocked the rest of the time. An
 * overnight window ([endMin] <= [startMin]) wraps past midnight. No window = no time limit.
 */
data class Window(val startMin: Int, val endMin: Int) {
    fun allows(nowMin: Int): Boolean =
        if (startMin <= endMin) nowMin in startMin until endMin
        else nowMin >= startMin || nowMin < endMin
}

object ScheduleKeys {
    fun app(pkg: String) = "app:$pkg"
    fun web(domain: String) = "web:$domain"
    fun elem(id: String) = "elem:$id"
}

/** Daily allowed minutes per facet (same keys as the windows). */
fun Store.quotas(): Map<String, Int> = core.snapshot().quotas

fun Store.quotaFor(key: String): Int? = core.snapshot().quotas[key]

fun Store.setQuota(key: String, minutes: Int?) = core.setQuotaDirect(key, minutes)

fun Store.windows(): Map<String, Window> =
    core.snapshot().windows.mapValues { Window(it.value.startMin, it.value.endMin) }

fun Store.windowFor(key: String): Window? =
    core.snapshot().windows[key]?.let { Window(it.startMin, it.endMin) }

fun Store.setWindow(key: String, window: Window?) =
    core.setWindowDirect(key, window?.let { FfiWindow(it.startMin, it.endMin) })

fun Store.effectiveBlockedApps(nowMin: Int = nowMinuteOfDay()): Set<String> =
    core.effectiveBlockedAppsAt(nowMin).toSet()

fun Store.effectiveBlockedWeb(nowMin: Int = nowMinuteOfDay()): Set<String> =
    core.effectiveBlockedWebAt(nowMin).toSet()

fun Store.effectiveEnabledElements(nowMin: Int = nowMinuteOfDay()): Set<String> =
    core.effectiveEnabledElementsAt(nowMin).toSet()

fun Store.windowedAppPackages(): Set<String> =
    windows().keys.filter { it.startsWith("app:") }.map { it.removePrefix("app:") }.toSet()

/**
 * Domains the firewall closes to every other app, so a controlled site is reachable only
 * through our own (VPN-excluded) browser.
 */
fun Store.controlledDomains(): Set<String> = core.controlledDomains().toSet()

/**
 * Fast zero-copy firewall check inside the shared Rust core: true when [domain] is covered
 * by [controlledDomains] or any imported blocklist (cached `O(labels)` HashSet in Rust).
 */
fun Store.isDomainBlockedForFirewall(domain: String): Boolean =
    core.isDomainBlockedForFirewall(domain)

/** Epoch millis of the next window edge (any start or end), when the effective state flips. */
fun Store.nextWindowBoundaryMillis(): Long? = core.nextWindowBoundaryMs()

private fun nowMinuteOfDay(): Int {
    val c = Calendar.getInstance()
    return c.get(Calendar.HOUR_OF_DAY) * 60 + c.get(Calendar.MINUTE)
}
