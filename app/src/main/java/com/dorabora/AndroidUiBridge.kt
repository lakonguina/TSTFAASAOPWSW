package com.dorabora

import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.webkit.JavascriptInterface
import com.dorabora.core.coreVersion
import org.json.JSONArray
import org.json.JSONObject

/**
 * `@JavascriptInterface` bridge connecting the shared `@dorabora/ui` Lit Chrome WebUI
 * to the shared Rust [Store], [PolicyManager], and Android's native [BrowserTab] pool.
 *
 * Threading invariant:
 * - Data/RPC methods run thread-safely on the WebView JavaBridge thread via Rust `Mutex<Store>`.
 * - View/WebView mutations always hop onto [mainHandler] (`Looper.getMainLooper()`).
 */
internal class AndroidUiBridge(
    private val activity: BrowserActivity,
    private val store: Store,
) {
    private val appContext: Context = activity.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())

    @JavascriptInterface
    fun dispatchRpc(requestJson: String): String = runCatching {
        val out = store.core.dispatchRpc(requestJson)
        FirebaseCloud.recordRuleChangeFromRpc(appContext, requestJson)
        if (out.mutated) {
            mainHandler.post { ElementHider.sync(store) }
            PolicyManager.reconcileAsync(appContext)
        }
        out.responseJson
    }.getOrElse { err ->
        JSONObject()
            .put("status", "error")
            .put("message", err.message ?: "Android RPC error")
            .toString()
    }

    @JavascriptInterface
    fun getHostInfoJson(): String {
        val isOwner = PolicyManager.isDeviceOwnerFast(appContext)
        PolicyManager.reconcileAsync(appContext)
        val summary = if (isOwner) {
            "Device Owner active · system-wide protection enforced."
        } else {
            "Not Device Owner · run adb shell dpm set-device-owner com.dorabora/.AdminReceiver"
        }
        return JSONObject()
            .put("platform", "android")
            .put("inlineWebview", false)
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("coreVersion", coreVersion())
            .put("isDev", false)
            .put("devSystemDaemon", false)
            .put("enforcementActive", isOwner)
            .put("enforcementSummary", summary)
            .put("webviewPartition", "android-default")
            .toString()
    }

    @JavascriptInterface
    fun getInstalledAppsJson(): String = InstalledApps.toJson(appContext)

    @JavascriptInterface
    fun fetchSuggestionsJson(query: String): String {
        val q = query.trim()
        if (q.length < 2) return "[]"
        return runCatching {
            val url =
                "https://suggestqueries.google.com/complete/search?client=chrome&q=${Uri.encode(q)}"
            val body = Downloads.getText(url) ?: return "[]"
            val parsed = JSONArray(body)
            val list = parsed.optJSONArray(1) ?: return "[]"
            val out = JSONArray()
            for (i in 0 until minOf(6, list.length())) {
                out.put(list.optString(i))
            }
            out.toString()
        }.getOrDefault("[]")
    }

    @JavascriptInterface
    fun importBlocklistUrlJson(name: String, url: String): String {
        val trimmedUrl = url.trim()
        val rawText = Downloads.getText(trimmedUrl)
            ?: return JSONObject()
                .put("status", "error")
                .put("message", "Could not download blocklist URL")
                .toString()

        val rpcReq = JSONObject()
            .put("op", "import_blocklist_text")
            .put("name", name.trim().ifEmpty { "Imported list" })
            .put("source_url", trimmedUrl)
            .put("raw_text", rawText)
            .toString()

        return dispatchRpc(rpcReq)
    }

    @JavascriptInterface
    fun checkForUpdatesAsync() {
        Updater.checkNow(appContext) { status ->
            activity.emitHostEvent(
                "update-result",
                JSONObject().put("status", status),
            )
        }
    }

    @JavascriptInterface
    fun shareUrl(url: String) {
        mainHandler.post {
            runCatching {
                val send = Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, url)
                activity.startActivity(Intent.createChooser(send, null))
            }
        }
    }

    @JavascriptInterface
    fun copyText(text: String) {
        mainHandler.post {
            val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
            cm?.setPrimaryClip(ClipData.newPlainText("text", text))
        }
    }

    @JavascriptInterface
    fun readClipboardText(): String = activity.readClipboardTextSync()

    @JavascriptInterface
    fun clearSiteData(url: String) {
        mainHandler.post {
            activity.clearSiteData(url)
        }
    }

    @JavascriptInterface
    fun clearIncognitoData() {
        mainHandler.post {
            activity.clearIncognitoData()
        }
    }

    @JavascriptInterface
    fun allowInsecureHost(host: String) {
        mainHandler.post {
            activity.allowInsecureHost(host)
        }
    }

    @JavascriptInterface
    fun tabPrint(tabId: String) {
        mainHandler.post {
            activity.printNativeTab(tabId)
        }
    }

    @JavascriptInterface
    fun tabSavePage(tabId: String) {
        mainHandler.post {
            activity.saveNativeTabArchive(tabId)
        }
    }

    @JavascriptInterface
    fun openDownloads() {
        mainHandler.post {
            runCatching {
                activity.startActivity(Intent(DownloadManager.ACTION_VIEW_DOWNLOADS))
            }
        }
    }

    @JavascriptInterface
    fun setOverlayExpanded(expanded: Boolean) {
        mainHandler.post {
            activity.setOverlayExpanded(expanded)
        }
    }

    @JavascriptInterface
    fun setThemeSurface(surfaceHex: String, isDark: Boolean) {
        mainHandler.post {
            activity.applyThemeSurface(surfaceHex, isDark)
        }
    }

    @JavascriptInterface
    fun tabOpen(tabId: String, url: String) {
        mainHandler.post {
            activity.openOrLoadNativeTab(tabId, url, incognito = false)
        }
    }

    @JavascriptInterface
    fun tabOpenIncognito(tabId: String, url: String) {
        mainHandler.post {
            activity.openOrLoadNativeTab(tabId, url, incognito = true)
        }
    }

    @JavascriptInterface
    fun tabSelect(tabId: String) {
        mainHandler.post {
            activity.selectNativeTab(tabId)
        }
    }

    @JavascriptInterface
    fun tabHideAll() {
        mainHandler.post {
            activity.hideAllNativeTabs()
        }
    }

    @JavascriptInterface
    fun tabClose(tabId: String) {
        mainHandler.post {
            activity.closeNativeTab(tabId)
        }
    }

    @JavascriptInterface
    fun tabNav(tabId: String, action: String) {
        mainHandler.post {
            activity.navNativeTab(tabId, action)
        }
    }

    @JavascriptInterface
    fun tabSetDesktopMode(tabId: String, enabled: Boolean) {
        mainHandler.post {
            activity.setNativeTabDesktopMode(tabId, enabled)
        }
    }

    @JavascriptInterface
    fun tabFind(tabId: String, query: String, forward: Boolean) {
        mainHandler.post {
            activity.findInNativeTab(tabId, query, forward)
        }
    }

    @JavascriptInterface
    fun tabClearFind(tabId: String) {
        mainHandler.post {
            activity.clearFindInNativeTab(tabId)
        }
    }

    @JavascriptInterface
    fun getSitePermissionsJson(): String = activity.getSitePermissionsJson()

    @JavascriptInterface
    fun setSitePermissionJson(
        origin: String,
        permission: String,
        setting: String,
    ): String = activity.setSitePermission(origin, permission, setting)

    @JavascriptInterface
    fun setDefaultPermissionJson(permission: String, setting: String): String =
        activity.setDefaultPermission(permission, setting)

    @JavascriptInterface
    fun resetSitePermissionsJson(origin: String): String =
        activity.resetSitePermissions(origin)

    @JavascriptInterface
    fun cloudGetStatusJson(): String = FirebaseCloud.getStatusJson(activity)

    @JavascriptInterface
    fun cloudAcceptTermsJson(version: String): String =
        FirebaseCloud.acceptTerms(activity, version)

    @JavascriptInterface
    fun cloudSignInGoogle() {
        mainHandler.post {
            FirebaseCloud.signInWithGoogle(
                activity = activity,
                onStatusUpdated = { freshStatusJson ->
                    activity.emitUiEvent("cloud-status", JSONObject(freshStatusJson))
                },
            ) { statusJson, error ->
                activity.emitUiEvent(
                    "cloud-auth-result",
                    JSONObject()
                        .put("status", JSONObject(statusJson))
                        .put("error", error ?: JSONObject.NULL),
                )
            }
        }
    }

    @JavascriptInterface
    fun openUsageAccessSettings() {
        mainHandler.post {
            FirebaseCloud.openUsageAccessSettings(activity)
        }
    }

    @JavascriptInterface
    fun openNotificationAccessSettings() {
        mainHandler.post {
            FirebaseCloud.openNotificationAccessSettings(activity)
        }
    }

    @JavascriptInterface
    fun requestLocationPermission() {
        mainHandler.post {
            activity.ensureAndroidPermissions(
                arrayOf(android.Manifest.permission.ACCESS_COARSE_LOCATION),
            ) { granted ->
                if (
                    !granted &&
                    !DeviceContext.hasLocationPermission(activity) &&
                    !activity.shouldShowRequestPermissionRationale(
                        android.Manifest.permission.ACCESS_COARSE_LOCATION,
                    )
                ) {
                    runCatching {
                        val intent = Intent(
                            android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.parse("package:${activity.packageName}"),
                        )
                        activity.startActivity(intent)
                    }
                }
                activity.emitUiEvent(
                    "cloud-status",
                    JSONObject(FirebaseCloud.getStatusJson(activity)),
                )
            }
        }
    }

    @JavascriptInterface
    fun setDefaultBrowser() {
        mainHandler.post {
            FirebaseCloud.requestDefaultBrowser(activity)
        }
    }

    @JavascriptInterface
    fun cloudSignOut(): String = FirebaseCloud.signOut(activity)

    @JavascriptInterface
    fun cloudUpdatePrefsJson(patchJson: String): String {
        val obj = runCatching { JSONObject(patchJson) }.getOrNull() ?: JSONObject()
        val apiUrl = if (obj.has("apiUrl") && !obj.isNull("apiUrl")) obj.optString("apiUrl") else null
        val enabled = if (obj.has("telemetryEnabled") && !obj.isNull("telemetryEnabled")) obj.optBoolean("telemetryEnabled") else null
        val titles = if (obj.has("capturePageTitles") && !obj.isNull("capturePageTitles")) obj.optBoolean("capturePageTitles") else null
        val excluded = if (obj.has("excludedDomains") && !obj.isNull("excludedDomains")) obj.optJSONArray("excludedDomains")?.toString() else null
        return FirebaseCloud.updatePrefs(activity, apiUrl, enabled, titles, excluded)
    }

    @JavascriptInterface
    fun cloudSyncNow() {
        FirebaseCloud.syncNowAsync(activity) { statusJson ->
            activity.emitUiEvent(
                "cloud-sync-result",
                JSONObject().put("status", JSONObject(statusJson)),
            )
        }
    }

    @JavascriptInterface
    fun cloudGetStatsOverview(days: Int, platform: String, state: String, flush: Boolean) {
        FirebaseCloud.getStatsOverviewAsync(activity, days, platform, state, flush) { dataJson, err ->
            val payload = JSONObject()
            if (dataJson != null) {
                payload.put("data", JSONObject(dataJson))
            }
            payload.put("error", err ?: JSONObject.NULL)
            activity.emitUiEvent("cloud-stats-result", payload)
        }
    }

    @JavascriptInterface
    fun reportOpenTabsJson(payloadJson: String) {
        activity.handleReportOpenTabs(payloadJson)
    }

    @JavascriptInterface
    fun completeUninstall(): Boolean = PolicyManager.releaseDeviceOwnerForUninstall(activity)

    @JavascriptInterface
    fun setFloatingNavState(activeSpace: String, visible: Boolean) {
        mainHandler.post {
            activity.updateFloatingNavState(activeSpace, visible)
        }
    }

    @JavascriptInterface
    fun setFloatingNavScrollHidden(hidden: Boolean) {
        mainHandler.post {
            activity.setFloatingNavScrollHidden(hidden)
        }
    }

    @JavascriptInterface
    fun closeApp() {
        mainHandler.post {
            activity.finish()
        }
    }
}
