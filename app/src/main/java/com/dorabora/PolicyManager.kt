package com.dorabora

import android.app.admin.DevicePolicyManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.UserManager
import androidx.webkit.WebViewCompat
import java.util.TimeZone
import java.util.concurrent.atomic.AtomicBoolean

data class PolicyReport(val isDeviceOwner: Boolean, val text: String)

/**
 * Matures due pending actions, then pushes the desired [Store] state to the device.
 * Idempotent and self-healing: callable at will (app open, alarm, boot).
 */
object PolicyManager {

    private val reconcileRunning = AtomicBoolean(false)
    private val reconcileQueued = AtomicBoolean(false)

    /**
     * Coalesced background reconcile: guarantees at most ONE background thread ever hammers
     * Android's `DevicePolicyManager` / `PackageManager` Binder IPC at a time, eliminating
     * thread storms and UI mutex contention on wakeup.
     */
    fun reconcileAsync(context: Context) {
        val app = context.applicationContext
        reconcileQueued.set(true)
        if (!reconcileRunning.compareAndSet(false, true)) {
            return
        }
        Thread {
            try {
                while (reconcileQueued.getAndSet(false)) {
                    runCatching { reconcile(app) }
                }
            } finally {
                reconcileRunning.set(false)
                if (reconcileQueued.get()) {
                    reconcileAsync(app)
                }
            }
        }.apply { isDaemon = true }.start()
    }

    fun isDeviceOwnerFast(context: Context): Boolean = runCatching {
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        dpm.isDeviceOwnerApp(context.packageName)
    }.getOrDefault(false)

    fun reconcile(context: Context): PolicyReport {
        val store = Store.get(context)
        val maturedEvents = runCatching {
            store.core.matureWithEventsJson(TimeZone.getDefault().id)
        }.getOrDefault(emptyList())
        for (evJson in maturedEvents) {
            FirebaseCloud.recordInstantEventJson(context, evJson)
        }
        val nextWake = store.mature()
        ElementHider.sync(store) // matured hide-rule disables take effect even without Device Owner
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val admin = AdminReceiver.componentName(context)
        val pkg = context.packageName
        if (!dpm.isDeviceOwnerApp(pkg)) {
            val wake = listOfNotNull(nextWake, store.nextWindowBoundaryMillis()).minOrNull()
            PolicyAlarm.schedule(context, wake)
            return notOwnerReport(pkg)
        }

        val lines = mutableListOf<String>()
        if (!store.repaired) { // one-time orphan thaw after a reinstall
            OrphanRepair.run(dpm, admin, context.packageManager, store.blocked, pkg)
            store.markRepaired()
        }
        val quotas = store.quotas()
        foldAppUsage(context, store, quotas) // measure app foreground time into the shared list-quota counters
        applyAppBlocks(dpm, admin, store, context, quotas, lines)
        FirewallPolicy.apply(context, true, lockdown = store.firewallLockdown) // filter always on
        hardenAndDefaultBrowser(dpm, admin, pkg, lines)
        val wake = listOfNotNull(nextWake, store.nextWindowBoundaryMillis(), appQuotaWake(context, store, quotas)).minOrNull()
        PolicyAlarm.schedule(context, wake)
        if (wake != null) {
            val mins = ((wake - System.currentTimeMillis()) / 60_000L).coerceAtLeast(0)
            lines += "Next check in ~$mins min"
        }
        return PolicyReport(true, "✅ Device Owner active.\n\n" + lines.joinToString("\n"))
    }

    private fun notOwnerReport(pkg: String) = PolicyReport(false, buildString {
        appendLine("⛔ Not Device Owner.")
        appendLine()
        appendLine("On a reset phone, with no Google account:")
        appendLine("adb shell dpm set-device-owner $pkg/.AdminReceiver")
    })

    // Each managed app: hidden (invisible) AND suspended (frozen), so a blocked app
    // can't be reopened. On unblock: the reverse.
    /** App packages whose daily minutes quota is set and already spent today (system-measured). */
    private fun quotaExhaustedApps(context: Context, quotas: Map<String, Int>): Set<String> =
        quotas.entries.asSequence()
            .filter { it.key.startsWith("app:") }
            .map { it.key.removePrefix("app:") to it.value }
            .filter { (pkg, limitMin) -> AppUsage.foregroundSecondsToday(context, pkg) >= limitMin * 60L }
            .map { it.first }
            .toSet()

    /** Soonest instant an app or shared list-app quota runs out (to wake and freeze it), or null. */
    private fun appQuotaWake(context: Context, store: Store, quotas: Map<String, Int>): Long? =
        quotas.entries.mapNotNull { (key, limitMin) ->
            val limit = limitMin * 60L
            when {
                key.startsWith("app:") -> {
                    val pkg = key.removePrefix("app:")
                    val used = AppUsage.foregroundSecondsToday(context, pkg)
                    if (used >= limit) nextMidnightMillis() else System.currentTimeMillis() + (limit - used) * 1000L
                }
                key.startsWith("list:") -> {
                    val lid = key.removePrefix("list:")
                    val hasApp = store.membersOf(lid).any { it.startsWith("app:") }
                    if (!hasApp) return@mapNotNull null
                    val used = store.listUsedSeconds(lid).toLong()
                    if (used >= limit) nextMidnightMillis() else System.currentTimeMillis() + (limit - used) * 1000L
                }
                else -> null
            }
        }.minOrNull()

