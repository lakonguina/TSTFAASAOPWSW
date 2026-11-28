package com.tstfaasaopwsw

import android.content.Context
import android.graphics.Color as AndroidColor
import android.location.Location
import android.location.LocationManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import org.osmdroid.config.Configuration
import org.osmdroid.events.MapListener
import org.osmdroid.events.ScrollEvent
import org.osmdroid.events.ZoomEvent
import org.osmdroid.tileprovider.tilesource.TileSourceFactory
import org.osmdroid.util.GeoPoint
import org.osmdroid.views.MapView
import org.osmdroid.views.overlay.Polygon
import org.osmdroid.views.overlay.mylocation.GpsMyLocationProvider
import org.osmdroid.views.overlay.mylocation.MyLocationNewOverlay
import java.io.File

/** Fallback map centre when there is neither a saved zone nor a location fix (Paris). */
private val DEFAULT_POINT = GeoPoint(48.8566, 2.3522)

/**
 * Full-screen map zone picker (OpenStreetMap via osmdroid — no Google Play Services). Pan the
 * map to place the zone centre under the fixed crosshair, drag the slider to size the radius;
 * a live circle shows the area. Saving writes the zone at [key] and reconciles. "Locate me"
 * recentres on the last known fix. No GPS fix is needed to pick a zone — only to locate.
 */
@Composable
internal fun ZoneMapEditor(key: String, initial: Zone?, onClose: () -> Unit, refresh: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }

    var radius by remember { mutableStateOf(initial?.radiusM ?: 150f) }
    var blockInside by remember { mutableStateOf((initial?.mode ?: ZoneMode.BLOCK_INSIDE) == ZoneMode.BLOCK_INSIDE) }
    val start = remember {
        initial?.let { GeoPoint(it.lat, it.lon) } ?: lastKnownGeoPoint(context) ?: DEFAULT_POINT
    }

    val mapView = remember { buildMapView(context, start) }
    val circle = remember { Polygon(mapView).apply { mapView.overlays.add(this) } }
    // The real-time "you are here" dot (actual fix), separate from the crosshair (zone centre).
    val myLocation = remember { MyLocationNewOverlay(GpsMyLocationProvider(context), mapView).apply { mapView.overlays.add(this) } }
    var centerLat by remember { mutableStateOf(start.latitude) }
    var centerLon by remember { mutableStateOf(start.longitude) }
    var accuracy by remember { mutableStateOf(lastKnownLocation(context)?.accuracy) }

    // Track the map centre as the user pans/zooms, so the circle follows and save is accurate.
    DisposableEffect(mapView) {
        val listener = object : MapListener {
            override fun onScroll(e: ScrollEvent?): Boolean { centerLat = mapView.mapCenter.latitude; centerLon = mapView.mapCenter.longitude; return false }
            override fun onZoom(e: ZoomEvent?): Boolean { centerLat = mapView.mapCenter.latitude; centerLon = mapView.mapCenter.longitude; return false }
        }
        mapView.addMapListener(listener)
        mapView.onResume()
        runCatching { myLocation.enableMyLocation() } // draws the accuracy-ringed position dot
        onDispose { runCatching { myLocation.disableMyLocation() }; mapView.onPause(); mapView.onDetach() }
    }

    Dialog(onDismissRequest = onClose, properties = DialogProperties(usePlatformDefaultWidth = false)) {
        Box(Modifier.fillMaxSize()) {
            AndroidView(
                factory = { mapView },
                modifier = Modifier.fillMaxSize(),
                update = {
                    circle.points = Polygon.pointsAsCircle(GeoPoint(centerLat, centerLon), radius.toDouble())
                    circle.fillPaint.color = AndroidColor.argb(60, 0, 122, 255)
                    circle.outlinePaint.color = AndroidColor.rgb(0, 122, 255)
                    circle.outlinePaint.strokeWidth = 4f
                    it.invalidate()
                },
            )
            // Fixed crosshair = the zone centre (the map moves under it).
            Icon(Icons.Filled.Add, "Zone centre", Modifier.align(Alignment.Center).size(40.dp), tint = Color(0xFF007AFF))

            GlassIconButton(onClose, Icons.AutoMirrored.Filled.ArrowBack, "Back",
                modifier = Modifier.align(Alignment.TopStart).padding(Space.lg))
            GlassIconButton(
                {
                    lastKnownLocation(context)?.let {
                        val p = GeoPoint(it.latitude, it.longitude)
                        mapView.controller.animateTo(p); centerLat = it.latitude; centerLon = it.longitude
                        accuracy = it.accuracy
                    }
                },
                Icons.Filled.MyLocation, "Locate me",
                modifier = Modifier.align(Alignment.TopEnd).padding(Space.lg),
            )

            GlassCard(Modifier.align(Alignment.BottomCenter).fillMaxWidth().padding(Space.lg)) {
                Column(verticalArrangement = Arrangement.spacedBy(Space.sm)) {
                    Row(Modifier.fillMaxWidth(), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                        Text("Block inside the zone", style = MaterialTheme.typography.bodyLarge)
                        Switch(checked = blockInside, onCheckedChange = { blockInside = it })
                    }
                    Text(
                        if (blockInside) "Blocked at home; opens once you leave."
                        else "Opens only at home; blocked elsewhere.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text(
                        accuracy?.let { "Your location: accurate to ~${it.toInt()} m" }
                            ?: "Your location: no fix yet (tap the locate button)",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    Text("Radius: ${radius.toInt()} m", style = MaterialTheme.typography.labelLarge)
                    Slider(value = radius, onValueChange = { radius = it }, valueRange = 30f..2000f)
                    Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(Space.sm)) {
                        Button(
                            onClick = {
                                val mode = if (blockInside) ZoneMode.BLOCK_INSIDE else ZoneMode.ALLOW_INSIDE
                                store.setZone(key, Zone(centerLat, centerLon, radius, mode))
                                PolicyManager.reconcile(context); refresh(); onClose()
                            },
                            modifier = Modifier.weight(1f), shape = GlassShape.pill,
                        ) { Text("Save zone") }
                        if (initial != null) {
                            TextButton(onClick = {
                                store.requestRemoveZone(key); PolicyManager.reconcile(context); refresh(); onClose()
                            }) { Text("Clear") }
                        }
                    }
                }
            }
        }
    }
}

private fun buildMapView(context: Context, start: GeoPoint): MapView {
    val cfg = Configuration.getInstance()
    cfg.userAgentValue = context.packageName // OSM tile policy: a real UA, else 418/blocked
    cfg.osmdroidBasePath = File(context.filesDir, "osmdroid")
    cfg.osmdroidTileCache = File(cfg.osmdroidBasePath, "tiles")
    return MapView(context).apply {
        setTileSource(TileSourceFactory.MAPNIK)
        setMultiTouchControls(true)
        controller.setZoom(16.0)
        controller.setCenter(start)
    }
}

private fun lastKnownLocation(context: Context): Location? {
    val lm = context.getSystemService(Context.LOCATION_SERVICE) as? LocationManager ?: return null
    return runCatching {
        lm.getProviders(true).mapNotNull { lm.getLastKnownLocation(it) }.maxByOrNull { it.time }
    }.getOrNull()
}

private fun lastKnownGeoPoint(context: Context): GeoPoint? =
    lastKnownLocation(context)?.let { GeoPoint(it.latitude, it.longitude) }
