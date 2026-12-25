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
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentActivity
import androidx.activity.OnBackPressedCallback
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.graphics.PathParser
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import com.dorabora.engine.BrowserEngine
import com.dorabora.engine.BrowserHostAccess
import com.dorabora.engine.EngineTabSession
import com.dorabora.engine.GeckoBrowserEngine
import com.dorabora.engine.TabSessionCallbacks
import com.dorabora.engine.TabSessionConfig
import com.dorabora.engine.TabStatePatch
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToInt
import org.json.JSONObject

/**
 * Android browser & commitment-blocking host:
 * - Layer 0: [contentContainer] hosting the active [EngineTabSession] (`GeckoView` 120Hz engine
 *   with shared PC/Android WebExtension cosmetics and full Google OAuth compatibility).
 * - Layer 1: [uiWebView] serving the shared `@dorabora/ui` Chrome Material 3 UI strictly from
 *   local bundled assets (`https://appassets.androidplatform.net/assets/ui/index.html`).
 * - Layer 2: [floatingNavPill] native 120Hz Material 3 Expressive bottom pill (`Browser | Blocking`).
 */
class BrowserActivity : ComponentActivity() {

    private lateinit var store: Store
    private lateinit var browserEngine: BrowserEngine
    private lateinit var rootLayout: FrameLayout
    private lateinit var contentContainer: FrameLayout
    private lateinit var uiWebView: WebView
    private lateinit var floatingNavPill: LinearLayout
    private val floatingNavItems = LinkedHashMap<String, Triple<LinearLayout, ImageView, TextView>>()
    private var floatingNavActiveSpace: String = "browser"
    private var floatingNavAllowedByUi: Boolean = true
    private var floatingNavHiddenByScroll: Boolean = false

    private val tabs = LinkedHashMap<String, EngineTabSession>()
    internal val allowedInsecureHosts: MutableSet<String> = ConcurrentHashMap.newKeySet()
    internal val grantedOriginPermissions: MutableSet<String> = ConcurrentHashMap.newKeySet()
    internal val visitedIncognitoOrigins: MutableSet<String> = ConcurrentHashMap.newKeySet()
    @Volatile private var isActivityForeground: Boolean = false
    private var activeNativeTabId: String? = null
    private var overlayExpanded: Boolean = true
    private var isHtmlFullscreen: Boolean = false
    private var themeSurfaceColor: Int = Color.parseColor("#FAF5F2")
    private var themeIsDark: Boolean = false
    private var statusBarInsetPx: Int = 0
    private var gestureBottomInsetPx: Int = 0
    private var imeBottomInsetPx: Int = 0
    private var uiPageLoaded: Boolean = false
    private var pendingLaunchUrl: String? = null

    private var pendingFileCallback: ((Array<Uri>?) -> Unit)? = null
    private var pendingPermissionCallback: ((Boolean) -> Unit)? = null

    private lateinit var fileChooserLauncher: ActivityResultLauncher<Intent>
    private lateinit var runtimePermissionLauncher: ActivityResultLauncher<Array<String>>

    private val cosmeticListener: (List<String>, Boolean) -> Unit = { enabled, remote ->
        if (::browserEngine.isInitialized) {
            browserEngine.syncCosmetics(enabled, remote)
        }
    }

    private val hostAccess = object : BrowserHostAccess, GeckoBrowserEngine.ActivityContextProvider {
        override val activityContext: Context get() = this@BrowserActivity
        override val isActivityAlive: Boolean get() = !isFinishing && !isDestroyed

        override fun isUrlBlocked(url: String): Boolean =
            runCatching { store.core.isUrlBlocked(url) }.getOrDefault(false)

        override fun recordBlockHit(url: String) {
            FirebaseCloud.recordBlockHit(applicationContext, url, "android_gecko")
        }

        override fun recordHistory(url: String, title: String) {
            runCatching {
                val req = JSONObject()
                    .put("op", "add_history")
                    .put("url", url)
                    .put("title", title)
                    .toString()
                store.core.dispatchRpc(req)
            }
        }

        override fun recordDownload(url: String, fileName: String) {
            runCatching { store.addDownload(url, fileName) }
        }

        override fun recordIncognitoOrigin(origin: String) {
            visitedIncognitoOrigins.add(origin)
        }

        override fun isInsecureHostAllowed(host: String): Boolean =
            host.lowercase() in allowedInsecureHosts

        override fun effectiveSitePermission(origin: String, permission: String): String =
            this@BrowserActivity.effectiveSitePermission(origin, permission)

        override fun rememberSitePermission(origin: String, permission: String, decision: String) {
            this@BrowserActivity.setSitePermission(origin, permission, decision)
        }

        override fun ensureAndroidPermissions(
            permissions: Array<String>,
            onResult: (Boolean) -> Unit,
        ) {
            this@BrowserActivity.ensureAndroidPermissions(permissions, onResult)
        }

        override fun launchFilePicker(intent: Intent, onResult: (Array<Uri>?) -> Unit): Boolean =
            this@BrowserActivity.launchFileChooser(intent, onResult)

        override fun launchExternalIntent(intent: Intent): Boolean = runCatching {
            startActivity(intent)
            true
        }.getOrDefault(false)
    }

