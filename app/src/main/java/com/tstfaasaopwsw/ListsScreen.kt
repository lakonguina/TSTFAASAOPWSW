package com.tstfaasaopwsw

import android.content.Context
import android.content.pm.PackageManager
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.lazy.items
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Edit
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Lock
import androidx.compose.material.icons.filled.PlaylistPlay
import androidx.compose.material.icons.filled.Public
import androidx.compose.material.icons.filled.Search
import androidx.compose.material.icons.filled.VisibilityOff
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilledTonalIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.ListItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/** Lists ("playlists") overview: every list with its rule count, plus create. */
@Composable
internal fun ListsScreen(snap: Snapshot, refresh: () -> Unit, onOpen: (RuleList) -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    val lists = remember(snap) { store.ruleLists() }
    var createOpen by remember { mutableStateOf(false) }

    val insets = GlassContentInsets
    val (userLists, importedLists) = lists.partition { !it.imported }
    Column(Modifier.fillMaxSize()) {
        GlassLargeTitle("Lists", Modifier.padding(top = insets.calculateTopPadding())) {
            FilledTonalIconButton(onClick = { createOpen = true }) { Icon(Icons.Filled.Add, "New list") }
        }
        Column(
            Modifier.fillMaxSize()
                .verticalScroll(rememberScrollState())
                .padding(bottom = insets.calculateBottomPadding()),
        ) {
            if (userLists.isNotEmpty()) {
                GroupCard {
                    userLists.forEachIndexed { i, list ->
                        if (i > 0) CellDivider()
                        ListHomeRow(list, snap, onOpen)
                    }
                }
            }
            if (importedLists.isNotEmpty()) {
                SectionHeader("Imported blocklists")
                GroupCard {
                    importedLists.forEachIndexed { i, list ->
                        if (i > 0) CellDivider()
                        ListHomeRow(list, snap, onOpen)
                    }
                }
            }
            Spacer(Modifier.height(Space.lg))
        }
    }

    if (createOpen) {
        NewListSheet(onDismiss = { createOpen = false }, refresh = refresh)
    }
}