    /**
     * Writes each quota-tracked app's system-measured foreground seconds today into the shared
     * usage counters (keyed `app:<pkg>`), covering both shared list quotas and standalone app quotas.
     */
    private fun foldAppUsage(context: Context, store: Store, quotas: Map<String, Int>) {
        val standaloneApps = quotas.keys
            .filter { it.startsWith("app:") }
            .map { it.removePrefix("app:") }
        for (pkg in (store.quotaListAppPackages() + standaloneApps).distinct()) {
            store.setUsageSeconds(ScheduleKeys.app(pkg), AppUsage.foregroundSecondsToday(context, pkg).toInt())
        }
    }

    private fun applyAppBlocks(
        dpm: DevicePolicyManager,
        admin: ComponentName,
        store: Store,
        context: Context,
        quotas: Map<String, Int>,
        lines: MutableList<String>,
    ) {
        val protectedPkgs = setOfNotNull(
            context.packageName,
            runCatching { WebViewCompat.getCurrentWebViewPackage(context)?.packageName }.getOrNull(),
            "com.google.android.webview",
            "com.android.webview",
        )
        val quotaApps = quotas.keys.filter { it.startsWith("app:") }.map { it.removePrefix("app:") }.toSet()
        val blocked = (store.effectiveBlockedApps() + quotaExhaustedApps(context, quotas)) - protectedPkgs
        for (p in store.known + store.windowedAppPackages() + quotaApps + store.allAppFacets()) {
            if (p in protectedPkgs) continue
            if (p in blocked) {
                runCatching { dpm.setPackagesSuspended(admin, arrayOf(p), true) }
                runCatching { dpm.setApplicationHidden(admin, p, true) }
            } else {
                runCatching { dpm.setApplicationHidden(admin, p, false) }
                runCatching { dpm.setPackagesSuspended(admin, arrayOf(p), false) }
            }
        }
        lines += "Blocked apps: ${blocked.size}"
    }

    private fun hardenAndDefaultBrowser(
        dpm: DevicePolicyManager, admin: ComponentName, pkg: String, lines: MutableList<String>,
    ) {
        runCatching { dpm.setUninstallBlocked(admin, pkg, true) }
        // Maximum Device Owner hardening (preserving ADB debugging for local builds):
        // blocks safe mode, guest/secondary user profiles, VPN tampering, system clock
        // manipulation (which could fast-forward wait timers), and in-Settings factory reset.
        for (restriction in HARDENING_RESTRICTIONS) {
            runCatching { dpm.addUserRestriction(admin, restriction) }
        }
        runCatching {
            dpm.clearPackagePersistentPreferredActivities(admin, pkg)
            val web = IntentFilter(Intent.ACTION_VIEW).apply {
                addCategory(Intent.CATEGORY_DEFAULT)
                addCategory(Intent.CATEGORY_BROWSABLE)
                addDataScheme("http")
                addDataScheme("https")
            }
            dpm.addPersistentPreferredActivity(admin, web, ComponentName(pkg, "$pkg.BrowserActivity"))
        }
        lines += "Default browser & anti-tamper: enforced"
    }

    private val HARDENING_RESTRICTIONS = listOf(
        UserManager.DISALLOW_SAFE_BOOT,
        UserManager.DISALLOW_ADD_USER,
        UserManager.DISALLOW_CONFIG_VPN,
        UserManager.DISALLOW_CONFIG_DATE_TIME,
        UserManager.DISALLOW_FACTORY_RESET,
    )

    /**
     * Pluckeye-style delay-gated uninstall: ONLY releases Device Owner and launches the system
     * uninstall dialog when `dorabora_core` confirms `uninstall_authorized == true` (after the
     * full configured reflection delay has matured).
     */
    fun releaseDeviceOwnerForUninstall(context: Context): Boolean {
        val store = Store.get(context)
        val snapJson = runCatching {
            org.json.JSONObject(store.core.dispatchRpc("""{"op":"get_snapshot"}""").responseJson)
                .optJSONObject("snapshot")
        }.getOrNull()
        if (snapJson?.optBoolean("uninstall_authorized", false) != true) {
            return false
        }
        val dpm = context.getSystemService(Context.DEVICE_POLICY_SERVICE) as DevicePolicyManager
        val admin = AdminReceiver.componentName(context)
        val pkg = context.packageName
        if (dpm.isDeviceOwnerApp(pkg)) {
            OrphanRepair.run(dpm, admin, context.packageManager, emptySet(), pkg)
            runCatching { dpm.setAlwaysOnVpnPackage(admin, null, false) }
            for (restriction in HARDENING_RESTRICTIONS) {
                runCatching { dpm.clearUserRestriction(admin, restriction) }
            }
            runCatching { dpm.clearPackagePersistentPreferredActivities(admin, pkg) }
            runCatching { dpm.setUninstallBlocked(admin, pkg, false) }
            @Suppress("DEPRECATION")
            runCatching { dpm.clearDeviceOwnerApp(pkg) }
        }
        runCatching {
            if (dpm.isAdminActive(admin)) {
                dpm.removeActiveAdmin(admin)
            }
        }
        runCatching {
            val uninstallIntent = Intent(Intent.ACTION_DELETE, android.net.Uri.parse("package:$pkg")).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(uninstallIntent)
        }
        return true
    }
}
