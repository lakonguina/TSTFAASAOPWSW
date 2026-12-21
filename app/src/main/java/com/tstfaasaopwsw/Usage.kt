package com.tstfaasaopwsw

import java.util.Calendar

/**
 * Daily usage counters that enforce the per-rule minutes quota (see [Store.quotas]).
 * Delegated to the shared Rust core.
 */

/** Seconds spent today on the browser-measured facet [key] (web/elem). */
fun Store.usedSecondsToday(key: String): Int = core.usedSecondsToday(key)

/** Adds [secs] to today's counter for [key] (resetting first if the day rolled over). */
fun Store.addUsageSeconds(key: String, secs: Int) = core.addUsageSeconds(key, secs)

/** Overwrites today's counter for [key] with an absolute [secs]. */
fun Store.setUsageSeconds(key: String, secs: Int) = core.setUsageSeconds(key, secs)

/** A browser-measured (web/elem) quota that is set and already spent. */
fun Store.quotaExhausted(key: String): Boolean = core.quotaExhausted(key)

/** Seconds left on a browser-measured quota today (floored at 0), or null if no quota. */
fun Store.quotaRemainingSeconds(key: String): Int? = core.quotaRemainingSeconds(key)

/**
 * Counts one browser tick ([seconds]) against every web/elem quota facet that [url] is on.
 * Returns the elem ids (e.g. "x.com|Feed") whose quota is reached by *this* tick.
 */
fun Store.tickUsage(url: String, seconds: Int = 1): List<String> =
    core.tickUsage(url, seconds).newlyHiddenElements

/** Epoch millis of the next local midnight, when all daily counters reset. */
fun nextMidnightMillis(): Long {
    val c = Calendar.getInstance().apply {
        add(Calendar.DAY_OF_YEAR, 1)
        set(Calendar.HOUR_OF_DAY, 0)
        set(Calendar.MINUTE, 0)
        set(Calendar.SECOND, 0)
        set(Calendar.MILLISECOND, 0)
    }
    return c.timeInMillis
}