    private val sessionCallbacks = object : TabSessionCallbacks {
        override fun onTabStatePatch(patch: TabStatePatch) {
            emitHostEvent("tab-event", patch.toJson())
        }

        override fun onNewTabRequested(url: String, incognito: Boolean) {
            emitHostEvent(
                "new-tab",
                JSONObject().put("url", url).put("incognito", incognito),
            )
        }

        override fun onDownloadStarted(url: String, fileName: String) {
            emitHostEvent(
                "download",
                JSONObject().put("url", url).put("name", fileName),
            )
        }

        override fun onFullscreenChanged(fullscreen: Boolean) {
            runOnUiThread {
                setHtmlFullscreenState(fullscreen)
            }
        }

        override fun onBottomColorChanged(tabId: String, color: Int) {
            if (tabId == activeNativeTabId) {
                syncSystemBarsBackdrop()
            }
        }

        override fun onScrollPillHiddenChanged(tabId: String, hidden: Boolean) {
            if (tabId == activeNativeTabId && floatingNavActiveSpace == "browser") {
                runOnUiThread {
                    setFloatingNavScrollHidden(hidden)
                }
            }
        }

        override fun onCloseTabRequested(tabId: String) {
            emitHostEvent("close-tab", JSONObject().put("tabId", tabId))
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

        fileChooserLauncher = registerForActivityResult(
            ActivityResultContracts.StartActivityForResult(),
        ) { res ->
            val cb = pendingFileCallback
            pendingFileCallback = null
            if (cb != null) {
                val clip = res.data?.clipData
                val uris: Array<Uri>? =
                    if (res.resultCode == RESULT_OK && clip != null && clip.itemCount > 0) {
                        (0 until clip.itemCount)
                            .mapNotNull { idx -> clip.getItemAt(idx)?.uri }
                            .toTypedArray()
                            .takeIf { it.isNotEmpty() }
                    } else {
                        WebChromeClient.FileChooserParams.parseResult(res.resultCode, res.data)
                    }
                cb(uris)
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
        browserEngine = GeckoBrowserEngine.get(this).apply {
            warmUp()
            val (enabled, remote) = ElementHider.currentState(store)
            syncCosmetics(enabled, remote)
        }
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
                    // Never allow the privileged UI shell (holding `doraboraAndroid`) to navigate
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
        activeNativeTabId?.let { tabs[it]?.setActive(true) }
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
        activeNativeTabId?.let { tabs[it]?.setActive(false) }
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
        pendingFileCallback?.invoke(null)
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
        val topOffset = if (isHtmlFullscreen) 0 else statusBarInsetPx + toolbarHeightPx()
        val contentBottomOffset = if (isHtmlFullscreen) 0 else maxOf(gestureBottomInsetPx, imeBottomInsetPx)

        val contentLp = contentContainer.layoutParams as FrameLayout.LayoutParams
        if (contentLp.topMargin != topOffset || contentLp.bottomMargin != contentBottomOffset) {
            contentLp.topMargin = topOffset
            contentLp.bottomMargin = contentBottomOffset
            contentContainer.layoutParams = contentLp
        }

        val desiredUiHeight = when {
            isHtmlFullscreen -> 0
            overlayExpanded -> ViewGroup.LayoutParams.MATCH_PARENT
            else -> topOffset
        }
        val uiLp = uiWebView.layoutParams as FrameLayout.LayoutParams
        val desiredUiBottomMargin = if (overlayExpanded && !isHtmlFullscreen) imeBottomInsetPx else 0
        if (uiLp.height != desiredUiHeight || uiLp.bottomMargin != desiredUiBottomMargin) {
            uiLp.height = desiredUiHeight
            uiLp.bottomMargin = desiredUiBottomMargin
            uiWebView.layoutParams = uiLp
        }
        uiWebView.visibility = if (isHtmlFullscreen) View.GONE else View.VISIBLE

        if (::floatingNavPill.isInitialized) {
            val navBottomMargin = dp(10) + gestureBottomInsetPx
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
        val sizePx = dp(16).coerceAtLeast(16)
        val bmp = Bitmap.createBitmap(sizePx, sizePx, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        val scale = sizePx / 24f
        canvas.scale(scale, scale)
        val path = PathParser.createPathFromPathData(svgPathData)
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = tintColor
        }
        canvas.drawPath(path, paint)
        return android.graphics.drawable.BitmapDrawable(resources, bmp)
    }

    private fun buildMaterial3FloatingNav(): LinearLayout {
        val pill = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(4), dp(4), dp(4), dp(4))
            elevation = dp(6).toFloat()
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
                textSize = 12.5f
                includeFontPadding = false
                setPadding(dp(6), 0, 0, 0)
            }
            val itemLayout = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER
                minimumHeight = dp(38)
                minimumWidth = dp(38)
                setPadding(dp(13), 0, dp(13), 0)
                isClickable = true
                isFocusable = true
                contentDescription = label
                addView(iconView, LinearLayout.LayoutParams(dp(16), dp(16)))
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
                dp(38),
            ).apply {
                if (idx > 0) marginStart = dp(3)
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
            labelView.typeface =
                Typeface.create("sans-serif-medium", if (active) Typeface.BOLD else Typeface.NORMAL)
            val pathData = iconView.tag as? String ?: continue
            iconView.setImageDrawable(createVectorPathDrawable(pathData, fg))
        }
    }

    private fun updateFloatingNavVisibility() {
        if (!::floatingNavPill.isInitialized) return
        val shouldShow =
            uiPageLoaded &&
                !isHtmlFullscreen &&
                imeBottomInsetPx == 0 &&
                floatingNavAllowedByUi
        val wasVisible = floatingNavPill.visibility == View.VISIBLE
        floatingNavPill.visibility = if (shouldShow) View.VISIBLE else View.GONE
        if (shouldShow && !wasVisible) {
            applyFloatingNavScrollTransform(animate = false)
        }
    }

    internal fun setFloatingNavScrollHidden(hidden: Boolean) {
        if (floatingNavHiddenByScroll == hidden) return
        floatingNavHiddenByScroll = hidden
        applyFloatingNavScrollTransform(animate = true)
    }

    private fun applyFloatingNavScrollTransform(animate: Boolean) {
        if (!::floatingNavPill.isInitialized) return
        val targetTranslationY = if (floatingNavHiddenByScroll) {
            val h = floatingNavPill.height.takeIf { it > 0 } ?: dp(48)
            (h + dp(24) + gestureBottomInsetPx).toFloat()
        } else {
            0f
        }
        val targetAlpha = if (floatingNavHiddenByScroll) 0f else 1f
        for ((_, views) in floatingNavItems) {
            views.first.isClickable = !floatingNavHiddenByScroll
        }
        floatingNavPill.animate().cancel()
        if (animate && floatingNavPill.visibility == View.VISIBLE) {
            floatingNavPill.animate()
                .translationY(targetTranslationY)
                .alpha(targetAlpha)
                .setDuration(200L)
                .setInterpolator(DecelerateInterpolator(1.6f))
                .start()
        } else {
            floatingNavPill.translationY = targetTranslationY
            floatingNavPill.alpha = targetAlpha
        }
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
            setFloatingNavScrollHidden(false)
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
        if (::browserEngine.isInitialized) {
            browserEngine.setPreferredColorScheme(isDark)
        }
        for (tab in tabs.values) {
            tab.updateSurfaceBackdrop(themeSurfaceColor)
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
        val bottomBackdrop = if (isHtmlFullscreen) {
            Color.BLACK
        } else if (activeTab != null) {
            activeTab.bottomBarColor ?: themeSurfaceColor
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
            browserEngine.createTabSession(
                config = TabSessionConfig(
                    tabId = tabId,
                    incognito = incognito,
                    initialBackdropColor = themeSurfaceColor,
                ),
                hostAccess = hostAccess,
                callbacks = sessionCallbacks,
            )
        }
        tab.loadUrl(url)
        if (activeNativeTabId == tabId) {
            setFloatingNavScrollHidden(false)
            attachActiveTabView(tab)
            tab.setActive(true)
        }
    }

    private fun setHtmlFullscreenState(fullscreen: Boolean) {
        if (isHtmlFullscreen == fullscreen) return
        isHtmlFullscreen = fullscreen
        val controller = WindowCompat.getInsetsController(window, rootLayout)
        if (fullscreen) {
            controller.systemBarsBehavior =
                WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
        emitHostEvent("fullscreen", JSONObject().put("fullscreen", fullscreen))
        applyLayerGeometry()
        syncSystemBarsBackdrop()
    }

    internal fun exitHtmlFullscreen(): Boolean {
        if (!isHtmlFullscreen) return false
        activeNativeTabId?.let { tabs[it]?.exitFullScreen() }
        setHtmlFullscreenState(false)
        return true
    }

    internal fun launchFileChooser(
        intent: Intent,
        onResult: (Array<Uri>?) -> Unit,
    ): Boolean {
        pendingFileCallback?.invoke(null)
        pendingFileCallback = onResult
        return runCatching {
            fileChooserLauncher.launch(Intent.createChooser(intent, null))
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
        if (::browserEngine.isInitialized) {
            browserEngine.clearSiteData(rawUrl)
        }
    }

    internal fun clearIncognitoData() {
        val origins = visitedIncognitoOrigins.toList()
        visitedIncognitoOrigins.clear()
        if (::browserEngine.isInitialized) {
            for (origin in origins) {
                browserEngine.clearSiteData(origin)
            }
            browserEngine.clearPrivateBrowsingData()
        }
    }

    internal fun printNativeTab(tabId: String) {
        tabs[tabId]?.printPage()
    }

    internal fun saveNativeTabArchive(tabId: String) {
        tabs[tabId]?.savePageAsPdf()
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
            activeNativeTabId?.let { prev -> tabs[prev]?.setActive(false) }
        }
        activeNativeTabId = tabId
        setFloatingNavScrollHidden(false)
        val tab = tabs[tabId]
        if (tab != null) {
            attachActiveTabView(tab)
            tab.setActive(true)
            contentContainer.visibility = View.VISIBLE
        } else {
            contentContainer.removeAllViews()
            contentContainer.visibility = View.INVISIBLE
        }
        syncSystemBarsBackdrop()
    }

    internal fun hideAllNativeTabs() {
        exitHtmlFullscreen()
        activeNativeTabId?.let { prev -> tabs[prev]?.setActive(false) }
        activeNativeTabId = null
        setFloatingNavScrollHidden(false)
        contentContainer.removeAllViews()
        contentContainer.visibility = View.INVISIBLE
        syncSystemBarsBackdrop()
    }

    private fun attachActiveTabView(tab: EngineTabSession) {
        if (contentContainer.childCount == 1 && contentContainer.getChildAt(0) === tab.containerView) {
            contentContainer.visibility = View.VISIBLE
            return
        }
        (tab.containerView.parent as? ViewGroup)?.removeView(tab.containerView)
        contentContainer.removeAllViews()
        contentContainer.addView(
            tab.containerView,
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

    private fun TabStatePatch.toJson(): JSONObject = JSONObject().apply {
        put("tabId", tabId)
        url?.let { put("url", it) }
        title?.let { put("title", it) }
        loading?.let { put("loading", it) }
        progress?.let { put("progress", it) }
        canGoBack?.let { put("canGoBack", it) }
        canGoForward?.let { put("canGoForward", it) }
        if (blockedUrl != null) {
            put("blockedUrl", blockedUrl)
        } else if (clearBlockedUrl) {
            put("blockedUrl", JSONObject.NULL)
        }
        if (networkError != null) {
            put("networkError", networkError)
        } else if (clearNetworkError) {
            put("networkError", JSONObject.NULL)
        }
        if (sslErrorHost != null) {
            put("sslErrorHost", sslErrorHost)
        } else if (clearSslErrorHost) {
            put("sslErrorHost", JSONObject.NULL)
        }
        audible?.let { put("audible", it) }
        findActiveMatch?.let { put("findActiveMatch", it) }
        findTotalMatches?.let { put("findTotalMatches", it) }
    }

    private companion object {
        const val TOOLBAR_HEIGHT_DP = 56f
        const val UI_ENTRY_URL = "https://appassets.androidplatform.net/assets/ui/index.html"
    }
}
