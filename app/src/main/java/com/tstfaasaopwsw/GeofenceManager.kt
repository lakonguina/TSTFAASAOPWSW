package com.tstfaasaopwsw

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.location.Location
import android.location.LocationManager
import android.net.Uri

/**
 * Arms / disarms each list's home [Zone] with the platform proximity alert
 * ([LocationManager.addProximityAlert]) — AOSP since API 1, no Google Play Services, so it
 * works on a reset, account-less Device Owner phone. The OS watches each radius and wakes
 * [GeofenceReceiver] on a crossing; nothing polls between crossings, so the battery cost is
 * the system's, not ours.
 *
 * A proximity alert does not survive a reboot, so [PolicyManager.reconcile] re-arms every
 * tick/boot. Arming also seeds each zone's in/out state from the last known fix, so a zone set
 * while already at home blocks at once instead of waiting for the first crossing.
 */
object GeofenceManager {

    const val ACTION = "com.tstfaasaopwsw.PROXIMITY"
    const val EXTRA_KEY = "zoneKey"
    private const val SP_ARMED = "geoArmed"

    private fun pendingIntent(context: Context, key: String): PendingIntent {
        val intent = Intent(context, GeofenceReceiver::class.java)
            .setAction(ACTION)
            .setData(Uri.parse("zone:$key")) // distinct intent per key (extras don't affect identity)
            .putExtra(EXTRA_KEY, key)
        return PendingIntent.getBroadcast(
            context, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    /** Re-arm to match the stored zones (idempotent): clear removed ones, add current ones. */
    fun sync(context: Context) {
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return
        val store = Store.get(context)
        val sp = context.applicationContext.getSharedPreferences("forcelist", Context.MODE_PRIVATE)
        val previouslyArmed = sp.getStringSet(SP_ARMED, emptySet())!!
        val zones = store.zones()

        for (key in previouslyArmed - zones.keys) runCatching { lm.removeProximityAlert(pendingIntent(context, key)) }
        for ((key, zone) in zones) {
            val pi = pendingIntent(context, key)
            runCatching { lm.removeProximityAlert(pi) }
            // expiration -1 = never; needs ACCESS_FINE_LOCATION (Device Owner self-grants it).
            runCatching { lm.addProximityAlert(zone.lat, zone.lon, zone.radiusM, -1L, pi) }
            refreshInside(store, lm, key, zone)
        }
        sp.edit().putStringSet(SP_ARMED, zones.keys).apply()
    }

    /**
     * Resolve a zone's in/out state from the newest **trusted** last-known fix and cache it.
     * A mock-provider (fake-GPS) fix is distrusted and the state is left unchanged, so a
     * spoofed "outside" can't loosen a BLOCK_INSIDE zone — the fail-closed fold then keeps it
     * blocking. Absent/untrusted fix: no change (stays on the blocking side).
     */
    fun refreshInside(store: Store, lm: LocationManager, key: String, zone: Zone) {
        val fix = runCatching {
            lm.getProviders(true).mapNotNull { lm.getLastKnownLocation(it) }.maxByOrNull { it.time }
        }.getOrNull() ?: return
        if (isMock(fix)) return // spoofed location: do not trust, do not loosen
        val out = FloatArray(1)
        Location.distanceBetween(fix.latitude, fix.longitude, zone.lat, zone.lon, out)
        store.setInsideZone(key, out[0] <= zone.radiusM)
    }

    @Suppress("DEPRECATION")
    private fun isMock(loc: Location): Boolean =
        if (android.os.Build.VERSION.SDK_INT >= 31) loc.isMock else loc.isFromMockProvider
}

/**
 * OS proximity crossing: re-resolve that zone's in/out state from a trusted fix (ignoring the
 * event's own boolean, which a mock provider can forge), then re-push policy.
 */
class GeofenceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val key = intent.getStringExtra(GeofenceManager.EXTRA_KEY) ?: return
        val store = Store.get(context)
        val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager
        val zone = store.zoneFor(key)
        if (lm != null && zone != null) GeofenceManager.refreshInside(store, lm, key, zone)
        PolicyManager.reconcile(context)
    }
}
