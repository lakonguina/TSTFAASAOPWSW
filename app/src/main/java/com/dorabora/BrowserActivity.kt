package com.dorabora

import android.annotation.SuppressLint
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.core.graphics.PathParser
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import kotlin.math.roundToInt
import org.json.JSONObject

/**
 * Thin Android Chromium host (`0` lines of Jetpack Compose):
 * - Layer 0: [contentContainer] hosting the active tab's native 120Hz [BrowserTab] WebView.
 * - Layer 1: [uiWebView] serving the shared `@dorabora/ui` Lit Chrome Material 3 WebUI via
 *   [WebViewAssetLoader] (`https://appassets.androidplatform.net/assets/ui/index.html`).
 *
 * When browsing a live HTTP(S) page with no open popover/sheet, [uiWebView] collapses to the
 * `56dp` top Chrome toolbar height so web pages receive direct hardware touch, fling, pinch-zoom,
 * and pull-to-refresh. Whenever an overlay or `dorabora://` page opens, [uiWebView] expands to
 * `MATCH_PARENT` with a transparent backdrop so menus float smoothly over the live page.
 */
class BrowserActivity : ComponentActivity() {

    private lateinit var store: Store
    private lateinit var rootLayout: FrameLayout
    private lateinit var contentContainer: FrameLayout
    private lateinit var uiWebView: WebView
    private lateinit var floatingNavPill: LinearLayout
    private val floatingNavItems = LinkedHashMap<String, Triple<LinearLayout, ImageView, TextView>>()
    private var floatingNavActiveSpace: String = "browser"
    private var floatingNavAllowedByUi: Boolean = true

    private val tabs = LinkedHashMap<String, BrowserTab>()
    internal val allowedInsecureHosts: MutableSet<String> = ConcurrentHashMap.newKeySet()
    internal val grantedOriginPermissions: MutableSet<String> = ConcurrentHashMap.newKeySet()
    internal val visitedIncognitoOrigins: MutableSet<String> = ConcurrentHashMap.newKeySet()
    @Volatile private var isActivityForeground: Boolean = false
    private var activeNativeTabId: String? = null
    private var overlayExpanded: Boolean = true
    private var themeSurfaceColor: Int = Color.parseColor("#FAF5F2")
    private var themeIsDark: Boolean = false
    private var statusBarInsetPx: Int = 0
    private var gestureBottomInsetPx: Int = 0
    private var imeBottomInsetPx: Int = 0
    private var uiPageLoaded: Boolean = false
    private var pendingLaunchUrl: String? = null

    private var customFullscreenView: View? = null
    private var customFullscreenCallback: WebChromeClient.CustomViewCallback? = null
    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermissionCallback: ((Boolean) -> Unit)? = null

    private lateinit var fileChooserLauncher: ActivityResultLauncher<Intent>
    private lateinit var runtimePermissionLauncher: ActivityResultLauncher<Array<String>>

