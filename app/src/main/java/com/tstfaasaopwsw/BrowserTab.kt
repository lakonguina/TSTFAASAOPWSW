package com.tstfaasaopwsw

import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Environment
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
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import androidx.webkit.ScriptHandler
import org.json.JSONObject

/**
 * One native Chromium [WebView] tab wrapped in a Chrome-style [SwipeRefreshLayout]
 * pull-to-refresh container, reporting state deltas to the shared `@tst/ui` WebUI.
 */
@SuppressLint("SetJavaScriptEnabled")
internal class BrowserTab(
    private val context: Context,
    val tabId: String,
    private val store: Store,
    private val onTabEvent: (JSONObject) -> Unit,
    private val onNewTabRequested: (String) -> Unit,
    private val onDownloadStarted: (String, String) -> Unit,
) {
    val swipeContainer: SwipeRefreshLayout = SwipeRefreshLayout(context)
    val webView: WebView = WebView(context)

    private val defaultUserAgent: String
    private var currentScript: String = ""
    private var scriptHandler: ScriptHandler? = null
    private var lastFindQuery: String = ""

    init {
        swipeContainer.addView(
            webView,
            ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        swipeContainer.setOnChildScrollUpCallback { _, _ ->
            webView.scrollY > 0 || webView.canScrollVertically(-1)
        }
        swipeContainer.setOnRefreshListener {
            webView.reload()
        }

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
            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                if (!request.isForMainFrame) return false
                val uri = request.url?.toString() ?: return false
                if (!isHttpUrl(uri)) return true
                if (isBlocked(uri)) {
                    emitBlocked(uri)
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView, pageUrl: String?, favicon: Bitmap?) {
                if (pageUrl != null && isHttpUrl(pageUrl)) {
                    if (isBlocked(pageUrl)) {
                        view.stopLoading()
                        swipeContainer.isRefreshing = false
                        emitBlocked(pageUrl)
                        return
                    }
                    if (scriptHandler == null && currentScript.isNotEmpty()) {
                        view.evaluateJavascript(currentScript, null)
                    }
                    emitEvent(
                        JSONObject()
                            .put("tabId", tabId)
                            .put("url", pageUrl)
                            .put("loading", true)
                            .put("progress", 20)
                            .put("blockedUrl", JSONObject.NULL)
                            .put("canGoBack", view.canGoBack())
                            .put("canGoForward", view.canGoForward()),
                    )
                }
            }

            override fun doUpdateVisitedHistory(
                view: WebView,
                visitedUrl: String?,
                isReload: Boolean,
            ) {
                if (visitedUrl == null || !isHttpUrl(visitedUrl)) return
                if (isBlocked(visitedUrl)) {
                    view.stopLoading()
                    swipeContainer.isRefreshing = false
                    emitBlocked(visitedUrl)
                    return
                }
                if (!isReload) {
                    store.addHistory(visitedUrl)
                }
                emitEvent(
                    JSONObject()
                        .put("tabId", tabId)
                        .put("url", visitedUrl)
                        .put("blockedUrl", JSONObject.NULL)
                        .put("canGoBack", view.canGoBack())
                        .put("canGoForward", view.canGoForward()),
                )
            }

            override fun onPageFinished(view: WebView, pageUrl: String?) {
                swipeContainer.isRefreshing = false
                emitEvent(
                    JSONObject()
                        .put("tabId", tabId)
                        .put("loading", false)
                        .put("progress", 100)
                        .put("canGoBack", view.canGoBack())
                        .put("canGoForward", view.canGoForward()),
                )
            }
        }

        webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView, newProgress: Int) {
                emitEvent(
                    JSONObject()
                        .put("tabId", tabId)
                        .put("progress", newProgress)
                        .put("loading", newProgress < 100),
                )
            }

            override fun onReceivedTitle(view: WebView, pageTitle: String?) {
                val clean = pageTitle?.trim().orEmpty()
                if (clean.isNotEmpty() && clean != "about:blank") {
                    emitEvent(
                        JSONObject()
                            .put("tabId", tabId)
                            .put("title", clean),
                    )
                }
            }

            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?,
            ): Boolean {
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val tempWebView = WebView(context)
                tempWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        tempView: WebView,
                        request: WebResourceRequest,
                    ): Boolean {
                        val target = request.url?.toString().orEmpty()
                        if (isHttpUrl(target)) {
                            onNewTabRequested(target)
                        }
                        tempView.destroy()
                        return true
                    }
                }
                transport.webView = tempWebView
                resultMsg.sendToTarget()
                return true
            }
        }

        webView.setFindListener { activeMatchOrdinal, numberOfMatches, _ ->
            val active = if (numberOfMatches > 0) activeMatchOrdinal + 1 else 0
            emitEvent(
                JSONObject()
                    .put("tabId", tabId)
                    .put("findActiveMatch", active)
                    .put("findTotalMatches", numberOfMatches),
            )
        }

        webView.setOnLongClickListener {
            handleLongPress()
        }

        webView.setDownloadListener { dlUrl, _, contentDisposition, mimeType, _ ->
            val name = URLUtil.guessFileName(dlUrl, contentDisposition, mimeType)
            enqueueSystemDownload(dlUrl, name)
        }
    }

    private fun isHttpUrl(uri: String): Boolean =
        uri.startsWith("http://") || uri.startsWith("https://")

    private fun isBlocked(uri: String): Boolean =
        runCatching { store.core.isUrlBlocked(uri) }.getOrDefault(false)

    private fun emitEvent(payload: JSONObject) {
        onTabEvent(payload)
    }

    private fun emitBlocked(uri: String) {
        emitEvent(
            JSONObject()
                .put("tabId", tabId)
                .put("url", uri)
                .put("blockedUrl", uri)
                .put("loading", false)
                .put("progress", 100),
        )
    }

    private fun enqueueSystemDownload(url: String, name: String) {
        runCatching {
            val dm = context.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            dm.enqueue(
                DownloadManager.Request(Uri.parse(url))
                    .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name)
                    .setNotificationVisibility(
                        DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED,
                    ),
            )
        }
        store.addDownload(url, name)
        onDownloadStarted(url, name)
    }

    private fun handleLongPress(): Boolean {
        val hit = webView.hitTestResult
        return when (hit.type) {
            WebView.HitTestResult.SRC_ANCHOR_TYPE -> {
                val link = hit.extra
                if (!link.isNullOrEmpty()) {
                    showContextDialog(link = link, image = null)
                    true
                } else {
                    false
                }
            }
            WebView.HitTestResult.IMAGE_TYPE -> {
                val img = hit.extra
                if (!img.isNullOrEmpty()) {
                    showContextDialog(link = null, image = img)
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
                    if (!link.isNullOrEmpty() || !img.isNullOrEmpty()) {
                        showContextDialog(link = link, image = img)
                    }
                    true
                }
                webView.requestFocusNodeHref(handler.obtainMessage())
                true
            }
            else -> false
        }
    }

    private fun showContextDialog(link: String?, image: String?) {
        val labels = mutableListOf<String>()
        val actions = mutableListOf<() -> Unit>()

        if (!link.isNullOrEmpty()) {
            labels += "Open link in new tab"
            actions += { onNewTabRequested(link) }

            labels += "Copy link address"
            actions += {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("url", link))
            }

            labels += "Share link"
            actions += {
                runCatching {
                    val send = Intent(Intent.ACTION_SEND)
                        .setType("text/plain")
                        .putExtra(Intent.EXTRA_TEXT, link)
                    context.startActivity(
                        Intent.createChooser(send, null)
                            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
                    )
                }
            }
        }

        if (!image.isNullOrEmpty()) {
            labels += "Open image in new tab"
            actions += { onNewTabRequested(image) }

            labels += "Download image"
            actions += {
                val fileName = Uri.parse(image).lastPathSegment ?: "image.jpg"
                enqueueSystemDownload(image, fileName)
            }
        }

        if (labels.isEmpty()) return

        AlertDialog.Builder(context)
            .setTitle(link ?: image)
            .setItems(labels.toTypedArray()) { _, which ->
                actions.getOrNull(which)?.invoke()
            }
            .show()
    }

    fun syncCosmetics(script: String) {
        if (script == currentScript && (script.isEmpty() || scriptHandler != null)) return
        currentScript = script
        scriptHandler = ElementHider.attachDocumentStart(webView, script, scriptHandler)
    }

    fun load(targetUrl: String) {
        if (isHttpUrl(targetUrl) && isBlocked(targetUrl)) {
            emitBlocked(targetUrl)
            return
        }
        webView.loadUrl(targetUrl)
    }

    fun navAction(action: String) {
        when (action) {
            "back" -> if (webView.canGoBack()) webView.goBack()
            "forward" -> if (webView.canGoForward()) webView.goForward()
            "reload" -> webView.reload()
            "stop" -> {
                webView.stopLoading()
                swipeContainer.isRefreshing = false
            }
        }
    }

    fun setDesktopMode(enabled: Boolean) {
        webView.settings.userAgentString = if (enabled) DESKTOP_UA else defaultUserAgent
        webView.settings.useWideViewPort = true
        webView.settings.loadWithOverviewMode = true
        webView.reload()
    }

    fun find(query: String, forward: Boolean) {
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

    fun close() {
        runCatching { scriptHandler?.remove() }
        scriptHandler = null
        (swipeContainer.parent as? ViewGroup)?.removeView(swipeContainer)
        webView.stopLoading()
        webView.destroy()
    }

    private companion object {
        const val DESKTOP_UA =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    }
}
