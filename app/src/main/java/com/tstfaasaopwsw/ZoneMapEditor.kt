package com.tstfaasaopwsw

import android.content.Context
import android.graphics.Color as AndroidColor
import android.location.Location
import android.location.LocationManager
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.MyLocation
import androidx.compose.material.icons.filled.Place
import androidx.compose.material3.Button
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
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
import androidx.compose.ui.text.font.FontWeight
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
            // Fixed centre marker = the zone centre and the circle centre (the map moves under
            // it). A precise dot, not a pin, so the marked point is unambiguous.
            Box(Modifier.align(Alignment.Center).size(18.dp)
                .background(Color.White, RoundedCornerShape(50))
                .padding(3.dp).background(Color(0xFF0A84FF), RoundedCornerShape(50)))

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

            Column(
                Modifier.align(Alignment.BottomCenter).fillMaxWidth()
                    .background(MaterialTheme.colorScheme.surface, RoundedCornerShape(topStart = 28.dp, topEnd = 28.dp))
                    .windowInsetsPadding(WindowInsets.navigationBars)
                    .padding(start = Space.xl, end = Space.xl, top = Space.md, bottom = Space.xl),
                verticalArrangement = Arrangement.spacedBy(Space.sm),
            ) {
                Box(
                    Modifier.align(Alignment.CenterHorizontally).padding(bottom = Space.sm)
                        .width(38.dp).height(5.dp)
                        .background(MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.4f), RoundedCornerShape(50)),
                )
                Text("Home zone", style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.Bold)
                Text(
                    if (blockInside) "Blocked at home; opens once you leave. Gets you out of bed."
                    else "Opens only at home; blocked everywhere else.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                ModeSegmented(blockInside) { blockInside = it }
                Row(Modifier.fillMaxWidth().padding(top = Space.xs), Arrangement.SpaceBetween, Alignment.CenterVertically) {
                    Text("Radius", style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold)
                    Text("${radius.toInt()} m", style = MaterialTheme.typography.bodyLarge,
                        fontWeight = FontWeight.Bold, color = MaterialTheme.colorScheme.primary)
                }
                Slider(value = radius, onValueChange = { radius = it }, valueRange = 30f..2000f)
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.sm)) {
                    Box(Modifier.size(9.dp).background(MaterialTheme.colorScheme.primary, RoundedCornerShape(50)))
                    Text(
                        accuracy?.let { "Your location · accurate to ~${it.toInt()} m" }
                            ?: "Your location · no fix yet (tap the locate button)",
                        style = MaterialTheme.typography.labelMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Row(Modifier.fillMaxWidth().padding(top = Space.xs), horizontalArrangement = Arrangement.spacedBy(Space.sm)) {
                    Button(
                        onClick = {
                            val mode = if (blockInside) ZoneMode.BLOCK_INSIDE else ZoneMode.ALLOW_INSIDE
                            store.setZone(key, Zone(centerLat, centerLon, radius, mode))
                            PolicyManager.reconcile(context); refresh(); onClose()
                        },
                        modifier = Modifier.weight(1f).height(52.dp), shape = GlassShape.field,
                    ) { Text("Save zone", style = MaterialTheme.typography.titleMedium) }
                    if (initial != null) {
                        TextButton(
                            onClick = { store.requestRemoveZone(key); PolicyManager.reconcile(context); refresh(); onClose() },
                            modifier = Modifier.height(52.dp),
                        ) { Text("Delete", color = Color(0xFFFF453A)) }
                    }
                }
            }
        }
    }
}

/** iOS-style two-option segmented control for the zone mode. */
@Composable
private fun ModeSegmented(blockInside: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().background(
            MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f), RoundedCornerShape(12.dp),
        ).padding(3.dp),
        horizontalArrangement = Arrangement.spacedBy(3.dp),
    ) {
        SegItem("Block inside", blockInside, Modifier.weight(1f)) { onChange(true) }
        SegItem("Allow inside", !blockInside, Modifier.weight(1f)) { onChange(false) }
    }
}

@Composable
private fun SegItem(label: String, selected: Boolean, modifier: Modifier, onClick: () -> Unit) {
    Box(
        modifier
            .background(
                if (selected) MaterialTheme.colorScheme.primary else Color.Transparent,
                RoundedCornerShape(9.dp),
            )
            .clickable(onClick = onClick)
            .padding(vertical = 9.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold,
            color = if (selected) MaterialTheme.colorScheme.onPrimary else MaterialTheme.colorScheme.onSurfaceVariant,
        )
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
