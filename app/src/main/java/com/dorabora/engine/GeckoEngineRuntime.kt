package com.dorabora.engine

import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CopyOnWriteArraySet
import org.json.JSONArray
import org.json.JSONObject
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoRuntimeSettings
import org.mozilla.geckoview.StorageController
import org.mozilla.geckoview.WebExtension

/**
 * Process-scoped [GeckoRuntime] implementation of [BrowserEngine].
 *
 * Architectural & security invariants:
 * - Exactly one [GeckoRuntime] exists per Android application process (survives Activity recreate).
 * - Hardens engine settings (`aboutConfigEnabled = false`, `remoteDebuggingEnabled = false`,
 *   `enterpriseRootsEnabled = false`, `translationsOfferPopup = false`) so zero internal Gecko
 *   surfaces or Firefox popups leak into the Chrome Material 3 UX.
 * - Installs the built-in WebExtension (`resource://android/assets/gecko_extension/`) sharing
 *   `cosmetics_rules.js` and `cosmetics_content.js` byte-for-byte with Desktop Pure Chromium,
 *   including private/incognito tab authorization (`setAllowedInPrivateBrowsing(ext, true)`).
 */
class GeckoBrowserEngine private constructor(context: Context) : BrowserEngine {

    private val appContext: Context = context.applicationContext
    private val mainHandler = Handler(Looper.getMainLooper())
    internal val runtime: GeckoRuntime

    private val backgroundPorts = CopyOnWriteArraySet<WebExtension.Port>()
    private val extensionListeners = CopyOnWriteArraySet<(WebExtension) -> Unit>()
    @Volatile internal var builtInExtension: WebExtension? = null
        private set

    @Volatile private var latestEnabledElements: List<String> = emptyList()
    @Volatile private var latestRemoteCosmetics: Boolean = false

    init {
        val settings = GeckoRuntimeSettings.Builder()
            .javaScriptEnabled(true)
            .webManifest(true)
            .extensionsWebAPIEnabled(true)
            .extensionsProcessEnabled(true)
            .aboutConfigEnabled(false)
            .remoteDebuggingEnabled(false)
            .enterpriseRootsEnabled(false)
            .automaticFontSizeAdjustment(true)
            .doubleTapZoomingEnabled(true)
            .inputAutoZoomEnabled(true)
            .loginAutofillEnabled(true)
            .translationsOfferPopup(false)
            .crashPullNeverShowAgain(true)
            .preferredColorScheme(GeckoRuntimeSettings.COLOR_SCHEME_SYSTEM)
            .build()

        runtime = GeckoRuntime.create(appContext, settings)
        installBuiltInCosmeticsExtension()
    }

    override fun warmUp() {
        runCatching { runtime.warmUp() }
    }

    override fun setPreferredColorScheme(isDark: Boolean?) {
        val scheme = when (isDark) {
            true -> GeckoRuntimeSettings.COLOR_SCHEME_DARK
            false -> GeckoRuntimeSettings.COLOR_SCHEME_LIGHT
            null -> GeckoRuntimeSettings.COLOR_SCHEME_SYSTEM
        }
        runCatching { runtime.settings.setPreferredColorScheme(scheme) }
    }

    override fun syncCosmetics(enabledElements: List<String>, remoteCosmetics: Boolean) {
        latestEnabledElements = enabledElements.toList()
        latestRemoteCosmetics = remoteCosmetics
        val payload = buildCosmeticsSyncJson()
        mainHandler.post {
            for (port in backgroundPorts) {
                runCatching { port.postMessage(payload) }
            }
        }
    }

    override fun createTabSession(
        config: TabSessionConfig,
        hostAccess: BrowserHostAccess,
        callbacks: TabSessionCallbacks,
    ): EngineTabSession = GeckoTabSession(
        activityContext = (hostAccess as? ActivityContextProvider)?.activityContext ?: appContext,
        engine = this,
        config = config,
        host = hostAccess,
        callbacks = callbacks,
    )

