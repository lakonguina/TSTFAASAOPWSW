package com.dorabora

import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.os.PowerManager
import java.util.TimeZone
import org.json.JSONObject

internal data class UsageSweepResult(
    val events: List<JSONObject>,
    val nextOpenPkg: String?,
    val nextOpenStartMs: Long,
)

/**
 * Incrementally replays contiguous Android `UsageEvents` (`sinceMs`..`nowMs`) with carried-over
 * foreground app state so external Android app screen time and device unlocks are captured with
 * zero gaps and zero overlapping `eventId`s.
 */
internal object ExternalUsageSweeper {

    fun collect(
        context: Context,
        devId: String,
        sinceMs: Long,
        nowMs: Long,
        carriedPkg: String?,
        carriedStartMs: Long,
    ): UsageSweepResult {
        if (!AppUsage.hasPermission(context) || nowMs <= sinceMs + 1000L) {
            return UsageSweepResult(emptyList(), carriedPkg, carriedStartMs)
        }
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
            ?: return UsageSweepResult(emptyList(), null, 0L)
        val pm = context.packageManager
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val isInteractiveNow = power?.isInteractive ?: true
        val tz = TimeZone.getDefault().id
        val selfPkg = context.packageName
        val labelCache = HashMap<String, String>()
        val activeStart = LinkedHashMap<String, Long>()
        val activeClass = HashMap<String, String>()
        val out = ArrayList<JSONObject>()

        if (!carriedPkg.isNullOrBlank() && carriedPkg != selfPkg && carriedStartMs in (sinceMs - 60_000L)..nowMs) {
            activeStart[carriedPkg] = maxOf(carriedStartMs, sinceMs)
        }

        fun appLabelFor(pkg: String): String = labelCache.getOrPut(pkg) {
            runCatching {
                val info = pm.getApplicationInfo(pkg, 0)
                pm.getApplicationLabel(info).toString().trim()
            }.getOrDefault("").ifEmpty { pkg }
        }

        fun emitSplitSegments(pkg: String, startMs: Long, endMs: Long) {
            if (pkg.isBlank() || pkg == selfPkg) return
            var cursor = startMs.coerceAtLeast(sinceMs)
            val clampedEnd = endMs.coerceAtMost(nowMs)
            if (clampedEnd - cursor < 1000L) return
            val label = appLabelFor(pkg).take(120)
            while (cursor < clampedEnd) {
                val nextHour = ((cursor / 3_600_000L) + 1L) * 3_600_000L
                val segEnd = minOf(clampedEnd, nextHour)
                val durSec = ((segEnd - cursor) / 1000L).toInt()
                if (durSec in 1..86_400) {
                    val eventId = CloudHttpClient.sha256Hex32("android-usage|$devId|$pkg|$cursor|$segEnd")
                    out.add(
                        JSONObject()
                            .put("eventId", eventId)
                            .put("schemaVersion", 2)
                            .put("deviceId", devId)
                            .put("platform", "android")
                            .put("kind", "app")
                            .put("state", "active")
                            .put("startedAtMs", cursor)
                            .put("endedAtMs", segEnd)
                            .put("durationSec", durSec)
                            .put("timezone", tz)
                            .put("appId", pkg)
                            .put("appLabel", label),
                    )
                }
                cursor = segEnd
            }
        }

        fun closeAllAt(ts: Long, exceptPkg: String? = null) {
            val it = activeStart.entries.iterator()
            while (it.hasNext()) {
                val (openPkg, started) = it.next()
                if (openPkg == exceptPkg) continue
                if (ts > started) emitSplitSegments(openPkg, started, ts)
                it.remove()
                activeClass.remove(openPkg)
            }
        }

        val events = runCatching { usm.queryEvents(sinceMs, nowMs) }.getOrNull()
            ?: return UsageSweepResult(emptyList(), carriedPkg, carriedStartMs)
        val ev = UsageEvents.Event()
        var lastUnlockEmitMs = 0L
        while (events.hasNextEvent()) {
            events.getNextEvent(ev)
            val pkg = ev.packageName.orEmpty()
            val cls = ev.className.orEmpty()
            val ts = ev.timeStamp
            when (ev.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> {
                    if (pkg.isNotEmpty()) {
                        closeAllAt(ts, exceptPkg = pkg)
                        if (pkg != selfPkg) {
                            if (!activeStart.containsKey(pkg)) {
                                activeStart[pkg] = ts
                            }
                            if (cls.isNotEmpty()) {
                                activeClass[pkg] = cls
                            }
                        }
                    }
                }
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED -> {
                    val currentCls = activeClass[pkg]
                    if (cls.isNotEmpty() && !currentCls.isNullOrEmpty() && cls != currentCls) {
                        // Ignore stale pause/stop from an older activity within the same foreground app.
                    } else {
                        val started = activeStart.remove(pkg)
                        activeClass.remove(pkg)
                        if (started != null && ts > started) {
                            emitSplitSegments(pkg, started, ts)
                        }
                    }
                }
                UsageEvents.Event.SCREEN_NON_INTERACTIVE,
                UsageEvents.Event.KEYGUARD_SHOWN -> {
                    closeAllAt(ts)
                }
                UsageEvents.Event.SCREEN_INTERACTIVE,
                UsageEvents.Event.KEYGUARD_HIDDEN -> {
                    if (ts >= sinceMs && ts - lastUnlockEmitMs >= 5_000L) {
                        lastUnlockEmitMs = ts
                        val unlockSrc = if (ev.eventType == UsageEvents.Event.KEYGUARD_HIDDEN) {
                            "keyguard_hidden"
                        } else {
                            "screen_interactive"
                        }
                        val unlockExtra = JSONObject()
                            .put("unlock", JSONObject().put("source", unlockSrc))
                        if (nowMs - ts in 0L..60_000L) {
                            unlockExtra.put("ctx", DeviceContext.snapshot(context))
                        }
                        out.add(
                            JSONObject()
                                .put("eventId", CloudHttpClient.sha256Hex32("android-unlock|$devId|$ts"))
                                .put("schemaVersion", 2)
                                .put("deviceId", devId)
                                .put("platform", "android")
                                .put("kind", "unlock")
                                .put("state", "event")
                                .put("startedAtMs", ts)
                                .put("endedAtMs", ts)
                                .put("durationSec", 0)
                                .put("timezone", tz)
                                .put("extra", unlockExtra),
                        )
                    }
                }
            }
        }

        var nextOpenPkg: String? = null
        var nextOpenStartMs = 0L
        if (isInteractiveNow && activeStart.isNotEmpty()) {
            val latest = activeStart.entries.last()
            val started = latest.value
            if (nowMs > started && nowMs - started <= 6L * 3_600_000L) {
                emitSplitSegments(latest.key, started, nowMs)
                nextOpenPkg = latest.key
                nextOpenStartMs = nowMs
            }
        }
        return UsageSweepResult(out, nextOpenPkg, nextOpenStartMs)
    }
}
