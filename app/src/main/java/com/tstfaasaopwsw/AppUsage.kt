package com.tstfaasaopwsw

import android.app.AppOpsManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.os.Process
import java.util.Calendar

/**
 * System-measured foreground time per app, for the `app:` minutes quota. Reads
 * [UsageStatsManager], which needs the one-time "Usage access" grant (see [hasPermission]);
 * without it this reports 0, so an app quota simply does not enforce until granted.
 */
object AppUsage {

    fun hasPermission(context: Context): Boolean {
        val aom = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
        val op = AppOpsManager.OPSTR_GET_USAGE_STATS
        val mode = if (Build.VERSION.SDK_INT >= 29) {
            aom.unsafeCheckOpNoThrow(op, Process.myUid(), context.packageName)
        } else {
            @Suppress("DEPRECATION")
            aom.checkOpNoThrow(op, Process.myUid(), context.packageName)
        }
        return mode == AppOpsManager.MODE_ALLOWED
    }

    /** Exact foreground seconds today for [pkg] clipped to `[00:00, now]`. */
    fun foregroundSecondsToday(context: Context, pkg: String): Long {
        if (!hasPermission(context)) return 0L
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
            ?: return 0L
        val dayStart = startOfDayMillis()
        val now = System.currentTimeMillis()
        if (now <= dayStart) return 0L

        val events = runCatching { usm.queryEvents(dayStart, now) }.getOrNull() ?: return 0L
        val ev = UsageEvents.Event()
        var activeSinceMs: Long? = null
        var activeClassName: String? = null
        var totalMs = 0L

        while (events.hasNextEvent()) {
            events.getNextEvent(ev)
            val eventPkg = ev.packageName.orEmpty()
            val ts = ev.timeStamp.coerceIn(dayStart, now)
            when (ev.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> {
                    if (eventPkg == pkg) {
                        if (activeSinceMs == null) activeSinceMs = ts
                        activeClassName = ev.className
                    } else if (activeSinceMs != null) {
                        totalMs += (ts - activeSinceMs).coerceAtLeast(0L)
                        activeSinceMs = null
                        activeClassName = null
                    }
                }
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED -> {
                    if (eventPkg == pkg && activeSinceMs != null) {
                        val cls = ev.className
                        if (cls.isNullOrEmpty() || activeClassName.isNullOrEmpty() || cls == activeClassName) {
                            totalMs += (ts - activeSinceMs).coerceAtLeast(0L)
                            activeSinceMs = null
                            activeClassName = null
                        }
                    }
                }
                UsageEvents.Event.SCREEN_NON_INTERACTIVE,
                UsageEvents.Event.KEYGUARD_SHOWN -> {
                    if (activeSinceMs != null) {
                        totalMs += (ts - activeSinceMs).coerceAtLeast(0L)
                        activeSinceMs = null
                        activeClassName = null
                    }
                }
            }
        }
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        if (activeSinceMs != null && (power == null || power.isInteractive)) {
            totalMs += (now - activeSinceMs).coerceAtLeast(0L)
        }
        return (totalMs / 1000L).coerceAtLeast(0L)
    }

    private fun startOfDayMillis(): Long {
        val c = Calendar.getInstance().apply {
            set(Calendar.HOUR_OF_DAY, 0); set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0); set(Calendar.MILLISECOND, 0)
        }
        return c.timeInMillis
    }
}
