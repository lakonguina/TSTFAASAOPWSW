package com.tstfaasaopwsw

/**
 * Geofence: a per-list home zone, the spatial twin of a list's [Window] and shared quota.
 * Keyed exactly like them (`list:<id>` via [listKey]), so a zone is a third list-level
 * condition that [listBlocksFacet] folds into the same effective-blocked sets
 * [PolicyManager], the firewall, the browser and [ElementHider] already enforce.
 *
 * A [Zone] is a centre + radius + [ZoneMode]; the device's in/out state per zone is resolved
 * by the OS proximity alert ([GeofenceManager]) and cached ([setInsideZone]).
 *
 * The fold is **fail-closed**: an unknown in/out state (no location fix yet) counts as
 * "blocking", so a zone never loosens without proof the phone actually moved. BLOCK_INSIDE
 * blocks the list at home (and until proven away); ALLOW_INSIDE blocks it away (and until
 * proven home).
 */
enum class ZoneMode { ALLOW_INSIDE, BLOCK_INSIDE }

data class Zone(val lat: Double, val lon: Double, val radiusM: Float, val mode: ZoneMode)

private const val K_ZONES = "geoZones"
private const val K_INSIDE = "geoInside"
private const val SEP = "\u001F"

fun Store.zones(): Map<String, Zone> =
    sp.getStringSet(K_ZONES, emptySet())!!.mapNotNull { row ->
        val p = row.split(SEP)
        if (p.size != 5) return@mapNotNull null
        val lat = p[1].toDoubleOrNull() ?: return@mapNotNull null
        val lon = p[2].toDoubleOrNull() ?: return@mapNotNull null
        val r = p[3].toFloatOrNull() ?: return@mapNotNull null
        val mode = runCatching { ZoneMode.valueOf(p[4]) }.getOrNull() ?: return@mapNotNull null
        p[0] to Zone(lat, lon, r, mode)
    }.toMap()

fun Store.zoneFor(key: String): Zone? = zones()[key]

/** Setting or clearing a zone drops its cached in/out state: the next fix re-resolves it. */
fun Store.setZone(key: String, zone: Zone?) {
    val rows = zones().toMutableMap()
    if (zone == null) rows.remove(key) else rows[key] = zone
    sp.edit()
        .putStringSet(K_ZONES, rows.map { "${it.key}$SEP${it.value.lat}$SEP${it.value.lon}$SEP${it.value.radiusM}$SEP${it.value.mode}" }.toSet())
        .putStringSet(K_INSIDE, insideRaw().apply { remove(key) })
        .apply()
    if (zone != null) pending.cancel(PendingQueue.ZR, key) // re-setting a zone cancels a pending deletion
}

/**
 * Deleting a zone removes a block (at home for BLOCK_INSIDE, elsewhere for ALLOW_INSIDE), so
 * it is a **loosening** and defers through the reflection delay like every other. With no
 * delay it clears now; otherwise the zone keeps enforcing and a pending [PendingQueue.ZR]
 * matures the removal. Cancelling the pending deletion is a tightening, so it is immediate.
 */
fun Store.requestRemoveZone(key: String) {
    if (zoneFor(key) == null) return
    if (delayMinutes <= 0L) setZone(key, null)
    else if (pending.at(PendingQueue.ZR, key) == null) pending.add(PendingQueue.ZR, key, effective())
}

fun Store.pendingZoneRemovalAt(key: String): Long? = pending.at(PendingQueue.ZR, key)

fun Store.cancelZoneRemoval(key: String) = pending.cancel(PendingQueue.ZR, key)

private fun Store.insideRaw(): MutableSet<String> = sp.getStringSet(K_INSIDE, emptySet())!!.toMutableSet()
private fun insideStates(raw: Set<String>): Map<String, Boolean> =
    raw.mapNotNull { it.split(SEP).let { p -> if (p.size == 2) p[0] to (p[1] == "in") else null } }.toMap()

/** True inside the zone, false outside, null when no location fix has resolved it yet. */
fun Store.insideZone(key: String): Boolean? = insideStates(sp.getStringSet(K_INSIDE, emptySet())!!)[key]

fun Store.setInsideZone(key: String, inside: Boolean) {
    val states = insideStates(insideRaw()).toMutableMap()
    states[key] = inside
    sp.edit().putStringSet(K_INSIDE, states.map { "${it.key}$SEP${if (it.value) "in" else "out"}" }.toSet()).apply()
}

/**
 * Does the zone at [key] block right now? Fail-closed: a null (unresolved) state counts as
 * blocking, so neither mode loosens until a fix proves the phone is on the allowed side.
 * No zone at [key] → false (the zone adds no block).
 */
fun Store.zoneBlocksNow(key: String): Boolean {
    val z = zoneFor(key) ?: return false
    val inside = insideZone(key)
    return when (z.mode) {
        ZoneMode.BLOCK_INSIDE -> inside != false // inside, or not yet known
        ZoneMode.ALLOW_INSIDE -> inside != true // outside, or not yet known
    }
}

/** Every app package under any rule — the set the app-apply loop must iterate to suspend. */
fun Store.allAppFacets(): Set<String> =
    activeFacets().filter { it.startsWith("app:") }.map { it.removePrefix("app:") }.toSet()