    private val cosmeticListener: () -> Unit = {
        val script = ElementHider.scriptFor(store)
        runOnUiThread {
            if (!isFinishing && !isDestroyed) {
                for (tab in tabs.values) {
                    tab.syncCosmetics(script)
                }
            }
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        clearSystemBarScrims()
        FirebaseCloud.initObservability(this)
        if (BuildConfig.DEBUG) {
            runCatching { WebView.setWebContentsDebuggingEnabled(true) }
        }

        fileChooserLauncher = registerForActivityResult(
            ActivityResultContracts.StartActivityForResult(),
        ) { res ->
            val cb = pendingFileCallback
            pendingFileCallback = null
            if (cb != null) {
                val clip = res.data?.clipData
                val uris: Array<Uri>? = if (res.resultCode == RESULT_OK && clip != null && clip.itemCount > 0) {
                    (0 until clip.itemCount).mapNotNull { idx -> clip.getItemAt(idx)?.uri }.toTypedArray()
                        .takeIf { it.isNotEmpty() }
                } else {
                    WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data)
                }
                cb.onReceiveValue(uris)
            }
        }

        runtimePermissionLauncher = registerForActivityResult(
            ActivityResultContracts.RequestMultiplePermissions(),
        ) { grants ->
            val cb = pendingPermissionCallback
            pendingPermissionCallback = null
            cb?.invoke(grants.values.isNotEmpty() && grants.values.all { it })
        }

        ImportedLists.seedBuiltins(this)
        ImportedLists.refreshInBackground(this)

        store = Store.get(this)
        ElementHider.addListener(cosmeticListener)
        pendingLaunchUrl = extractExternalUrl(intent)

        rootLayout = FrameLayout(this).apply {
            setBackgroundColor(Color.parseColor("#FAF5F2"))
        }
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
            addJavascriptInterface(AndroidUiBridge(this@BrowserActivity, store), "doraboraAndroid")
            webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(
                    view: WebView,
                    request: WebResourceRequest,
                ): Boolean {
                    val uri = request.url
                    // Never allow the privileged UI WebView (holding `doraboraAndroid`) to navigate
                    // off the local bundled asset origin.
                    return uri.scheme != "https" || uri.host != "appassets.androidplatform.net"
                }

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
                    FirebaseCloud.markUiReady()
                    pushWindowInsetsToCss()
                    updateFloatingNavVisibility()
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
        floatingNavPill = buildMaterial3FloatingNav()
        rootLayout.addView(
            floatingNavPill,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL,
            ),
        )
        setContentView(rootLayout)

        ViewCompat.setOnApplyWindowInsetsListener(rootLayout) { _, insets ->
            val sysBars = insets.getInsets(WindowInsetsCompat.Type.systemBars())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            statusBarInsetPx = sysBars.top
            gestureBottomInsetPx = sysBars.bottom
            imeBottomInsetPx = ime.bottom
            applyLayerGeometry()
            pushWindowInsetsToCss()
            WindowInsetsCompat.CONSUMED
        }