/** Create an empty list, or import a domain blocklist from a URL (preset or pasted). */
@Composable
private fun NewListSheet(onDismiss: () -> Unit, refresh: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    val scope = rememberCoroutineScope()
    var importMode by remember { mutableStateOf(false) }
    var name by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    GlassBottomSheet(onDismiss = onDismiss, title = if (importMode) "Import a blocklist" else "New list") {
        Column {
            OutlinedTextField(
                name, { name = it }, Modifier.fillMaxWidth(),
                label = { Text("List name") }, singleLine = true, shape = GlassShape.field, enabled = !busy,
            )
            if (!importMode) {
                Spacer(Modifier.height(Space.lg))
                Button(
                    onClick = { if (name.isNotBlank()) { store.createList(name); onDismiss(); refresh() } },
                    modifier = Modifier.fillMaxWidth(), shape = GlassShape.pill,
                ) { Text("Create") }
                Spacer(Modifier.height(Space.xs))
                TextButton({ importMode = true }, Modifier.fillMaxWidth()) { Text("Import a blocklist instead") }
            } else {
                Spacer(Modifier.height(Space.sm))
                OutlinedTextField(
                    url, { url = it }, Modifier.fillMaxWidth(),
                    label = { Text("Blocklist URL (hosts file)") }, singleLine = true, shape = GlassShape.field, enabled = !busy,
                )
                Spacer(Modifier.height(Space.xs))
                FlowRowPresets(enabled = !busy) { label, presetUrl ->
                    if (name.isBlank()) name = label; url = presetUrl
                }
                error?.let {
                    Spacer(Modifier.height(Space.xs))
                    Text(it, style = MaterialTheme.typography.bodySmall, color = Color(0xFFFF3B30))
                }
                Spacer(Modifier.height(Space.lg))
                Button(
                    enabled = !busy && url.isNotBlank(),
                    onClick = {
                        busy = true; error = null
                        scope.launch {
                            val text = withContext(Dispatchers.IO) { Downloads.getText(url.trim()) }
                            val domains = text?.let { parseBlocklist(it) } ?: emptySet()
                            if (domains.isEmpty()) {
                                error = "Couldn't fetch or parse that list."; busy = false
                            } else {
                                val id = store.createList(name.ifBlank { "Imported list" }, url.trim())
                                store.setImportDomains(id, domains)
                                PolicyManager.reconcile(context)
                                onDismiss(); refresh()
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth(), shape = GlassShape.pill,
                ) { if (busy) CircularProgressIndicator(Modifier.size(20.dp)) else Text("Import") }
            }
        }
    }
}

@Composable
private fun FlowRowPresets(enabled: Boolean, onPick: (String, String) -> Unit) {
    Column {
        Config.blocklistPresets.forEach { (label, presetUrl) ->
            TextButton({ onPick(label, presetUrl) }, Modifier.fillMaxWidth(), enabled = enabled) {
                Text("Use preset: $label", Modifier.fillMaxWidth())
            }
        }
    }
}

/** One list's rules: each a [RuleRow], plus add-rule, rename and delete. */
@Composable
internal fun ListDetailScreen(
    list: RuleList,
    snap: Snapshot,
    refresh: () -> Unit,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    if (list.imported) { ImportedListDetail(list, onBack); return }
    val facets = remember(snap, list.id) { store.membersOf(list.id) }
    val services by produceState<List<ServiceInfo>?>(null, snap, list.id) { value = loadServices(context) }
    val groups = remember(facets, services) { groupFacets(facets, services) }
    val expanded = remember { androidx.compose.runtime.mutableStateMapOf<String, Boolean>() }
    val lWindow = remember(snap, list.id) { store.windowFor(listKey(list.id)) }
    val lQuota = remember(snap, list.id) { store.quotaFor(listKey(list.id)) }
    val lLeft = remember(snap, list.id) { store.listQuotaRemainingSeconds(list.id) }
    val lZone = remember(snap, list.id) { store.zoneFor(listKey(list.id)) }
    val lInside = remember(snap, list.id) { store.insideZone(listKey(list.id)) }
    var addOpen by remember { mutableStateOf(false) }
    var renameOpen by remember { mutableStateOf(false) }
    var scheduleOpen by remember { mutableStateOf(false) }

    val insets = GlassContentInsets
    Column(Modifier.fillMaxSize()) {
        Spacer(Modifier.height(insets.calculateTopPadding()))
        androidx.compose.foundation.layout.Row(
            Modifier.fillMaxWidth().padding(Space.md, Space.xs, Space.lg, Space.xs),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.xs),
        ) {
            GlassIconButton(onBack, Icons.AutoMirrored.Filled.ArrowBack, "Back")
            Text(
                list.name, style = MaterialTheme.typography.titleLarge,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
            GlassIconButton({ scheduleOpen = true }, Icons.Filled.DateRange, "List schedule")
            if (!list.isDefault) GlassIconButton({ renameOpen = true }, Icons.Filled.Edit, "Rename")
            if (!list.isDefault) GlassIconButton(
                { store.deleteList(list.id); onBack() }, Icons.Filled.Delete, "Delete list", tint = Color(0xFFFF3B30),
            )
            FilledTonalIconButton(onClick = { addOpen = true }) { Icon(Icons.Filled.Add, "Add rule") }
        }
        ScheduleChips(lWindow, lQuota, lLeft, lZone, lInside, onZone = { scheduleOpen = true })
        if (facets.isEmpty()) {
            Box(Modifier.fillMaxSize().padding(Space.xxl), Alignment.TopCenter) {
                Text("No rules yet. Tap + to add an app or a site.",
                    style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        } else {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(bottom = insets.calculateBottomPadding())) {
                groups.forEach { g ->
                    val open = expanded[g.key] ?: (groups.size == 1) // single group starts open
                    item(key = "h:${g.key}") {
                        GroupHeader(g, snap, open) { expanded[g.key] = !open }
                    }
                    if (open) items(g.facets, key = { it }) { facet -> MemberRow(facet, snap, refresh) }
                }
            }
        }
    }

    if (addOpen) {
        AddToListSheet(listId = list.id, onDismiss = { addOpen = false }, refresh = refresh)
    }
    if (scheduleOpen) {
        GlassBottomSheet(onDismiss = { scheduleOpen = false }, title = "List schedule — ${list.name}") {
            ScheduleSheet(lWindow, lQuota) { w, q ->
                store.setWindow(listKey(list.id), w); store.setQuota(listKey(list.id), q)
                PolicyManager.reconcile(context); scheduleOpen = false; refresh()
            }
            Spacer(Modifier.height(Space.lg))
            ZoneControl(listKey(list.id), refresh)
        }
    }
    if (renameOpen) {
        var name by remember { mutableStateOf(list.name) }
        GlassBottomSheet(onDismiss = { renameOpen = false }, title = "Rename list") {
            OutlinedTextField(name, { name = it }, Modifier.fillMaxWidth(),
                label = { Text("List name") }, singleLine = true, shape = GlassShape.field)
            Spacer(Modifier.height(Space.lg))
            Button(
                onClick = { store.renameList(list.id, name); renameOpen = false; refresh() },
                modifier = Modifier.fillMaxWidth(), shape = GlassShape.pill,
            ) { Text("Save") }
        }
    }
}

/** An imported blocklist: its domain count, source, and removal. No per-rule rows (too many). */
@Composable
private fun ImportedListDetail(list: RuleList, onBack: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    val count = remember(list.id) { store.importCount(list.id) }
    var pendingAt by remember { mutableStateOf(store.pendingImportRemovalAt(list.id)) }
    val insets = GlassContentInsets
    Column(Modifier.fillMaxSize()) {
        Spacer(Modifier.height(insets.calculateTopPadding()))
        androidx.compose.foundation.layout.Row(
            Modifier.fillMaxWidth().padding(Space.md, Space.xs, Space.lg, Space.xs),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Space.xs),
        ) {
            GlassIconButton(onBack, Icons.AutoMirrored.Filled.ArrowBack, "Back")
            Text(
                list.name, style = MaterialTheme.typography.titleLarge,
                maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
        }
        GlassCard(Modifier.fillMaxWidth().padding(Space.lg)) {
            Column {
                Text("Imported blocklist", style = MaterialTheme.typography.titleSmall)
                Text("$count domain(s) blocked everywhere", style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant)
                list.sourceUrl?.let {
                    Text(it, style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
                }
                Spacer(Modifier.height(Space.lg))
                val at = pendingAt
                if (at != null) {
                    Text(
                        "Removal pending — unlocks ${countdownLive(at)}. The list stays active until then.",
                        style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary,
                    )
                } else {
                    Button(
                        onClick = {
                            store.removeImportedList(list.id); PolicyManager.reconcile(context)
                            val now = store.pendingImportRemovalAt(list.id)
                            if (now == null) onBack() else pendingAt = now // deferred by the reflection delay
                        },
                        modifier = Modifier.fillMaxWidth(), shape = GlassShape.pill,
                    ) { Text("Remove this blocklist") }
                }
            }
        }
    }
}

/** One rule inside a list, resolved from its facet key to a [RuleRow]. */
@Composable
private fun MemberRow(facet: String, snap: Snapshot, refresh: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    when {
        facet.startsWith("app:") -> {
            val pkg = facet.removePrefix("app:")
            val at = snap.pendingUnblock[pkg]
            RuleRow(
                key = facet, title = appLabel(context, pkg),
                checked = pkg in snap.blocked && at == null,
                pendingAt = at, pendingVerb = "Unblock",
                onChange = { on -> if (on) store.block(pkg) else store.unblock(pkg); PolicyManager.reconcile(context); refresh() },
                snap = snap, refresh = refresh,
                onDelete = { store.unblock(pkg); store.unassign(facet); PolicyManager.reconcile(context); refresh() },
            )
        }
        facet.startsWith("web:") -> {
            val pattern = facet.removePrefix("web:")
            val at = snap.pendingWebRemoval[pattern]
            RuleRow(
                key = facet, title = pattern,
                checked = pattern in snap.blockedWeb && at == null,
                pendingAt = at, pendingVerb = "Unblock",
                onChange = { on -> if (on) store.blockWeb(pattern) else store.unblockWeb(pattern); PolicyManager.reconcile(context); refresh() },
                snap = snap, refresh = refresh,
                onDelete = {
                    if (pattern in store.userRules()) store.deleteUserRule(pattern) else store.unblockWeb(pattern)
                    store.unassign(facet); PolicyManager.reconcile(context); refresh()
                },
            )
        }
        facet.startsWith("elem:") -> {
            val id = facet.removePrefix("elem:")
            val at = snap.pendingElement[id]
            RuleRow(
                key = facet, title = id.substringAfter("|"), // group header already names the site
                checked = id in snap.enabledElements && at == null,
                pendingAt = at, pendingVerb = "Show again",
                onChange = { on -> if (on) store.enableElement(id) else store.disableElement(id); ElementHider.sync(store); PolicyManager.reconcile(context); refresh() },
                snap = snap, refresh = refresh,
                onDelete = { store.disableElement(id); store.unassign(facet); ElementHider.sync(store); PolicyManager.reconcile(context); refresh() },
            )
        }
    }
}

/**
 * Add-to-list flow: search apps + sites, then pick what exactly to add (whole app, whole
 * site, a feed/sidebar to hide, or a specific URL) — so a list keeps every web granularity
 * the old service screen had. Each choice blocks that facet and files it under [listId].
 */
@Composable
private fun AddToListSheet(listId: String, onDismiss: () -> Unit, refresh: () -> Unit) {
    val context = LocalContext.current
    var picked by remember { mutableStateOf<ServiceInfo?>(null) }
    var query by remember { mutableStateOf("") }
    val services by produceState<List<ServiceInfo>?>(null) { value = loadServices(context) }

    val chosen = picked
    if (chosen == null) {
        val q = query.trim()
        val filtered = services?.filter { q.isEmpty() || it.label.contains(q, true) || it.domain?.contains(q, true) == true }
        GlassBottomSheet(onDismiss = onDismiss, title = "Add an app or site") {
            OutlinedTextField(
                query, { query = it }, Modifier.fillMaxWidth(),
                leadingIcon = { Icon(Icons.Filled.Search, null) },
                placeholder = { Text("Search") }, singleLine = true, shape = GlassShape.field,
            )
            Spacer(Modifier.height(Space.sm))
            if (filtered == null) {
                Box(Modifier.fillMaxWidth().padding(Space.xl), Alignment.Center) { CircularProgressIndicator() }
            } else {
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = 420.dp)) {
                    items(filtered.take(60), key = { "pick:${it.key}" }) { s ->
                        ListItem(
                            modifier = Modifier.clickable { picked = s },
                            leadingContent = { ServiceIcon(s, 36.dp) },
                            headlineContent = { Text(s.label) },
                            supportingContent = s.domain?.let { { Text(it) } },
                        )
                    }
                }
            }
        }
    } else {
        SiteOptionsSheet(chosen, listId, onDismiss, refresh)
    }
}

/** What exactly to block for the chosen app/site, each filed under the list. */
@Composable
private fun SiteOptionsSheet(service: ServiceInfo, listId: String, onDismiss: () -> Unit, refresh: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    fun done() { PolicyManager.reconcile(context); onDismiss(); refresh() }

    GlassBottomSheet(onDismiss = onDismiss, title = service.label) {
        Column {
            if (service.packages.isNotEmpty()) {
                GlassActionRow(Icons.Filled.Lock, "Block the app") {
                    service.packages.forEach { store.block(it); store.assignToList(ScheduleKeys.app(it), listId) }
                    done()
                }
            }
            val domain = service.domain
            if (domain != null) {
                GlassActionRow(Icons.Filled.Public, "Block the whole site") {
                    store.blockWeb(domain); store.assignToList(ScheduleKeys.web(domain), listId); done()
                }
                Config.elementsFor(domain).forEach { rule ->
                    GlassActionRow(Icons.Filled.VisibilityOff, "Hide ${rule.name}") {
                        store.enableElement(rule.id); store.assignToList(ScheduleKeys.elem(rule.id), listId)
                        ElementHider.sync(store); done()
                    }
                }
                var url by remember { mutableStateOf("https://$domain/") }
                Spacer(Modifier.height(Space.sm))
                OutlinedTextField(
                    url, { url = it }, Modifier.fillMaxWidth(),
                    label = { Text("Block a URL (e.g. $domain/settings)") }, singleLine = true, shape = GlassShape.field,
                )
                Spacer(Modifier.height(Space.sm))
                Button(
                    onClick = { val p = url.trim(); if (p.isNotEmpty()) { store.addUserRule(p); store.assignToList(ScheduleKeys.web(p), listId) }; done() },
                    modifier = Modifier.fillMaxWidth(), shape = GlassShape.pill,
                ) { Text("Block this URL") }
            }
        }
    }
}

private fun appLabel(context: Context, pkg: String): String = runCatching {
    val pm = context.packageManager
    pm.getApplicationLabel(pm.getApplicationInfo(pkg, PackageManager.MATCH_UNINSTALLED_PACKAGES)).toString()
}.getOrDefault(pkg)

private fun listScheduleSummary(window: Window?, quota: Int?, remainingSec: Int?): String {
    val hours = if (window == null) "any hours" else "${hhmm(window.startMin)}–${hhmm(window.endMin)}"
    val q = quota?.let {
        val left = when {
            remainingSec == null -> ""
            remainingSec <= 0 -> " · used up"
            remainingSec < 60 -> " · <1 min left"
            else -> " · ${(remainingSec + 59) / 60} min left"
        }
        "$it min/day shared$left"
    } ?: "no shared limit"
    return "List limit: $hours · $q"
}

/**
 * The home-zone control for a schedulable [key] (a list's `list:<id>`): a one-line summary of
 * the current zone and its live in/out state, plus a button that opens the full-screen map
 * picker ([ZoneMapEditor]) to place, resize or clear it. [refresh] runs
 * [PolicyManager.reconcile], which arms the OS proximity alert and the anti-tamper restriction.
 */
@Composable
internal fun ZoneControl(key: String, refresh: () -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    var zone by remember { mutableStateOf(store.zoneFor(key)) }
    var pendingAt by remember { mutableStateOf(store.pendingZoneRemovalAt(key)) }
    var mapOpen by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(Space.sm)) {
        Text("Home zone", style = MaterialTheme.typography.titleSmall)
        zone.let { z ->
            if (z == null) {
                Text(
                    "No zone. Block this list at home (get out of bed), or only allow it at home.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            } else {
                val where = when (store.insideZone(key)) {
                    true -> "inside now"; false -> "outside now"; null -> "not located yet"
                }
                val mode = if (z.mode == ZoneMode.BLOCK_INSIDE) "blocked inside" else "allowed only inside"
                Text(
                    "${z.radiusM.toInt()} m · $mode · $where",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
        }
        // Deleting a zone loosens, so it defers through the reflection delay (a countdown);
        // the zone keeps enforcing meanwhile. Cancelling the deletion is immediate.
        pendingAt?.let { at ->
            Text("Deletes ${countdownLive(at)} — still active until then",
                style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
        }
        androidx.compose.foundation.layout.Row(horizontalArrangement = Arrangement.spacedBy(Space.sm)) {
            TextButton(onClick = { mapOpen = true }) {
                Text(if (zone == null) "Set zone on map" else "Edit zone on map")
            }
            if (zone != null && pendingAt == null) {
                TextButton(onClick = {
                    store.requestRemoveZone(key); zone = store.zoneFor(key); pendingAt = store.pendingZoneRemovalAt(key)
                    PolicyManager.reconcile(context); refresh()
                }) { Text("Delete", color = Color(0xFFFF3B30)) }
            }
            if (pendingAt != null) {
                TextButton(onClick = {
                    store.cancelZoneRemoval(key); pendingAt = null
                    PolicyManager.reconcile(context); refresh()
                }) { Text("Keep zone") }
            }
        }
    }

    if (mapOpen) {
        ZoneMapEditor(
            key = key,
            initial = zone,
            onClose = { mapOpen = false },
            refresh = { zone = store.zoneFor(key); refresh() },
        )
    }
}

/** A list's members grouped under one product (app + its site + its feeds). */
private data class FacetGroup(val key: String, val service: ServiceInfo?, val facets: List<String>)

private fun facetHost(facet: String): String =
    UrlRules.host(facet.substringAfter(":").substringBefore("|"))

/** Resolve a facet to its [ServiceInfo] (app package, or site/feed by host), if any. */
private fun serviceOfFacet(facet: String, services: List<ServiceInfo>): ServiceInfo? = when {
    facet.startsWith("app:") -> facet.removePrefix("app:").let { p -> services.firstOrNull { p in it.packages } }
    else -> facetHost(facet).let { h -> services.firstOrNull { it.domain == h } }
}

/**
 * Group a list's flat members by product, so every rule of one app (its app block, its site,
 * its feeds) sits under a single header. Order of first appearance is kept. Until [services]
 * has loaded, each facet is its own group (flat), so nothing is hidden while resolving.
 */
private fun groupFacets(facets: List<String>, services: List<ServiceInfo>?): List<FacetGroup> {
    if (services == null) return facets.map { FacetGroup(it, null, listOf(it)) }
    val groups = LinkedHashMap<String, Pair<ServiceInfo?, MutableList<String>>>()
    for (f in facets) {
        val svc = serviceOfFacet(f, services)
        val key = svc?.key ?: if (f.startsWith("app:")) f else "host:${facetHost(f)}"
        groups.getOrPut(key) { svc to mutableListOf() }.second.add(f)
    }
    return groups.map { (k, v) -> FacetGroup(k, v.first, v.second) }
}

private fun isFacetActive(facet: String, snap: Snapshot): Boolean = when {
    facet.startsWith("app:") -> facet.removePrefix("app:") in snap.blocked
    facet.startsWith("web:") -> facet.removePrefix("web:") in snap.blockedWeb
    facet.startsWith("elem:") -> facet.removePrefix("elem:") in snap.enabledElements
    else -> false
}

/** Collapsible product header: logo, name, "N rules · M on", a chevron. Tap toggles detail. */
@Composable
private fun GroupHeader(group: FacetGroup, snap: Snapshot, open: Boolean, onToggle: () -> Unit) {
    val context = LocalContext.current
    val label = group.service?.label ?: group.facets.first().let { f ->
        if (f.startsWith("app:")) appLabel(context, f.removePrefix("app:")) else facetHost(f)
    }
    val total = group.facets.size
    val on = group.facets.count { isFacetActive(it, snap) }
    androidx.compose.foundation.layout.Row(
        Modifier.fillMaxWidth().clickable(onClick = onToggle).padding(Space.xl, Space.sm, Space.lg, Space.sm),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(Space.md),
    ) {
        if (group.service != null) ServiceIcon(group.service, 32.dp)
        else Box(Modifier.size(32.dp), Alignment.Center) {
            Text(label.take(1).uppercase(), style = MaterialTheme.typography.titleMedium)
        }
        Column(Modifier.weight(1f)) {
            Text(label, style = MaterialTheme.typography.bodyLarge, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text("$total rule${if (total > 1) "s" else ""} · $on on",
                style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Icon(if (open) Icons.Filled.KeyboardArrowDown else Icons.Filled.KeyboardArrowRight,
            if (open) "Collapse" else "Expand", tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

private val ChipWarn = Color(0xFFFF9F0A)
private val ChipGood = Color(0xFF34C759)

/** A small tinted pill, iOS-style, for a list's schedule state. */
@Composable
private fun Chip(text: String, tint: Color, onClick: (() -> Unit)? = null) {
    val base = Modifier
        .background(tint.copy(alpha = 0.15f), RoundedCornerShape(50))
    val clickable = if (onClick != null) base.clickable(onClick = onClick) else base
    Text(
        text,
        style = MaterialTheme.typography.labelMedium,
        fontWeight = FontWeight.SemiBold,
        color = tint,
        modifier = clickable.padding(horizontal = 10.dp, vertical = 5.dp),
    )
}

/** The list's schedule as tinted chips (hours, quota, home zone) instead of a plain sentence. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ScheduleChips(
    window: Window?, quota: Int?, leftSec: Int?, zone: Zone?, inside: Boolean?, onZone: () -> Unit,
) {
    fun hm(min: Int) = "%02d:%02d".format(min / 60, min % 60)
    FlowRow(
        Modifier.padding(Space.xl, 0.dp, Space.xl, Space.md),
        horizontalArrangement = Arrangement.spacedBy(Space.xs),
        verticalArrangement = Arrangement.spacedBy(Space.xs),
    ) {
        if (window == null && quota == null && zone == null) {
            Chip("No limits yet", Color(0xFF8E8E93)); return@FlowRow
        }
        window?.let { Chip("${hm(it.startMin)}–${hm(it.endMin)}", MaterialTheme.colorScheme.primary) }
        quota?.let { q ->
            val left = leftSec?.let { " · ${(it + 59) / 60}m left" } ?: ""
            Chip("$q min/day$left", ChipWarn)
        }
        zone?.let { z ->
            val where = when (inside) { true -> "inside"; false -> "outside"; null -> "locating" }
            val verb = if (z.mode == ZoneMode.BLOCK_INSIDE) "Blocked within" else "Allowed within"
            Chip("$verb ${z.radiusM.toInt()} m · $where", ChipGood, onClick = onZone)
        }
    }
}

private val avatarBrushes = listOf(
    listOf(Color(0xFFFF2D55), Color(0xFFFF375F)),
    listOf(Color(0xFF30D158), Color(0xFF34C759)),
    listOf(Color(0xFF0A84FF), Color(0xFF64D2FF)),
    listOf(Color(0xFFBF5AF2), Color(0xFF0A84FF)),
    listOf(Color(0xFFFF9F0A), Color(0xFFFF375F)),
    listOf(Color(0xFF64D2FF), Color(0xFF30D158)),
)

/** An inset grouped card (iOS style) wrapping a column of cells. */
@Composable
private fun GroupCard(content: @Composable ColumnScope.() -> Unit) {
    GlassCard(
        Modifier.fillMaxWidth().padding(horizontal = Space.lg),
        padding = PaddingValues(0.dp),
    ) { Column(content = content) }
}

/** Hairline separator between cells, inset past the leading avatar. */
@Composable
private fun CellDivider() {
    Box(
        Modifier.fillMaxWidth().padding(start = 61.dp)
            .height(1.dp).background(MaterialTheme.colorScheme.onSurface.copy(alpha = 0.08f)),
    )
}

/** A colored rounded tile with the name's initial, iOS settings-app style. */
@Composable
private fun Avatar(name: String) {
    val idx = (name.hashCode() and 0x7fffffff) % avatarBrushes.size
    Box(
        Modifier.size(32.dp).background(Brush.linearGradient(avatarBrushes[idx]), RoundedCornerShape(9.dp)),
        contentAlignment = Alignment.Center,
    ) {
        Text(name.take(1).uppercase(), color = Color.White,
            fontWeight = FontWeight.Bold, style = MaterialTheme.typography.titleSmall)
    }
}

/** One list on the Lists screen: avatar, name, and its state as chips. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ListHomeRow(list: RuleList, snap: Snapshot, onOpen: (RuleList) -> Unit) {
    val context = LocalContext.current
    val store = remember { Store.get(context) }
    val imported = list.imported
    val count = remember(snap, list.id) { if (imported) store.importCount(list.id) else store.membersOf(list.id).size }
    val q = remember(snap, list.id) { store.quotaFor(listKey(list.id)) }
    val zone = remember(snap, list.id) { store.zoneFor(listKey(list.id)) }
    val inside = remember(snap, list.id) { store.insideZone(listKey(list.id)) }
    androidx.compose.foundation.layout.Row(
        Modifier.fillMaxWidth().clickable { onOpen(list) }.padding(Space.lg, 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(13.dp),
    ) {
        Avatar(list.name)
        Column(Modifier.weight(1f)) {
            Text(list.name, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.Medium,
                maxLines = 1, overflow = TextOverflow.Ellipsis)
            FlowRow(
                Modifier.padding(top = 5.dp),
                horizontalArrangement = Arrangement.spacedBy(Space.xs),
                verticalArrangement = Arrangement.spacedBy(Space.xs),
            ) {
                val muted = MaterialTheme.colorScheme.onSurfaceVariant
                if (imported) Chip("$count domains", muted)
                else Chip("$count ${if (count == 1) "rule" else "rules"}", muted)
                zone?.let { z ->
                    val where = when (inside) { true -> "inside"; false -> "outside"; null -> "locating" }
                    val verb = if (z.mode == ZoneMode.BLOCK_INSIDE) "Blocked at home" else "Allowed at home"
                    Chip("$verb · $where", ChipGood)
                }
                q?.let { Chip("$it min/day", ChipWarn) }
            }
        }
        Icon(Icons.Filled.KeyboardArrowRight, null, tint = MaterialTheme.colorScheme.onSurface.copy(alpha = 0.3f))
    }
}
