package com.tstfaasaopwsw

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.URLUtil
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.webkit.ScriptHandler

/** What a long-press landed on: a link and/or an image. Null fields when absent. */
internal data class ContextTarget(val link: String?, val image: String?, val title: String?)

/**
 * A browser tab backed by Android's built-in Chromium [WebView], its UI-observable state,
 * `document_start` cosmetic script injection, and top-level + SPA URL filtering.
 */
@SuppressLint("SetJavaScriptEnabled")
internal class Tab(
    context: Context,
    private val store: Store,
    private val onNewTab: (() -> Tab)? = null,
    private val onDownload: ((String, String) -> Unit)? = null,
) {
    val webView: WebView = WebView(context)
    var url by mutableStateOf(BrowserActivity.HOME)
    var title by mutableStateOf("")
    var progress by mutableIntStateOf(0)
    var canGoBack by mutableStateOf(false)
    var canGoForward by mutableStateOf(false)
    var blocked by mutableStateOf<String?>(null) // refused URL to show, otherwise null
    var scrollY by mutableIntStateOf(0) // vertical scroll; drives the Safari-style bar auto-hide
    var contextTarget by mutableStateOf<ContextTarget?>(null) // long-press menu target, else null
    var desktop by mutableStateOf(false) // desktop-site mode for this tab
    var thumbnail by mutableStateOf<Bitmap?>(null) // last snapshot, for the Tabs grid

    private val defaultUserAgent: String
    private var currentScript: String = ""
    private var scriptHandler: ScriptHandler? = null
    private var lastFindQuery: String = ""

    init {
        val settings = webView.settings
        defaultUserAgent = settings.userAgentString ?: ""
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.javaScriptCanOpenWindowsAutomatically = true
        settings.setSupportMultipleWindows(true)
        settings.mediaPlaybackRequiresUserGesture = false
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE

        runCatching {
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(webView, true)
        }

        syncCosmetics(ElementHider.scriptFor(store))

        webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                if (!request.isForMainFrame) return false
                val uri = request.url?.toString() ?: return false
                if (!isHttpUrl(uri)) return true
                if (isBlocked(uri)) {
                    blocked = uri
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView, pageUrl: String?, favicon: Bitmap?) {
                syncHistoryFlags(view)
                if (pageUrl != null && isHttpUrl(pageUrl)) {
                    if (isBlocked(pageUrl)) {
                        blocked = pageUrl
                        view.stopLoading()
                        return
                    }
                    url = pageUrl
                    blocked = null
                    // Fallback injection only on legacy WebView builds without DOCUMENT_START_SCRIPT.
                    if (scriptHandler == null && currentScript.isNotEmpty()) {
                        view.evaluateJavascript(currentScript, null)
                    }
                }
            }

            override fun doUpdateVisitedHistory(view: WebView, visitedUrl: String?, isReload: Boolean) {
                // Fired by Chromium on both full navigations and SPA `history.pushState` / `replaceState`.
                syncHistoryFlags(view)
                if (visitedUrl == null || !isHttpUrl(visitedUrl)) return
                url = visitedUrl
                val hit = isBlocked(visitedUrl)
                blocked = if (hit) visitedUrl else null
                if (hit) {
                    view.stopLoading()
                } else if (!isReload) {
                    store.addHistory(visitedUrl)
                }
            }

            override fun onPageFinished(view: WebView, pageUrl: String?) {
                syncHistoryFlags(view)
                progress = 100
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                progress = newProgress
            }

            override fun onReceivedTitle(view: WebView, pageTitle: String?) {
                title = pageTitle ?: ""
            }

            // Links that open a new tab/window (`target="_blank"`, `window.open`).
            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?,
            ): Boolean {
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val created = onNewTab?.invoke() ?: return false
                transport.webView = created.webView
                resultMsg.sendToTarget()
                return true
            }
        }

        webView.setOnScrollChangeListener { _, _, sy, _, _ ->
            scrollY = sy
        }

        // Long-press on a link or image -> show our custom context menu bottom sheet.
        webView.setOnLongClickListener {
            val hit = webView.hitTestResult
            when (hit.type) {
                WebView.HitTestResult.SRC_ANCHOR_TYPE -> {
                    val link = hit.extra
                    if (!link.isNullOrEmpty()) {
                        contextTarget = ContextTarget(link = link, image = null, title = null)
                        true
                    } else {
                        false
                    }
                }
                WebView.HitTestResult.IMAGE_TYPE -> {
                    val img = hit.extra
                    if (!img.isNullOrEmpty()) {
                        contextTarget = ContextTarget(link = null, image = img, title = null)
                        true
                    } else {
                        false
                    }
                }
                WebView.HitTestResult.SRC_IMAGE_ANCHOR_TYPE -> {
                    val fallbackImg = hit.extra
                    val handler = Handler(Looper.getMainLooper()) { msg ->
                        val link = msg.data.getString("url")
                        val img = msg.data.getString("src") ?: fallbackImg
                        val linkTitle = msg.data.getString("title")
                        if (!link.isNullOrEmpty() || !img.isNullOrEmpty()) {
                            contextTarget = ContextTarget(link = link, image = img, title = linkTitle)
                        }
                        true
                    }
                    webView.requestFocusNodeHref(handler.obtainMessage())
                    true
                }
                else -> false
            }
        }

        webView.setDownloadListener { dlUrl, _, contentDisposition, mimeType, _ ->
            val name = URLUtil.guessFileName(dlUrl, contentDisposition, mimeType)
            onDownload?.invoke(dlUrl, name)
        }
    }

    private fun isHttpUrl(uri: String): Boolean =
        uri.startsWith("http://") || uri.startsWith("https://")

    private fun isBlocked(uri: String): Boolean =
        store.effectiveBlockedWeb().any { UrlRules.matchesUrl(uri, it) } ||
            store.isUrlImportBlocked(uri)

    private fun syncHistoryFlags(view: WebView) {
        canGoBack = view.canGoBack()
        canGoForward = view.canGoForward()
    }

    fun syncCosmetics(script: String) {
        if (script == currentScript && (script.isEmpty() || scriptHandler != null)) return
        currentScript = script
        scriptHandler = ElementHider.attachDocumentStart(webView, script, scriptHandler)
    }

    fun load(input: String) {
        val target = BrowserActivity.normalize(input)
        if (isHttpUrl(target) && isBlocked(target)) {
            url = target
            blocked = target
            return
        }
        blocked = null
        webView.loadUrl(target)
    }

    fun goBack() {
        if (webView.canGoBack()) webView.goBack()
    }

    fun goForward() {
        if (webView.canGoForward()) webView.goForward()
    }

    fun reload() {
        webView.reload()
    }

    /** Captures the currently visible viewport of this tab's [WebView] into a [Bitmap]. */
    fun captureBitmap(maxDim: Int = 540): Bitmap? = runCatching {
        val w = webView.width
        val h = webView.height
        if (w <= 4 || h <= 8) return null
        val scale = (maxDim.toFloat() / maxOf(w, h)).coerceAtMost(1f)
        val outW = (w * scale).toInt().coerceAtLeast(1)
        val outH = (h * scale).toInt().coerceAtLeast(1)
        val bmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        canvas.scale(scale, scale)
        canvas.translate(-webView.scrollX.toFloat(), -webView.scrollY.toFloat())
        webView.draw(canvas)
        bmp
    }.getOrNull()

    fun close() {
        runCatching { scriptHandler?.remove() }
        scriptHandler = null
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.stopLoading()
        webView.destroy()
    }

    /** Toggles the desktop-site user agent + viewport for this tab, then reloads. */
    fun setDesktopMode(on: Boolean) {
        desktop = on
        webView.settings.userAgentString = if (on) DESKTOP_UA else defaultUserAgent
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true
        webView.reload()
    }

    /** Find-in-page: highlights and scrolls to the next (or previous) match of [query]. */
    fun find(query: String, forward: Boolean = true) {
        if (query.isEmpty()) {
            clearFind()
            return
        }
        if (query != lastFindQuery) {
            lastFindQuery = query
            webView.findAllAsync(query)
        } else {
            webView.findNext(forward)
        }
    }

    fun clearFind() {
        lastFindQuery = ""
        webView.clearMatches()
    }

    /** Leaves a blocked page: goes back, or loads home if not possible. */
    fun leaveBlocked() {
        if (webView.canGoBack()) {
            blocked = null
            webView.goBack()
        } else {
            blocked = null
            load(BrowserActivity.HOME)
        }
    }

    private companion object {
        const val DESKTOP_UA =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
}