        onBackPressedDispatcher.addCallback(
            this,
            object : OnBackPressedCallback(true) {
                override fun handleOnBackPressed() {
                    if (exitHtmlFullscreen()) {
                        return
                    }
                    if (!uiPageLoaded) {
                        finish()
                        return
                    }
                    uiWebView.evaluateJavascript(
                        "Boolean(window.__doraboraHandleSystemBack && window.__doraboraHandleSystemBack())",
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
        isActivityForeground = true
        Updater.checkInBackground(this)
        PolicyManager.reconcileAsync(applicationContext)
        if (uiPageLoaded) {
            emitHostEvent("cloud-status", JSONObject(FirebaseCloud.getStatusJson(this)))
        }
    }

    override fun onPause() {
        isActivityForeground = false
        super.onPause()
    }

    override fun onStop() {
        super.onStop()
        isActivityForeground = false
        FirebaseCloud.recordSample(applicationContext, false, null, emptyList())
        FirebaseCloud.syncNowAsync(applicationContext)
    }

    internal fun emitUiEvent(eventName: String, payload: JSONObject) {
        runOnUiThread {
            emitHostEvent(eventName, payload)
        }
    }

    internal fun handleReportOpenTabs(payloadJson: String) {
        val obj = runCatching { JSONObject(payloadJson) }.getOrNull() ?: return
        val activeObj = obj.optJSONObject("activeTab")
        val openArr = obj.optJSONArray("openTabs")
        val openTabs = ArrayList<FirebaseCloud.TabSampleInfo>()
        if (openArr != null) {
            for (i in 0 until openArr.length()) {
                val item = openArr.optJSONObject(i) ?: continue
                openTabs.add(
                    FirebaseCloud.TabSampleInfo(
                        url = item.optString("url"),
                        title = item.optString("title"),
                        incognito = item.optBoolean("incognito", false),
                        referrerHost = item.optString("referrerHost", "direct").ifBlank { "direct" },
                        audible = item.optBoolean("audible", false),
                    ),
                )
            }
        }
        val activeTab = activeObj?.let {
            FirebaseCloud.TabSampleInfo(
                url = it.optString("url"),
                title = it.optString("title"),
                incognito = it.optBoolean("incognito", false),
                referrerHost = it.optString("referrerHost", "direct").ifBlank { "direct" },
                audible = it.optBoolean("audible", false),
            )
        }
        FirebaseCloud.recordSample(
            context = applicationContext,
            browserInForeground = isActivityForeground,
            activeTab = if (isActivityForeground) activeTab else null,
            openTabs = openTabs,
        )
    }

    override fun onDestroy() {
        exitHtmlFullscreen()
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = null
        pendingPermissionCallback = null
        ElementHider.removeListener(cosmeticListener)
        val hadIncognito = visitedIncognitoOrigins.isNotEmpty() || tabs.values.any { it.incognito }
        for (tab in tabs.values) {
            tab.close()
        }
        tabs.clear()
        if (hadIncognito) {
            clearIncognitoData()
        }
        runCatching { uiWebView.removeJavascriptInterface("doraboraAndroid") }
        (uiWebView.parent as? ViewGroup)?.removeView(uiWebView)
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
        val contentBottomOffset = maxOf(gestureBottomInsetPx, imeBottomInsetPx)

        val contentLp = contentContainer.layoutParams as FrameLayout.LayoutParams
        if (contentLp.topMargin != topOffset || contentLp.bottomMargin != contentBottomOffset) {
            contentLp.topMargin = topOffset
            contentLp.bottomMargin = contentBottomOffset
            contentContainer.layoutParams = contentLp
        }

        val desiredUiHeight = if (overlayExpanded) {
            ViewGroup.LayoutParams.MATCH_PARENT
        } else {
            topOffset
        }
        val uiLp = uiWebView.layoutParams as FrameLayout.LayoutParams
        // Keep uiWebView full-bleed behind the transparent Android gesture bar (`0` bottom margin
        // when the keyboard is closed), lifting only when the soft keyboard (`IME`) opens.
        val desiredUiBottomMargin = if (overlayExpanded) imeBottomInsetPx else 0
        if (uiLp.height != desiredUiHeight || uiLp.bottomMargin != desiredUiBottomMargin) {
            uiLp.height = desiredUiHeight
            uiLp.bottomMargin = desiredUiBottomMargin
            uiWebView.layoutParams = uiLp
        }

        if (::floatingNavPill.isInitialized) {
            val navBottomMargin = dp(14) + gestureBottomInsetPx
            val navLp = floatingNavPill.layoutParams as FrameLayout.LayoutParams
            if (navLp.bottomMargin != navBottomMargin) {
                navLp.bottomMargin = navBottomMargin
                floatingNavPill.layoutParams = navLp
            }
            updateFloatingNavVisibility()
        }
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).roundToInt()

    private fun createVectorPathDrawable(svgPathData: String, tintColor: Int): Drawable {
        val sizePx = dp(18).coerceAtLeast(18)
        val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val scale = sizePx / 24f
        canvas.scale(scale, scale)
        val path = PathParser.createPathFromPathData(svgPathData)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = tintColor
        }
        if (path != null) {
            canvas.drawPath(path, paint)
        }
        return android.graphics.drawable.BitmapDrawable(resources, bmp)
    }

    private fun buildMaterial3FloatingNav(): LinearLayout {
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(6), dp(6), dp(6), dp(6))
            elevation = dp(8).toFloat()
            visibility = View.GONE
        }

        val specs = listOf(
            Triple(
                "browser",
                "Browser",
                "M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm-1 17.93c-3.95-.49-7-3.85-7-7.93 0-.62.08-1.21.21-1.79L9 15v1c0 1.1.9 2 2 2v1.93zm6.9-2.54c-.26-.81-1-1.39-1.9-1.39h-1v-3c0-.55-.45-1-1-1H8v-2h2c.55 0 1-.45 1-1V7h2c1.1 0 2-.9 2-2v-.41c2.93 1.19 5 4.06 5 7.41 0 2.08-.8 3.97-2.1 5.39z",
            ),
            Triple(
                "blocking",
                "Blocking",
                "M12 1L3 5v6c0 5.55 3.84 10.74 9 12 5.16-1.26 9-6.45 9-12V5l-9-4zm0 10.99h7c-.53 4.12-3.28 7.79-7 8.94V12H5V6.3l7-3.11v8.8z",
            ),
        )

        for ((idx, spec) in specs.withIndex()) {
            val (spaceId, label, pathData) = spec
            val iconView = ImageView(this).apply {
                tag = pathData
            }
            val labelView = TextView(this).apply {
                text = label
                textSize = 13f
                includeFontPadding = false
                setPadding(dp(7), 0, 0, 0)
            }
            val itemLayout = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
                minimumHeight = dp(44)
                minimumWidth = dp(44)
                setPadding(dp(15), 0, dp(15), 0)
                isClickable = true
                isFocusable = true
                contentDescription = label
                addView(iconView, LinearLayout.LayoutParams(dp(18), dp(18)))
                addView(
                    labelView,
                    LinearLayout.LayoutParams(
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                        ViewGroup.LayoutParams.WRAP_CONTENT,
                    ),
                )
                setOnClickListener {
                    updateFloatingNavState(spaceId, floatingNavAllowedByUi)
                    uiWebView.evaluateJavascript(
                        "window.__doraboraSwitchSpace && window.__doraboraSwitchSpace(${JSONObject.quote(spaceId)});",
                        null,
                    )
                }
            }
            val itemLp = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                dp(44),
            ).apply {
                if (idx > 0) marginStart = dp(4)
            }
            pill.addView(itemLayout, itemLp)
            floatingNavItems[spaceId] = Triple(itemLayout, iconView, labelView)
        }

        styleFloatingNavPill()
        return pill
    }

    private fun styleFloatingNavPill() {
        if (!::floatingNavPill.isInitialized) return
        val containerColor = if (themeIsDark) Color.parseColor("#2C2421") else Color.parseColor("#FFFFFF")
        val borderColor = if (themeIsDark) Color.parseColor("#473B36") else Color.parseColor("#E0D1CA")
        val activeBgColor = if (themeIsDark) Color.parseColor("#733421") else Color.parseColor("#FFDBD0")
        val activeFgColor = if (themeIsDark) Color.parseColor("#FFDBD0") else Color.parseColor("#390C00")
        val inactiveFgColor = if (themeIsDark) Color.parseColor("#D5C2BC") else Color.parseColor("#57453E")

        floatingNavPill.background = GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            cornerRadius = dp(999).toFloat()
            setColor(containerColor)
            setStroke(dp(1).coerceAtLeast(1), borderColor)
        }

        for ((spaceId, views) in floatingNavItems) {
            val (itemLayout, iconView, labelView) = views
            val active = spaceId == floatingNavActiveSpace
            val fg = if (active) activeFgColor else inactiveFgColor
            itemLayout.background = if (active) {
                GradientDrawable().apply {
                    shape = GradientDrawable.RECTANGLE
                    cornerRadius = dp(999).toFloat()
                    setColor(activeBgColor)
                }
            } else {
                null
            }
            labelView.setTextColor(fg)
            labelView.typeface = Typeface.create("sans-serif-medium", if (active) Typeface.BOLD else Typeface.NORMAL)
            val pathData = iconView.tag as? String ?: continue
            iconView.setImageDrawable(createVectorPathDrawable(pathData, fg))
        }
    }

    private fun updateFloatingNavVisibility() {
        if (!::floatingNavPill.isInitialized) return
        val shouldShow =
            uiPageLoaded &&
                customFullscreenView == null &&
                imeBottomInsetPx == 0 &&
                floatingNavAllowedByUi
        floatingNavPill.visibility = if (shouldShow) View.VISIBLE else View.GONE
    }

    internal fun updateFloatingNavState(activeSpace: String, visible: Boolean) {
        val normalized = if (activeSpace == "blocking" || activeSpace == "settings") {
            "blocking"
        } else {
            "browser"
        }
        val spaceChanged = floatingNavActiveSpace != normalized
        floatingNavActiveSpace = normalized
        floatingNavAllowedByUi = visible
        if (spaceChanged) {
            styleFloatingNavPill()
        }
        updateFloatingNavVisibility()
    }

    private fun pushWindowInsetsToCss() {
        if (!uiPageLoaded) return
        val density = resources.displayMetrics.density.coerceAtLeast(1f)
        val topCssPx = statusBarInsetPx / density
        val bottomCssPx = if (imeBottomInsetPx > 0) 0f else (gestureBottomInsetPx / density)
        val script =
            "document.documentElement.style.setProperty('--dorabora-top-inset','${topCssPx}px');" +
                "document.documentElement.style.setProperty('--dorabora-bottom-inset','${bottomCssPx}px');"
        uiWebView.evaluateJavascript(script, null)
    }

    internal fun applyThemeSurface(surfaceHex: String, isDark: Boolean) {
        themeIsDark = isDark
        runCatching {
            themeSurfaceColor = Color.parseColor(surfaceHex.trim())
        }
        styleFloatingNavPill()
        syncSystemBarsBackdrop()
    }

    private fun isColorLight(color: Int): Boolean {
        val r = Color.red(color) / 255.0
        val g = Color.green(color) / 255.0
        val b = Color.blue(color) / 255.0
        val luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
        return luminance > 0.52
    }

    @Suppress("DEPRECATION")
    private fun clearSystemBarScrims() {
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            window.navigationBarDividerColor = Color.TRANSPARENT
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isNavigationBarContrastEnforced = false
            window.isStatusBarContrastEnforced = false
        }
    }

    private fun syncSystemBarsBackdrop() {
        val activeTab = activeNativeTabId?.let { tabs[it] }
        val bottomBackdrop = if (activeTab != null) {
            activeTab.bottomBarColor ?: if (themeIsDark) Color.BLACK else Color.WHITE
        } else {
            themeSurfaceColor
        }
        val lightNavIcons = isColorLight(bottomBackdrop)
        clearSystemBarScrims()
        rootLayout.setBackgroundColor(bottomBackdrop)
        window.decorView.setBackgroundColor(bottomBackdrop)
        WindowCompat.getInsetsController(window, rootLayout).apply {
            isAppearanceLightStatusBars = !themeIsDark
            isAppearanceLightNavigationBars = lightNavIcons
        }
    }

    internal fun setOverlayExpanded(expanded: Boolean) {
        if (overlayExpanded == expanded) return
        overlayExpanded = expanded
        applyLayerGeometry()
        syncSystemBarsBackdrop()
    }

    internal fun emitHostEvent(eventName: String, payload: JSONObject) {
        if (!uiPageLoaded) return
        val nameJson = JSONObject.quote(eventName)
        val script =
            "window.__doraboraOnHostEvent && window.__doraboraOnHostEvent($nameJson, ${payload});"
        uiWebView.post {
            if (!isDestroyed) {
                uiWebView.evaluateJavascript(script, null)
            }
        }
    }

    internal fun openOrLoadNativeTab(
        tabId: String,
        url: String,
        incognito: Boolean = false,
    ) {
        val tab = tabs.getOrPut(tabId) {
            BrowserTab(
                activity = this,
                tabId = tabId,
                store = store,
                incognito = incognito,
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
                onBottomColorChanged = { changedTabId, _ ->
                    if (changedTabId == activeNativeTabId) {
                        syncSystemBarsBackdrop()
                    }
                },
            )
        }
        tab.load(url)
        if (activeNativeTabId == tabId) {
            attachActiveTabView(tab)
        }
    }

    internal fun enterHtmlFullscreen(
        view: View,
        callback: WebChromeClient.CustomViewCallback,
    ) {
        exitHtmlFullscreen()
        view.setBackgroundColor(Color.BLACK)
        customFullscreenView = view
        customFullscreenCallback = callback
        rootLayout.addView(
            view,
            FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        WindowCompat.getInsetsController(window, rootLayout).apply {
            systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            hide(WindowInsetsCompat.Type.systemBars())
        }
        updateFloatingNavVisibility()
    }

    internal fun exitHtmlFullscreen(): Boolean {
        val view = customFullscreenView ?: return false
        customFullscreenView = null
        val cb = customFullscreenCallback
        customFullscreenCallback = null
        (view.parent as? ViewGroup)?.removeView(view)
        runCatching { cb?.onCustomViewHidden() }
        WindowCompat.getInsetsController(window, rootLayout)
            .show(WindowInsetsCompat.Type.systemBars())
        updateFloatingNavVisibility()
        return true
    }

    internal fun launchFileChooser(
        callback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams?,
    ): Boolean {
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = callback
        return runCatching {
            val baseIntent = params?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = "*/*"
            }
            if (params?.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE) {
                baseIntent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            }
            fileChooserLauncher.launch(Intent.createChooser(baseIntent, null))
            true
        }.getOrElse {
            pendingFileCallback = null
            false
        }
    }

    internal fun ensureAndroidPermissions(
        permissions: Array<String>,
        onResult: (Boolean) -> Unit,
    ) {
        val missing = permissions.filter {
            ContextCompat.checkSelfPermission(this, it) != PackageManager.PERMISSION_GRANTED
        }
        if (missing.isEmpty()) {
            onResult(true)
            return
        }
        pendingPermissionCallback?.invoke(false)
        pendingPermissionCallback = onResult
        runtimePermissionLauncher.launch(missing.toTypedArray())
    }

    internal fun allowInsecureHost(host: String) {
        val clean = host.trim().lowercase()
        if (clean.isNotBlank()) {
            allowedInsecureHosts.add(clean)
        }
    }

    private fun sitePermsPrefs() =
        getSharedPreferences("dorabora_site_permissions", Context.MODE_PRIVATE)

    internal fun effectiveSitePermission(origin: String, permission: String): String {
        val prefs = sitePermsPrefs()
        val over = prefs.getString("ovr:$origin|$permission", null)
        if (over == "allow" || over == "block") return over
        val def = prefs.getString("def:$permission", null)
        if (def == "ask" || def == "allow" || def == "block") return def
        return if (permission == "popups" || permission == "automatic-downloads") "allow" else "ask"
    }

    internal fun getSitePermissionsJson(): String {
        val prefs = sitePermsPrefs()
        val defaults = JSONObject()
        val overrides = JSONObject()
        for ((k, v) in prefs.all) {
            val s = v as? String ?: continue
            if (k.startsWith("def:")) {
                defaults.put(k.removePrefix("def:"), s)
            } else if (k.startsWith("ovr:")) {
                overrides.put(k.removePrefix("ovr:"), s)
            }
        }
        return JSONObject()
            .put("defaults", defaults)
            .put("overrides", overrides)
            .toString()
    }

    internal fun setSitePermission(origin: String, permission: String, setting: String): String {
        val cleanOrigin = origin.trim()
        val editor = sitePermsPrefs().edit()
        val key = "ovr:$cleanOrigin|${permission.trim()}"
        if (setting == "allow" || setting == "block") {
            editor.putString(key, setting)
        } else {
            editor.remove(key)
        }
        editor.apply()
        if (setting != "allow" && cleanOrigin.isNotEmpty()) {
            grantedOriginPermissions.removeAll { it.startsWith("$cleanOrigin|") }
        }
        return getSitePermissionsJson()
    }

    internal fun setDefaultPermission(permission: String, setting: String): String {
        if (setting == "ask" || setting == "allow" || setting == "block") {
            sitePermsPrefs().edit().putString("def:${permission.trim()}", setting).apply()
            if (setting != "allow") {
                grantedOriginPermissions.clear()
            }
        }
        return getSitePermissionsJson()
    }

    internal fun resetSitePermissions(origin: String): String {
        val prefs = sitePermsPrefs()
        val editor = prefs.edit()
        val trimmed = origin.trim()
        if (trimmed.isNotEmpty()) {
            for (k in prefs.all.keys) {
                if (k.startsWith("ovr:$trimmed|")) {
                    editor.remove(k)
                }
            }
            grantedOriginPermissions.removeAll { it.startsWith("$trimmed|") }
        } else {
            editor.clear()
            grantedOriginPermissions.clear()
        }
        editor.apply()
        return getSitePermissionsJson()
    }

    internal fun clearSiteData(rawUrl: String) {
        runCatching {
            val clean = if (rawUrl.startsWith("view-source:", ignoreCase = true)) {
                rawUrl.substring(12)
            } else {
                rawUrl
            }
            val uri = Uri.parse(clean)
            val scheme = uri.scheme ?: return
            val authority = uri.authority ?: return
            val host = uri.host ?: return
            val origin = "$scheme://$authority"
            WebStorage.getInstance().deleteOrigin(origin)
            val cm = CookieManager.getInstance()
            val rawCookies = cm.getCookie(origin).orEmpty()
            for (pair in rawCookies.split(";")) {
                val name = pair.substringBefore("=").trim()
                if (name.isNotEmpty()) {
                    cm.setCookie(origin, "$name=; Max-Age=0; Path=/")
                    cm.setCookie("https://$host", "$name=; Max-Age=0; Domain=.$host; Path=/")
                }
            }
            cm.flush()
        }
    }

    internal fun clearIncognitoData() {
        val origins = visitedIncognitoOrigins.toList()
        visitedIncognitoOrigins.clear()
        for (origin in origins) {
            clearSiteData(origin)
        }
        runCatching {
            CookieManager.getInstance().removeSessionCookies(null)
            CookieManager.getInstance().flush()
        }
    }

    internal fun printNativeTab(tabId: String) {
        tabs[tabId]?.printPage()
    }

    internal fun saveNativeTabArchive(tabId: String) {
        tabs[tabId]?.saveOfflineArchive()
    }

    internal fun readClipboardTextSync(): String = runCatching {
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.primaryClip?.takeIf { it.itemCount > 0 }
            ?.getItemAt(0)
            ?.coerceToText(this)
            ?.toString()
            .orEmpty()
    }.getOrDefault("")

    internal fun selectNativeTab(tabId: String) {
        if (activeNativeTabId != tabId) {
            exitHtmlFullscreen()
        }
        activeNativeTabId = tabId
        val tab = tabs[tabId]
        if (tab != null) {
            attachActiveTabView(tab)
            contentContainer.visibility = View.VISIBLE
            tab.sampleBottomBarColor()
        } else {
            contentContainer.removeAllViews()
            contentContainer.visibility = View.INVISIBLE
        }
        syncSystemBarsBackdrop()
    }

    internal fun hideAllNativeTabs() {
        exitHtmlFullscreen()
        activeNativeTabId = null
        contentContainer.removeAllViews()
        contentContainer.visibility = View.INVISIBLE
        syncSystemBarsBackdrop()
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
        if (activeNativeTabId == tabId) {
            exitHtmlFullscreen()
        }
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
