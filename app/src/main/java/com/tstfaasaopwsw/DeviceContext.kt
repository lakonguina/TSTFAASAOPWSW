package com.tstfaasaopwsw

import android.Manifest
import android.annotation.SuppressLint
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.LocationManager
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.BatteryManager
import android.os.Build
import androidx.core.content.ContextCompat
import kotlin.math.round
import org.json.JSONArray
import org.json.JSONObject

/**
 * Lightweight, zero-wakeup Android context collector emitting the canonical Telemetry v2
 * `extra.ctx` object (`network`, `power`, `audio`, `location`, `workspace`) shared with Linux.
 *
 * Privacy & battery invariants:
 * - Location uses `PASSIVE_PROVIDER` only (0% active GPS drain) and rounds to 3 decimals (~110 m).
 * - Bluetooth names come from `AudioManager.getDevices()` without scanning or extra permissions.
 */
object DeviceContext {

    private const val MAX_LOCATION_AGE_SEC = 1_800L // Ignore stale cached fixes > 30 min

    fun hasLocationPermission(context: Context): Boolean {
        val coarse = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_COARSE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED
        val fine = ContextCompat.checkSelfPermission(
            context,
            Manifest.permission.ACCESS_FINE_LOCATION,
        ) == PackageManager.PERMISSION_GRANTED
        return coarse || fine
    }

    fun snapshot(
        context: Context,
        openTabCount: Int = 0,
        audibleTabCount: Int = 0,
    ): JSONObject {
        val appCtx = context.applicationContext
        val ctx = JSONObject()

        ctx.put("network", collectNetwork(appCtx))
        collectPower(appCtx)?.let { ctx.put("power", it) }
        ctx.put("audio", collectAudio(appCtx, audibleTabCount > 0))
        collectPassiveLocation(appCtx)?.let { ctx.put("location", it) }

        if (openTabCount > 0 || audibleTabCount > 0) {
            val ws = JSONObject()
            if (openTabCount > 0) ws.put("openTabCount", openTabCount)
            if (audibleTabCount > 0) ws.put("audibleTabCount", audibleTabCount)
            ctx.put("workspace", ws)
        }
        return ctx
    }

    @Suppress("DEPRECATION")
    private fun collectNetwork(context: Context): JSONObject {
        val out = JSONObject()
        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        if (cm == null) {
            return out.put("type", "unknown")
        }
        var caps = runCatching { cm.getNetworkCapabilities(cm.activeNetwork) }.getOrNull()
        if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
            val underlying = runCatching {
                cm.allNetworks.mapNotNull { net ->
                    val c = cm.getNetworkCapabilities(net)
                    if (
                        c != null &&
                        !c.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                        c.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    ) {
                        c
                    } else {
                        null
                    }
                }.firstOrNull {
                    it.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
                        it.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) ||
                        it.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)
                }
            }.getOrNull()
            if (underlying != null) {
                caps = underlying
            }
        }
        val netType = when {
            caps == null -> "offline"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "unknown"
        }
        out.put("type", netType)
        if (caps != null) {
            out.put("metered", !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED))
        } else {
            runCatching { out.put("metered", cm.isActiveNetworkMetered) }
        }
        return out
    }

    private fun collectPower(context: Context): JSONObject? {
        val out = JSONObject()
        val bm = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val pct = bm?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY) ?: -1
        if (pct in 0..100) {
            out.put("batteryPct", pct)
        }
        val sticky = runCatching {
            context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        }.getOrNull()
        if (sticky != null) {
            val status = sticky.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
            val charging = status == BatteryManager.BATTERY_STATUS_CHARGING ||
                status == BatteryManager.BATTERY_STATUS_FULL
            out.put("charging", charging)
            if (!out.has("batteryPct")) {
                val level = sticky.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
                val scale = sticky.getIntExtra(BatteryManager.EXTRA_SCALE, -1)
                if (level >= 0 && scale > 0) {
                    out.put("batteryPct", ((level * 100) / scale).coerceIn(0, 100))
                }
            }
        }
        return if (out.length() > 0) out else null
    }

    private fun collectAudio(context: Context, browserAudible: Boolean): JSONObject {
        val out = JSONObject()
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val playing = browserAudible || (runCatching { am?.isMusicActive == true }.getOrDefault(false))
        out.put("playing", playing)

        val btNames = LinkedHashSet<String>()
        if (am != null) {
            runCatching {
                for (dev in am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                    val isBt = dev.type == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP ||
                        dev.type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
                        (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S &&
                            (dev.type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
                                dev.type == AudioDeviceInfo.TYPE_BLE_SPEAKER))
                    if (isBt) {
                        val name = dev.productName?.toString()?.trim()?.take(48).orEmpty()
                        if (name.isNotEmpty()) {
                            btNames.add(name)
                            if (btNames.size >= 4) break
                        }
                    }
                }
            }
        }
        if (btNames.isNotEmpty()) {
            val arr = JSONArray()
            for (n in btNames) arr.put(n)
            out.put("btDevices", arr)
        }

        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        if (nm != null) {
            runCatching {
                val filter = nm.currentInterruptionFilter
                val dnd = filter != NotificationManager.INTERRUPTION_FILTER_ALL &&
                    filter != NotificationManager.INTERRUPTION_FILTER_UNKNOWN
                out.put("dnd", dnd)
            }
        }
        return out
    }

    @SuppressLint("MissingPermission")
    private fun collectPassiveLocation(context: Context): JSONObject? {
        if (!hasLocationPermission(context)) return null
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
        val loc = runCatching { lm.getLastKnownLocation(LocationManager.PASSIVE_PROVIDER) }
            .getOrNull() ?: return null
        val ageSec = ((System.currentTimeMillis() - loc.time) / 1000L).coerceAtLeast(0L)
        if (ageSec > MAX_LOCATION_AGE_SEC) return null

        val lat = round(loc.latitude * 1000.0) / 1000.0
        val lon = round(loc.longitude * 1000.0) / 1000.0
        val out = JSONObject()
            .put("lat", lat)
            .put("lon", lon)
            .put("ageSec", ageSec)
        if (loc.hasSpeed()) {
            out.put("speedMps", round(loc.speed.toDouble() * 10.0) / 10.0)
        }
        return out
    }
}
