package com.tstfaasaopwsw

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.os.Bundle
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.webkit.WebViewAssetLoader
import kotlin.math.roundToInt
import org.json.JSONObject

/**
 * Thin Android Chromium host (`0` lines of Jetpack Compose):
 * - Layer 0: [contentContainer] hosting the active tab's native 120Hz [BrowserTab] WebView.
 * - Layer 1: [uiWebView] serving the shared `@tst/ui` Lit Chrome Material 3 WebUI via
 *   [WebViewAssetLoader] (`https://appassets.androidplatform.net/assets/ui/index.html`).
 *
 * When browsing a live HTTP(S) page with no open popover/sheet, [uiWebView] collapses to the
 * `56dp` top Chrome toolbar height so web pages receive direct hardware touch, fling, pinch-zoom,
 * and pull-to-refresh. Whenever an overlay or `tst://` page opens, [uiWebView] expands to
 * `MATCH_PARENT` with a transparent backdrop so menus float smoothly over the live page.
 */
class BrowserActivity : ComponentActivity() {

    private lateinit var store: Store
    private lateinit var rootLayout: FrameLayout
    private lateinit var contentContainer: FrameLayout
    private lateinit var uiWebView: WebView

    private val tabs = LinkedHashMap<String, BrowserTab>()
    private var activeNativeTabId: String? = null
    private var overlayExpanded: Boolean = true
    private var statusBarInsetPx: Int = 0
    private var navBarInsetPx: Int = 0
    private var uiPageLoaded: Boolean = false
    private var pendingLaunchUrl: String? = null