    override fun clearSiteData(rawUrl: String) {
        val clean = if (rawUrl.startsWith("view-source:", ignoreCase = true)) {
            rawUrl.substring(12)
        } else {
            rawUrl
        }
        val host = runCatching { Uri.parse(clean).host?.lowercase().orEmpty() }.getOrDefault("")
        if (host.isEmpty()) return
        val flags = StorageController.ClearFlags.SITE_DATA or
            StorageController.ClearFlags.ALL_CACHES or
            StorageController.ClearFlags.AUTH_SESSIONS
        runCatching {
            runtime.storageController.clearDataFromHost(host, flags)
            runtime.storageController.clearDataFromBaseDomain(host, flags)
        }
    }

    override fun clearPrivateBrowsingData() {
        // Private GeckoSessions (`usePrivateMode(true)`) isolate cookies/storage in RAM and drop
        // them automatically when the last private session closes; also clear transient auth caches.
        runCatching {
            runtime.storageController.clearData(StorageController.ClearFlags.AUTH_SESSIONS)
        }
    }

    internal fun onExtensionReady(listener: (WebExtension) -> Unit): () -> Unit {
        val current = builtInExtension
        if (current != null) {
            listener(current)
            return {}
        }
        extensionListeners.add(listener)
        return { extensionListeners.remove(listener) }
    }

    private fun installBuiltInCosmeticsExtension() {
        val messageDelegate = object : WebExtension.MessageDelegate {
            override fun onConnect(port: WebExtension.Port) {
                backgroundPorts.add(port)
                port.setDelegate(
                    object : WebExtension.PortDelegate {
                        override fun onPortMessage(message: Any, port: WebExtension.Port) {
                            runCatching { port.postMessage(buildCosmeticsSyncJson()) }
                        }

                        override fun onDisconnect(port: WebExtension.Port) {
                            backgroundPorts.remove(port)
                        }
                    },
                )
                runCatching { port.postMessage(buildCosmeticsSyncJson()) }
            }
        }

        runtime.webExtensionController
            .ensureBuiltIn(EXTENSION_URI, EXTENSION_ID)
            .then { ext ->
                if (ext != null) {
                    runtime.webExtensionController.setAllowedInPrivateBrowsing(ext, true)
                } else {
                    org.mozilla.geckoview.GeckoResult.fromValue(null)
                }
            }
            .accept(
                { ext ->
                    if (ext != null) {
                        ext.setMessageDelegate(messageDelegate, NATIVE_APP_BG)
                        builtInExtension = ext
                        for (cb in extensionListeners) {
                            runCatching { cb(ext) }
                        }
                        extensionListeners.clear()
                    }
                },
                { /* logged via Sentry non-fatal if needed; never crash host */ },
            )
    }

    private fun buildCosmeticsSyncJson(): JSONObject {
        val arr = JSONArray()
        for (item in latestEnabledElements) {
            arr.put(item)
        }
        return JSONObject()
            .put("type", "sync_cosmetics")
            .put("enabledElements", arr)
            .put("remoteCosmetics", latestRemoteCosmetics)
    }

    /** Optional marker allowing [BrowserHostAccess] to supply the visual Activity context for Views/Dialogs. */
    interface ActivityContextProvider {
        val activityContext: Context
    }

    companion object {
        const val EXTENSION_ID = "dorabora-extension@dorabora.app"
        const val EXTENSION_URI = "resource://android/assets/gecko_extension/"
        const val NATIVE_APP_BG = "dorabora_android"
        const val NATIVE_APP_TAB = "dorabora_android_tab"

        @Volatile private var instance: GeckoBrowserEngine? = null

        fun get(context: Context): GeckoBrowserEngine {
            return instance ?: synchronized(this) {
                instance ?: GeckoBrowserEngine(context.applicationContext).also { instance = it }
            }
        }
    }
}
