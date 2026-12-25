package com.dorabora

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.print.PrintAttributes
import android.print.PrintManager
import android.text.InputType
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.HttpAuthHandler
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import androidx.webkit.ScriptHandler
import java.io.ByteArrayInputStream
import java.io.File
import org.json.JSONObject

/**
 * One native Chromium [WebView] tab wrapped in a Chrome-style [SwipeRefreshLayout],
 * supporting HTML5 video fullscreen, `<input type="file">` uploads, Widevine DRM,
 * Camera/Mic/Geolocation permission prompts, `view-source:`, Print/PDF, MHTML save,
 * SSL warning interstitials, and network error reporting.
 */
@SuppressLint("SetJavaScriptEnabled")
internal class BrowserTab(
    private val activity: BrowserActivity,
    val tabId: String,
    private val store: Store,
    val incognito: Boolean = false,
    private val onTabEvent: (JSONObject) -> Unit,
    private val onNewTabRequested: (String) -> Unit,
    private val onDownloadStarted: (String, String) -> Unit,
    private val onBottomColorChanged: (String, Int) -> Unit,
) {
    val swipeContainer: SwipeRefreshLayout = SwipeRefreshLayout(activity)
    val webView: WebView = WebView(activity)
    var bottomBarColor: Int? = null
        private set

    private val mainHandler = Handler(Looper.getMainLooper())
    private val openDialogs = ArrayList<AlertDialog>()
    private val tempWebViews = ArrayList<WebView>()
    private val defaultUserAgent: String
    private var currentScript: String = ""
    private var scriptHandler: ScriptHandler? = null
    private var lastFindQuery: String = ""
    private var lastScrollSampleMs: Long = 0L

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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            webView.setOnScrollChangeListener { _, _, _, _, _ ->
                val now = android.os.SystemClock.uptimeMillis()
                if (now - lastScrollSampleMs >= 450L) {
                    lastScrollSampleMs = now
                    sampleBottomBarColor()
                }
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            webView.importantForAutofill = if (incognito) {
                View.IMPORTANT_FOR_AUTOFILL_NO
            } else {
                View.IMPORTANT_FOR_AUTOFILL_YES
            }
        }

        val settings = webView.settings
        val rawUa = settings.userAgentString ?: ""
        defaultUserAgent = cleanAndroidBrowserUserAgent(rawUa)
        if (defaultUserAgent.isNotEmpty() && defaultUserAgent != rawUa) {
            settings.userAgentString = defaultUserAgent
        }
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        settings.setGeolocationEnabled(true)
        settings.javaScriptCanOpenWindowsAutomatically = true
        settings.setSupportMultipleWindows(true)
        settings.mediaPlaybackRequiresUserGesture = false
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = true
        settings.builtInZoomControls = true
        settings.displayZoomControls = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
        if (incognito) {
            settings.cacheMode = WebSettings.LOAD_NO_CACHE
            @Suppress("DEPRECATION")
            settings.saveFormData = false
        }

        runCatching {
            val cm = CookieManager.getInstance()
            cm.setAcceptCookie(true)
            cm.setAcceptThirdPartyCookies(webView, true)
        }

        syncCosmetics(ElementHider.scriptFor(store))

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest,
            ): WebResourceResponse? {
                if (!request.isForMainFrame) {
                    val reqUrl = request.url?.toString().orEmpty()
                    if (isNavigableUrl(reqUrl) && isBlocked(reqUrl)) {
                        return WebResourceResponse(
                            "text/plain",
                            "utf-8",
                            403,
                            "Blocked",
                            emptyMap(),
                            ByteArrayInputStream(ByteArray(0)),
                        )
                    }
                }
                return super.shouldInterceptRequest(view, request)
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest,
            ): Boolean {
                if (!request.isForMainFrame) return false
                val uri = request.url?.toString() ?: return false
                if (uri.startsWith("mailto:", ignoreCase = true) || uri.startsWith("tel:", ignoreCase = true)) {
                    runCatching {
                        activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(uri)))
                    }
                    return true
                }
                if (!isNavigableUrl(uri)) return true
                if (isBlocked(uri)) {
                    emitBlocked(uri)
                    return true
                }
                return false
            }

            override fun onPageStarted(view: WebView, pageUrl: String?, favicon: Bitmap?) {
                if (pageUrl != null && isNavigableUrl(pageUrl)) {
                    if (isBlocked(pageUrl)) {
                        view.stopLoading()
                        swipeContainer.isRefreshing = false
                        emitBlocked(pageUrl)
                        return
                    }
                    if (scriptHandler == null && currentScript.isNotEmpty() && isHttpUrl(pageUrl)) {
                        view.evaluateJavascript(currentScript, null)
                    }
                    emitEvent(
                        JSONObject()
                            .put("tabId", tabId)
                            .put("url", pageUrl)
                            .put("loading", true)
                            .put("progress", 20)
                            .put("blockedUrl", JSONObject.NULL)
                            .put("networkError", JSONObject.NULL)
                            .put("sslErrorHost", JSONObject.NULL)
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
                if (visitedUrl == null || !isNavigableUrl(visitedUrl)) return
                if (isBlocked(visitedUrl)) {
                    view.stopLoading()
                    swipeContainer.isRefreshing = false
                    emitBlocked(visitedUrl)
                    return
                }
                if (incognito) {
                    recordIncognitoOrigin(visitedUrl)
                } else if (!isReload && isHttpUrl(visitedUrl)) {
                    recordHistoryWithTitle(visitedUrl, view.title.orEmpty())
                }
                mainHandler.postDelayed({ sampleBottomBarColor() }, 250L)
                val liveTitle = view.title?.trim().orEmpty()
                val ev = JSONObject()
                    .put("tabId", tabId)
                    .put("url", visitedUrl)
                    .put("blockedUrl", JSONObject.NULL)
                    .put("canGoBack", view.canGoBack())
                    .put("canGoForward", view.canGoForward())
                if (liveTitle.isNotEmpty() && liveTitle != "about:blank") {
                    ev.put("title", liveTitle)
                }
                emitEvent(ev)
            }

            override fun onPageCommitVisible(view: WebView, url: String?) {
                sampleBottomBarColor()
            }

            override fun onPageFinished(view: WebView, pageUrl: String?) {
                swipeContainer.isRefreshing = false
                sampleBottomBarColor()
                mainHandler.postDelayed({ sampleBottomBarColor() }, 350L)
                mainHandler.postDelayed({ sampleBottomBarColor() }, 1100L)
                val liveTitle = view.title?.trim().orEmpty()
                val ev = JSONObject()
                    .put("tabId", tabId)
                    .put("loading", false)
                    .put("progress", 100)
                    .put("canGoBack", view.canGoBack())
                    .put("canGoForward", view.canGoForward())
                if (liveTitle.isNotEmpty() && liveTitle != "about:blank") {
                    ev.put("title", liveTitle)
                }
                emitEvent(ev)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: WebResourceError,
            ) {
                if (!request.isForMainFrame) return
                val failedUrl = request.url?.toString().orEmpty()
                if (!isNavigableUrl(failedUrl)) return
                // Ignore harmless cancellation errors when user navigates quickly.
                if (error.errorCode == ERROR_IO && view.url != failedUrl) return
                swipeContainer.isRefreshing = false
                emitEvent(
                    JSONObject()
                        .put("tabId", tabId)
                        .put("url", failedUrl)
                        .put("loading", false)
                        .put("progress", 100)
                        .put("networkError", error.description?.toString() ?: "ERR_CONNECTION_FAILED"),
                )
            }

            override fun onReceivedSslError(
                view: WebView,
                handler: SslErrorHandler,
                error: SslError,
            ) {
                val targetUrl = error.url ?: view.url.orEmpty()
                val host = runCatching { Uri.parse(targetUrl).host?.lowercase().orEmpty() }.getOrDefault("")
                if (host.isNotEmpty() && host in activity.allowedInsecureHosts) {
                    handler.proceed()
                    return
                }
                handler.cancel()
                val mainHost = runCatching { Uri.parse(view.url.orEmpty()).host?.lowercase().orEmpty() }.getOrDefault("")
                if (mainHost.isNotEmpty() && host.isNotEmpty() && host != mainHost) {
                    // Subresource SSL error: cancel silently without replacing the active page.
                    return
                }
                swipeContainer.isRefreshing = false
                if (host.isNotEmpty()) {
                    emitEvent(
                        JSONObject()
                            .put("tabId", tabId)
                            .put("url", targetUrl)
                            .put("loading", false)
                            .put("progress", 100)
                            .put("sslErrorHost", host),
                    )
                }
            }

            override fun onReceivedHttpAuthRequest(
                view: WebView,
                handler: HttpAuthHandler,
                host: String?,
                realm: String?,
            ) {
                val pad = (16 * activity.resources.displayMetrics.density).toInt()
                val layout = LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(pad, pad / 2, pad, 0)
                }
                val userField = EditText(activity).apply { hint = "Username" }
                val passField = EditText(activity).apply {
                    hint = "Password"
                    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                }
                layout.addView(userField)
                layout.addView(passField)

                showManagedDialog(
                    AlertDialog.Builder(activity)
                        .setTitle("Sign in to ${host ?: "site"}")
                        .setView(layout)
                        .setPositiveButton("Sign in") { _, _ ->
                            handler.proceed(
                                userField.text?.toString().orEmpty(),
                                passField.text?.toString().orEmpty(),
                            )
                        }
                        .setNegativeButton("Cancel") { _, _ -> handler.cancel() }
                        .setOnCancelListener { handler.cancel() },
                    onSkipped = { handler.cancel() },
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
                    val currentUrl = view.url.orEmpty()
                    if (!incognito && isHttpUrl(currentUrl)) {
                        recordHistoryWithTitle(currentUrl, clean)
                    }
                    emitEvent(
                        JSONObject()
                            .put("tabId", tabId)
                            .put("title", clean),
                    )
                }
            }

            override fun onShowCustomView(view: View?, callback: CustomViewCallback?) {
                if (view != null && callback != null) {
                    activity.enterHtmlFullscreen(view, callback)
                }
            }

            override fun onHideCustomView() {
                activity.exitHtmlFullscreen()
            }

            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?,
            ): Boolean {
                if (filePathCallback == null) return false
                return activity.launchFileChooser(filePathCallback, fileChooserParams)
            }

            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return
                val resources = request.resources ?: run {
                    request.deny()
                    return
                }
                val grantable = mutableListOf<String>()
                val androidPerms = mutableListOf<String>()
                val labels = mutableListOf<String>()

                for (res in resources) {
                    when (res) {
                        PermissionRequest.RESOURCE_PROTECTED_MEDIA_ID -> {
                            grantable += res
                        }
                        PermissionRequest.RESOURCE_VIDEO_CAPTURE -> {
                            grantable += res
                            androidPerms += Manifest.permission.CAMERA
                            labels += "camera"
                        }
                        PermissionRequest.RESOURCE_AUDIO_CAPTURE -> {
                            grantable += res
                            androidPerms += Manifest.permission.RECORD_AUDIO
                            labels += "microphone"
                        }
                        PermissionRequest.RESOURCE_MIDI_SYSEX -> {
                            grantable += res
                            labels += "MIDI devices"
                        }
                    }
                }

                if (grantable.isEmpty()) {
                    request.deny()
                    return
                }
                // Hardware Widevine DRM alone requires no user prompt.
                if (labels.isEmpty()) {
                    request.grant(grantable.toTypedArray())
                    return
                }

                val origin = request.origin?.toString()?.trimEnd('/').orEmpty()
                val permKey = if (grantable.all { it == PermissionRequest.RESOURCE_MIDI_SYSEX }) "midi" else "media"
                val effective = activity.effectiveSitePermission(origin, permKey)
                if (effective == "block") {
                    request.deny()
                    return
                }
                val cacheKey = "$origin|${grantable.sorted().joinToString(",")}"
                val proceedWithRuntimePerms = {
                    if (androidPerms.isEmpty()) {
                        if (!incognito) {
                            activity.grantedOriginPermissions.add(cacheKey)
                            if (origin.isNotEmpty()) {
                                activity.setSitePermission(origin, permKey, "allow")
                            }
                        }
                        request.grant(grantable.toTypedArray())
                    } else {
                        activity.ensureAndroidPermissions(androidPerms.distinct().toTypedArray()) { ok ->
                            if (ok) {
                                if (!incognito) {
                                    activity.grantedOriginPermissions.add(cacheKey)
                                    if (origin.isNotEmpty()) {
                                        activity.setSitePermission(origin, permKey, "allow")
                                    }
                                }
                                request.grant(grantable.toTypedArray())
                            } else {
                                request.deny()
                            }
                        }
                    }
                }

                if (effective == "allow" || (!incognito && cacheKey in activity.grantedOriginPermissions)) {
                    proceedWithRuntimePerms()
                    return
                }

                showManagedDialog(
                    AlertDialog.Builder(activity)
                        .setTitle("Site permission")
                        .setMessage("$origin wants to use your ${labels.joinToString(" and ")}.")
                        .setPositiveButton("Allow") { _, _ -> proceedWithRuntimePerms() }
                        .setNegativeButton("Block") { _, _ ->
                            if (!incognito && origin.isNotEmpty()) {
                                activity.setSitePermission(origin, permKey, "block")
                            }
                            request.deny()
                        }
                        .setOnCancelListener { request.deny() },
                    onSkipped = { request.deny() },
                )
            }

            override fun onGeolocationPermissionsShowPrompt(
                origin: String?,
                callback: GeolocationPermissions.Callback?,
            ) {
                if (origin == null || callback == null) return
                val cleanOrigin = origin.trimEnd('/')
                val effective = activity.effectiveSitePermission(cleanOrigin, "geolocation")
                if (effective == "block") {
                    callback.invoke(origin, false, false)
                    return
                }
                val cacheKey = "$cleanOrigin|geolocation"
                val requestOsLocation = {
                    activity.ensureAndroidPermissions(
                        arrayOf(
                            Manifest.permission.ACCESS_FINE_LOCATION,
                            Manifest.permission.ACCESS_COARSE_LOCATION,
                        ),
                    ) { ok ->
                        if (ok) {
                            if (!incognito) {
                                activity.grantedOriginPermissions.add(cacheKey)
                                if (cleanOrigin.isNotEmpty()) {
                                    activity.setSitePermission(cleanOrigin, "geolocation", "allow")
                                }
                            }
                            callback.invoke(origin, true, false)
                        } else {
                            callback.invoke(origin, false, false)
                        }
                    }
                }

                if (effective == "allow" || (!incognito && cacheKey in activity.grantedOriginPermissions)) {
                    requestOsLocation()
                    return
                }

                showManagedDialog(
                    AlertDialog.Builder(activity)
                        .setTitle("Location request")
                        .setMessage("$cleanOrigin wants to know your location.")
                        .setPositiveButton("Allow") { _, _ -> requestOsLocation() }
                        .setNegativeButton("Block") { _, _ ->
                            if (!incognito && cleanOrigin.isNotEmpty()) {
                                activity.setSitePermission(cleanOrigin, "geolocation", "block")
                            }
                            callback.invoke(origin, false, false)
                        }
                        .setOnCancelListener { callback.invoke(origin, false, false) },
                    onSkipped = { callback.invoke(origin, false, false) },
                )
            }

            override fun onJsBeforeUnload(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?,
            ): Boolean {
                result?.confirm()
                return true
            }

            override fun onJsAlert(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?,
            ): Boolean {
                if (result == null) return false
                showManagedDialog(
                    AlertDialog.Builder(activity)
                        .setMessage(message.orEmpty())
                        .setPositiveButton("OK") { _, _ -> result.confirm() }
                        .setOnCancelListener { result.cancel() },
                    onSkipped = { result.cancel() },
                )
                return true
            }

            override fun onJsConfirm(
                view: WebView?,
                url: String?,
                message: String?,
                result: JsResult?,
            ): Boolean {
                if (result == null) return false
                showManagedDialog(
                    AlertDialog.Builder(activity)
                        .setMessage(message.orEmpty())
                        .setPositiveButton("OK") { _, _ -> result.confirm() }
                        .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                        .setOnCancelListener { result.cancel() },
                    onSkipped = { result.cancel() },
                )
                return true
            }

            override fun onJsPrompt(
                view: WebView?,
                url: String?,
                message: String?,
                defaultValue: String?,
                result: JsPromptResult?,
            ): Boolean {
                if (result == null) return false
                val pad = (16 * activity.resources.displayMetrics.density).toInt()
                val input = EditText(activity).apply {
                    setText(defaultValue.orEmpty())
                }
                val box = LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(pad, pad / 2, pad, 0)
                    addView(input)
                }
                showManagedDialog(
                    AlertDialog.Builder(activity)
                        .setMessage(message.orEmpty())
                        .setView(box)
                        .setPositiveButton("OK") { _, _ ->
                            result.confirm(input.text?.toString().orEmpty())
                        }
                        .setNegativeButton("Cancel") { _, _ -> result.cancel() }
                        .setOnCancelListener { result.cancel() },
                    onSkipped = { result.cancel() },
                )
                return true
            }

            @SuppressLint("SetJavaScriptEnabled")
            override fun onCreateWindow(
                view: WebView,
                isDialog: Boolean,
                isUserGesture: Boolean,
                resultMsg: Message?,
            ): Boolean {
                val openerOrigin = runCatching {
                    val u = Uri.parse(view.url.orEmpty())
                    if (!u.scheme.isNullOrEmpty() && !u.authority.isNullOrEmpty()) {
                        "${u.scheme}://${u.authority}"
                    } else {
                        ""
                    }
                }.getOrDefault("")
                if (openerOrigin.isNotEmpty() && activity.effectiveSitePermission(openerOrigin, "popups") == "block") {
                    return false
                }
                val transport = resultMsg?.obj as? WebView.WebViewTransport ?: return false
                val tempWebView = WebView(activity).apply {
                    settings.javaScriptEnabled = true
                    settings.domStorageEnabled = true
                    if (defaultUserAgent.isNotEmpty()) {
                        settings.userAgentString = defaultUserAgent
                    }
                }
                tempWebViews.add(tempWebView)
                var dispatched = false
                val destroyTemp = {
                    tempWebViews.remove(tempWebView)
                    runCatching { tempWebView.destroy() }
                }
                val forwardToTab = { target: String ->
                    if (!dispatched && target.isNotBlank() && !target.startsWith("about:")) {
                        dispatched = true
                        if (isNavigableUrl(target)) {
                            onNewTabRequested(target)
                        }
                        mainHandler.post { destroyTemp() }
                    }
                }
                tempWebView.webViewClient = object : WebViewClient() {
                    override fun shouldOverrideUrlLoading(
                        tempView: WebView,
                        request: WebResourceRequest,
                    ): Boolean {
                        val target = request.url?.toString().orEmpty()
                        if (target.isNotBlank() && !target.startsWith("about:")) {
                            forwardToTab(target)
                            return true
                        }
                        return false
                    }

                    override fun onPageStarted(tempView: WebView, url: String?, favicon: Bitmap?) {
                        val target = url.orEmpty()
                        if (target.isNotBlank() && !target.startsWith("about:")) {
                            tempView.stopLoading()
                            forwardToTab(target)
                        }
                    }
                }
                transport.webView = tempWebView
                resultMsg.sendToTarget()
                mainHandler.postDelayed({
                    if (!dispatched) {
                        destroyTemp()
                    }
                }, 15_000L)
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

    private fun cleanAndroidBrowserUserAgent(raw: String): String {
        if (raw.isBlank()) return ""
        return raw
            .replace("; wv)", ")")
            .replace(Regex("\\bVersion/\\d+\\.\\d+\\s*"), "")
            .replace(Regex("\\s{2,}"), " ")
            .trim()
    }

    private fun unwrapViewSource(uri: String): String =
        if (uri.startsWith("view-source:", ignoreCase = true)) uri.substring(12) else uri

    private fun isHttpUrl(uri: String): Boolean =
        uri.startsWith("http://", ignoreCase = true) ||
            uri.startsWith("https://", ignoreCase = true)

    private fun isNavigableUrl(uri: String): Boolean = isHttpUrl(unwrapViewSource(uri))

    private fun isBlocked(uri: String): Boolean {
        val inner = unwrapViewSource(uri)
        return runCatching { store.core.isUrlBlocked(inner) }.getOrDefault(false)
    }

    private fun emitEvent(payload: JSONObject) {
        onTabEvent(payload)
    }

    private fun emitBlocked(uri: String) {
        val clean = unwrapViewSource(uri)
        if (!incognito) {
            FirebaseCloud.recordBlockHit(activity.applicationContext, clean, "android_webview")
        }
        emitEvent(
            JSONObject()
                .put("tabId", tabId)
                .put("url", uri)
                .put("blockedUrl", clean)
                .put("loading", false)
                .put("progress", 100),
        )
    }

    private fun showManagedDialog(
        builder: AlertDialog.Builder,
        onSkipped: () -> Unit = {},
    ) {
        if (activity.isFinishing || activity.isDestroyed) {
            onSkipped()
            return
        }
        val dlg = builder.create()
        openDialogs.add(dlg)
        dlg.setOnDismissListener { openDialogs.remove(dlg) }
        runCatching { dlg.show() }.onFailure {
            openDialogs.remove(dlg)
            onSkipped()
        }
    }

    private fun enqueueSystemDownload(url: String, name: String) {
        if (!isHttpUrl(url)) {
            Toast.makeText(activity, "Unsupported download link", Toast.LENGTH_SHORT).show()
            return
        }
        val safeName = name.substringAfterLast('/').ifBlank { "download" }
        val enqueued = runCatching {
            val dm = activity.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(Uri.parse(url))
                .setNotificationVisibility(
                    DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED,
                )
            val ua = webView.settings.userAgentString
            if (!ua.isNullOrBlank()) {
                req.addRequestHeader("User-Agent", ua)
            }
            if (!incognito) {
                val cookie = runCatching { CookieManager.getInstance().getCookie(url) }.getOrNull()
                if (!cookie.isNullOrBlank()) {
                    req.addRequestHeader("Cookie", cookie)
                }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeName)
            } else {
                runCatching {
                    req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeName)
                }.onFailure {
                    req.setDestinationInExternalFilesDir(activity, Environment.DIRECTORY_DOWNLOADS, safeName)
                }
            }
            dm.enqueue(req)
            true
        }.getOrDefault(false)
        if (!enqueued) {
            Toast.makeText(activity, "Could not start download", Toast.LENGTH_SHORT).show()
            return
        }
        if (!incognito) {
            store.addDownload(url, safeName)
        }
        onDownloadStarted(url, safeName)
    }

    private fun recordIncognitoOrigin(rawUrl: String) {
        runCatching {
            val uri = Uri.parse(unwrapViewSource(rawUrl))
            val scheme = uri.scheme ?: return
            val authority = uri.authority ?: return
            activity.visitedIncognitoOrigins.add("$scheme://$authority")
        }
    }

    private fun recordHistoryWithTitle(url: String, title: String) {
        runCatching {
            val req = JSONObject()
                .put("op", "add_history")
                .put("url", url)
                .put("title", title)
                .toString()
            store.core.dispatchRpc(req)
        }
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
                val cm = activity.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("url", link))
            }

            labels += "Share link"
            actions += {
                runCatching {
                    val send = Intent(Intent.ACTION_SEND)
                        .setType("text/plain")
                        .putExtra(Intent.EXTRA_TEXT, link)
                    activity.startActivity(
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

        showManagedDialog(
            AlertDialog.Builder(activity)
                .setTitle(link ?: image)
                .setItems(labels.toTypedArray()) { _, which ->
                    actions.getOrNull(which)?.invoke()
                },
        )
    }

    fun syncCosmetics(script: String) {
        if (script == currentScript && (script.isEmpty() || scriptHandler != null)) return
        currentScript = script
        scriptHandler = ElementHider.attachDocumentStart(webView, script, scriptHandler)
    }

    fun load(targetUrl: String) {
        if (isNavigableUrl(targetUrl) && isBlocked(targetUrl)) {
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

    fun printPage() {
        val pm = activity.getSystemService(Context.PRINT_SERVICE) as? PrintManager ?: return
        val jobName = (webView.title?.takeIf { it.isNotBlank() } ?: "Webpage")
        pm.print(
            jobName,
            webView.createPrintDocumentAdapter(jobName),
            PrintAttributes.Builder().build(),
        )
    }

    fun saveOfflineArchive() {
        val rawTitle = (webView.title ?: "webpage")
            .replace(Regex("[^a-zA-Z0-9._-]+"), "_")
            .trim('_')
            .ifEmpty { "webpage" }
        val dir = activity.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS) ?: activity.filesDir
        val dest = File(dir, "$rawTitle.mht").absolutePath
        webView.saveWebArchive(dest, false) { savedPath ->
            val msg = if (savedPath != null) "Page saved offline ($rawTitle.mht)" else "Could not save page"
            Toast.makeText(activity, msg, Toast.LENGTH_SHORT).show()
        }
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

    fun sampleBottomBarColor() {
        if (webView.url.isNullOrBlank()) return
        webView.evaluateJavascript(SAMPLE_BOTTOM_COLOR_JS) { rawResult ->
            val hex = rawResult?.trim()?.removeSurrounding("\"")?.trim().orEmpty()
            if (hex.startsWith("#") && hex.length == 7) {
                runCatching { android.graphics.Color.parseColor(hex) }.onSuccess { parsed ->
                    if (bottomBarColor != parsed) {
                        bottomBarColor = parsed
                        onBottomColorChanged(tabId, parsed)
                    }
                }
            }
        }
    }

    fun close() {
        mainHandler.removeCallbacksAndMessages(null)
        for (dlg in openDialogs.toList()) {
            runCatching { dlg.dismiss() }
        }
        openDialogs.clear()
        for (tmp in tempWebViews.toList()) {
            runCatching { tmp.destroy() }
        }
        tempWebViews.clear()
        runCatching { scriptHandler?.remove() }
        scriptHandler = null
        if (incognito) {
            runCatching {
                webView.clearCache(true)
                webView.clearHistory()
                webView.clearFormData()
            }
        }
        (swipeContainer.parent as? ViewGroup)?.removeView(swipeContainer)
        webView.stopLoading()
        webView.destroy()
    }

    private companion object {
        const val DESKTOP_UA =
            "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

        val SAMPLE_BOTTOM_COLOR_JS =
            """
            (() => {
              try {
                const parse = (s) => {
                  if (!s) return null;
                  const hex = s.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
                  if (hex) {
                    const h = hex[1].length === 3 ? hex[1].split('').map((c) => c + c).join('') : hex[1];
                    return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 1];
                  }
                  const m = s.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)(?:\s*[,/]\s*([\d.]+))?/i);
                  if (!m) return null;
                  const a = m[4] !== undefined ? parseFloat(m[4]) : 1;
                  return a <= 0.02 ? null : [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3], 10), Math.min(1, a)];
                };
                const cs = (window.getComputedStyle(document.documentElement).colorScheme || '').toLowerCase();
                let base = cs.includes('dark') ? [18, 18, 18] : [255, 255, 255];
                const themeMeta = document.querySelector('meta[name="theme-color"]');
                const metaRgba = themeMeta ? parse(themeMeta.getAttribute('content')) : null;
                if (metaRgba && metaRgba[3] >= 0.9) {
                  base = [metaRgba[0], metaRgba[1], metaRgba[2]];
                }
                const chain = [];
                const hit = document.elementFromPoint(Math.floor(window.innerWidth / 2), Math.max(0, window.innerHeight - 3));
                for (let el = hit; el; el = el.parentElement) chain.push(el);
                if (document.body && !chain.includes(document.body)) chain.push(document.body);
                if (document.documentElement && !chain.includes(document.documentElement)) chain.push(document.documentElement);
                for (let i = chain.length - 1; i >= 0; i--) {
                  const c = parse(window.getComputedStyle(chain[i]).backgroundColor);
                  if (!c) continue;
                  const a = c[3];
                  base = [
                    Math.round(c[0] * a + base[0] * (1 - a)),
                    Math.round(c[1] * a + base[1] * (1 - a)),
                    Math.round(c[2] * a + base[2] * (1 - a)),
                  ];
                }
                return '#' + base.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
              } catch (_) {
                return '';
              }
            })()
            """.trimIndent()
    }
}