    private val cosmeticListener: () -> Unit = {
        val script = ElementHider.scriptFor(store)
        for (tab in tabs.values) {
            tab.syncCosmetics(script)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()

        Updater.checkInBackground(this)
        ImportedLists.seedBuiltins(this)
        ImportedLists.refreshInBackground(this)

        store = Store.get(this)
        ElementHider.addListener(cosmeticListener)
        pendingLaunchUrl = extractExternalUrl(intent)

        rootLayout = FrameLayout(this)
        contentContainer = FrameLayout(this)
        rootLayout.addView(
            contentContainer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        uiWebView = WebView(this).apply {
            setBackgroundColor(Color.TRANSPARENT)
            isVerticalScrollBarEnabled = false
            isHorizontalScrollBarEnabled = false
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true
            settings.allowFileAccess = false
            settings.allowContentAccess = false
            settings.setSupportZoom(false)
            addJavascriptInterface(AndroidUiBridge(this@BrowserActivity, store), "tstAndroid")
            webViewClient = object : WebViewClient() {
                override fun shouldInterceptRequest(
                    view: WebView,
                    request: WebResourceRequest,
                ): WebResourceResponse? {
                    val reqUrl = request.url
                    if (
                        reqUrl.host == "appassets.androidplatform.net" &&
                        reqUrl.path?.startsWith("/app-icon/") == true
                    ) {
                        val pkg = reqUrl.path?.removePrefix("/app-icon/").orEmpty()
                        return loadAndroidAppIconResponse(pkg)
                    }
                    return assetLoader.shouldInterceptRequest(reqUrl)
                }

                override fun onPageFinished(view: WebView, url: String?) {
                    uiPageLoaded = true
                    pushWindowInsetsToCss()
                    pendingLaunchUrl?.let { target ->
                        pendingLaunchUrl = null
                        emitHostEvent("new-tab", JSONObject().put("url", target))
                    }
                }
            }
        }

        rootLayout.addView(
            uiWebView,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
                Gravity.TOP,
            ),
        )
        setContentView(rootLayout)

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            statusBarInsetPx = sysBars.top
            navBarInsetPx = maxOf(sysBars.bottom, ime.bottom)
            applyLayerGeometry()
            pushWindowInsetsToCss()
            WindowInsetsCompat.CONSUMED
        }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (!uiPageLoaded) {
                        finish()
                        return
                    }
                    uiWebView.evaluateJavascript(
                        "Boolean(window.__tstHandleSystemBack && window.__tstHandleSystemBack())",
                    ) { result ->
                        if (result != "true") {
                            finish()
                        }
                    }
                }
            },
        )

        uiWebView.loadUrl(UI_ENTRY_URL)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        val externalUrl = extractExternalUrl(intent) ?: return
        if (uiPageLoaded) {
            emitHostEvent("new-tab", JSONObject().put("url", externalUrl))
        } else {
            pendingLaunchUrl = externalUrl
        }
    }

    override fun onResume() {
        super.onResume()
        Updater.checkInBackground(this)
        Thread { runCatching { PolicyManager.reconcile(applicationContext) } }
            .apply { isDaemon = true }
            .start()
    }

    override fun onDestroy() {
        ElementHider.removeListener(cosmeticListener)
        for (tab in tabs.values) {
            tab.close()
        }
        tabs.clear()
        uiWebView.destroy()
        super.onDestroy()
    }

    private fun extractExternalUrl(intent: Intent?): String? =
        intent?.dataString?.trim()?.takeIf {
            it.startsWith("http://") || it.startsWith("https://")
        }

    private fun loadAndroidAppIconResponse(pkg: String): WebResourceResponse? {
        if (pkg.isBlank()) return null
        return runCatching {
            val ai = packageManager.getApplicationInfo(
                pkg,
                PackageManager.MATCH_UNINSTALLED_PACKAGES,
            )
            val drawable = packageManager.getApplicationIcon(ai)
            val sizePx = 96
            val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(bmp)
            drawable.setBounds(0, 0, sizePx, sizePx)
            drawable.draw(canvas)
            val out = ByteArrayOutputStream()
            bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
            bmp.recycle()
            WebResourceResponse(
                "image/png",
                null,
                200,
                "OK",
                mapOf("Cache-Control" to "public, max-age=86400"),
                ByteArrayInputStream(out.toByteArray()),
            )
        }.getOrNull()
    }

    private fun toolbarHeightPx(): Int =
        (TOOLBAR_HEIGHT_DP * resources.displayMetrics.density).roundToInt()

    private fun applyLayerGeometry() {
        val topOffset = statusBarInsetPx + toolbarHeightPx()

        val contentLp = contentContainer.layoutParams as FrameLayout.LayoutParams
        if (contentLp.topMargin != topOffset || contentLp.bottomMargin != navBarInsetPx) {
            contentLp.topMargin = topOffset
            contentLp.bottomMargin = navBarInsetPx
            contentContainer.layoutParams = contentLp
        }

        val desiredUiHeight = if (overlayExpanded) {
            ViewGroup.LayoutParams.MATCH_PARENT
        } else {
            topOffset
        }
        val uiLp = uiWebView.layoutParams as FrameLayout.LayoutParams
        val desiredBottomMargin = if (overlayExpanded) navBarInsetPx else 0
        if (uiLp.height != desiredUiHeight || uiLp.bottomMargin != desiredBottomMargin) {
            uiLp.height = desiredUiHeight
            uiLp.bottomMargin = desiredBottomMargin
            uiWebView.layoutParams = uiLp
        }
    }

    private fun pushWindowInsetsToCss() {
        if (!uiPageLoaded) return
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val topCssPx = statusBarInsetPx / density
        val script =
            "document.documentElement.style.setProperty('--tst-top-inset','${topCssPx}px');"
        uiWebView.evaluateJavascript(script, null)
    }

    internal fun setOverlayExpanded(expanded: Boolean) {
        if (overlayExpanded == expanded) return
        overlayExpanded = expanded
        applyLayerGeometry()
    }

    internal fun emitHostEvent(eventName: String, payload: JSONObject) {
        if (!uiPageLoaded) return
        val nameJson = JSONObject.quote(eventName)
        val script =
            "window.__tstOnHostEvent && window.__tstOnHostEvent($nameJson, ${payload});"
        uiWebView.post {
            if (!isDestroyed) {
                uiWebView.evaluateJavascript(script, null)
            }
        }
    }

    internal fun openOrLoadNativeTab(tabId: String, url: String) {
        val tab = tabs.getOrPut(tabId) {
            BrowserTab(
                context = this,
                tabId = tabId,
                store = store,
                onTabEvent = { ev -> emitHostEvent("tab-event", ev) },
                onNewTabRequested = { target ->
                    emitHostEvent("new-tab", JSONObject().put("url", target))
                },
                onDownloadStarted = { dlUrl, name ->
                    emitHostEvent(
                        "download",
                        JSONObject().put("url", dlUrl).put("name", name),
                    )
                },
            )
        }
        tab.load(url)
        if (activeNativeTabId == tabId) {
            attachActiveTabView(tab)
        }
    }

    internal fun selectNativeTab(tabId: String) {
        activeNativeTabId = tabId
        val tab = tabs[tabId]
        if (tab != null) {
            attachActiveTabView(tab)
            contentContainer.visibility = View.VISIBLE
        } else {
            contentContainer.removeAllViews()
            contentContainer.visibility = View.INVISIBLE
        }
    }

    internal fun hideAllNativeTabs() {
        activeNativeTabId = null
        contentContainer.removeAllViews()
        contentContainer.visibility = View.INVISIBLE
    }

    private fun attachActiveTabView(tab: BrowserTab) {
        if (contentContainer.childCount == 1 && contentContainer.getChildAt(0) === tab.swipeContainer) {
            contentContainer.visibility = View.VISIBLE
            return
        }
        (tab.swipeContainer.parent as? ViewGroup)?.removeView(tab.swipeContainer)
        contentContainer.removeAllViews()
        contentContainer.addView(
            tab.swipeContainer,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        contentContainer.visibility = View.VISIBLE
    }

    internal fun closeNativeTab(tabId: String) {
        val removed = tabs.remove(tabId) ?: return
        removed.close()
        if (activeNativeTabId == tabId) {
            hideAllNativeTabs()
        }
    }

    internal fun navNativeTab(tabId: String, action: String) {
        tabs[tabId]?.navAction(action)
    }

    internal fun setNativeTabDesktopMode(tabId: String, enabled: Boolean) {
        tabs[tabId]?.setDesktopMode(enabled)
    }

    internal fun findInNativeTab(tabId: String, query: String, forward: Boolean) {
        tabs[tabId]?.find(query, forward)
    }

    internal fun clearFindInNativeTab(tabId: String) {
        tabs[tabId]?.clearFind()
    }

    private companion object {
        const val TOOLBAR_HEIGHT_DP = 56f
        const val UI_ENTRY_URL = "https://appassets.androidplatform.net/assets/ui/index.html"
    }
}
