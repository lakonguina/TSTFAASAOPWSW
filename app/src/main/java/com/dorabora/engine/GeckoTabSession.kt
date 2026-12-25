package com.dorabora.engine

import android.Manifest
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.ViewGroup
import android.webkit.URLUtil
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Toast
import androidx.swiperefreshlayout.widget.SwipeRefreshLayout
import java.util.concurrent.Executors
import org.json.JSONObject
import org.mozilla.geckoview.AllowOrDeny
import org.mozilla.geckoview.GeckoResult
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoSessionSettings
import org.mozilla.geckoview.GeckoView
import org.mozilla.geckoview.MediaSession
import org.mozilla.geckoview.WebExtension
import org.mozilla.geckoview.WebRequestError
import org.mozilla.geckoview.WebResponse

/**
 * Full-featured browser tab backed by [GeckoSession] + [GeckoView] inside a Chrome-style
 * [SwipeRefreshLayout].
 *
 * Capabilities & security guarantees:
 * - Authoritative `dorabora_core` URL blocking on main frames, redirects, `window.open`, and subframes.
 * - Full Google OAuth (`accounts.google.com`), Google Docs, Gmail, Passkeys, and Widevine DRM parity.
 * - Native `<select>` choice menus, `<input type="file">`, HTTP Auth, JS alerts/confirms/prompts.
 * - True isolated Private/Incognito sessions (`usePrivateMode(true)`).
 * - Native PDF printing & offline PDF download (`saveAsPdf()`).
 * - Edge-to-edge bottom gesture bar color sampling via `dorabora_android_tab` WebExtension messaging.
 */
internal class GeckoTabSession(
    private val activityContext: Context,
    private val engine: GeckoBrowserEngine,
    config: TabSessionConfig,
    private val host: BrowserHostAccess,
    private val callbacks: TabSessionCallbacks,
) : EngineTabSession {

    override val tabId: String = config.tabId
    override val incognito: Boolean = config.incognito
    private val swipeLayout = SwipeRefreshLayout(activityContext)
    private val geckoView = GeckoView(activityContext)
    override val containerView: SwipeRefreshLayout = swipeLayout

    override var bottomBarColor: Int? = null
        private set

    private val mainHandler = Handler(Looper.getMainLooper())
    private val openDialogs = ArrayList<AlertDialog>()
    private val pendingPopupSessions = ArrayList<GeckoSession>()
    private var removeExtListener: (() -> Unit)? = null

    private val session: GeckoSession
    private var currentUrl: String = ""
    private var currentTitle: String = ""
    private var canGoBackState: Boolean = false
    private var canGoForwardState: Boolean = false
    private var currentScrollY: Int = 0
    private var scrollDownAccPx: Int = 0
    private var scrollUpAccPx: Int = 0
    private var scrollPillHidden: Boolean = false
    private val density: Float = activityContext.resources.displayMetrics.density.coerceAtLeast(1f)
    private var lastFindQuery: String = ""
    private var closed: Boolean = false

    init {
        geckoView.coverUntilFirstPaint(config.initialBackdropColor)
        swipeLayout.addView(
            geckoView,
            ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT,
            ),
        )
        swipeLayout.setOnChildScrollUpCallback { _, _ -> currentScrollY > 0 }
        swipeLayout.setOnRefreshListener { session.reload() }

        val sessionSettings = GeckoSessionSettings.Builder()
            .usePrivateMode(incognito)
            .allowJavascript(true)
            .userAgentMode(GeckoSessionSettings.USER_AGENT_MODE_MOBILE)
            .viewportMode(GeckoSessionSettings.VIEWPORT_MODE_MOBILE)
            .displayMode(GeckoSessionSettings.DISPLAY_MODE_BROWSER)
            .suspendMediaWhenInactive(false)
            .build()

        session = GeckoSession(sessionSettings)
        installDelegates()
        session.open(engine.runtime)
        geckoView.setSession(session)

        removeExtListener = engine.onExtensionReady { ext ->
            attachTabExtensionChannel(ext)
        }
    }

    private fun attachTabExtensionChannel(ext: WebExtension) {
        if (closed) return
        session.webExtensionController.setMessageDelegate(
            ext,
            object : WebExtension.MessageDelegate {
                override fun onMessage(
                    nativeApp: String,
                    message: Any,
                    sender: WebExtension.MessageSender,
                ): GeckoResult<Any>? {
                    val obj = message as? JSONObject ?: return null
                    when (obj.optString("type")) {
                        "bottom_color" -> {
                            val hex = obj.optString("hex").trim()
                            if (HEX_COLOR_REGEX.matches(hex)) {
                                runCatching { Color.parseColor(hex) }.onSuccess { parsed ->
                                    mainHandler.post {
                                        if (!closed && bottomBarColor != parsed) {
                                            bottomBarColor = parsed
                                            callbacks.onBottomColorChanged(tabId, parsed)
                                        }
                                    }
                                }
                            }
                        }
                        "pill_scroll" -> {
                            val hidden = obj.optBoolean("hidden", false)
                            mainHandler.post {
                                if (!closed) {
                                    emitScrollPillHidden(hidden)
                                }
                            }
                        }
                    }
                    return null
                }
            },
            GeckoBrowserEngine.NATIVE_APP_TAB,
        )
    }

    private fun installDelegates() {
        session.scrollDelegate = object : GeckoSession.ScrollDelegate {
            override fun onScrollChanged(session: GeckoSession, scrollX: Int, scrollY: Int) {
                val nextY = scrollY.coerceAtLeast(0)
                val dy = nextY - currentScrollY
                currentScrollY = nextY

                val topThresholdPx = (24f * density).toInt()
                if (nextY <= topThresholdPx) {
                    scrollDownAccPx = 0
                    scrollUpAccPx = 0
                    emitScrollPillHidden(false)
                    return
                }
                if (dy > 0) {
                    scrollDownAccPx += dy
                    scrollUpAccPx = 0
                    if (nextY > (44f * density).toInt() && scrollDownAccPx >= (20f * density).toInt()) {
                        emitScrollPillHidden(true)
                    }
                } else if (dy < 0) {
                    scrollUpAccPx += -dy
                    scrollDownAccPx = 0
                    if (scrollUpAccPx >= (10f * density).toInt()) {
                        emitScrollPillHidden(false)
                    }
                }
            }
        }

        session.navigationDelegate = object : GeckoSession.NavigationDelegate {
            override fun onCanGoBack(session: GeckoSession, canGoBack: Boolean) {
                canGoBackState = canGoBack
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, canGoBack = canGoBack))
            }

            override fun onCanGoForward(session: GeckoSession, canGoForward: Boolean) {
                canGoForwardState = canGoForward
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, canGoForward = canGoForward))
            }

            override fun onLoadRequest(
                session: GeckoSession,
                request: GeckoSession.NavigationDelegate.LoadRequest,
            ): GeckoResult<AllowOrDeny> {
                val uri = request.uri?.trim().orEmpty()
                if (uri.isEmpty() || uri == "about:blank") {
                    return GeckoResult.fromValue(AllowOrDeny.ALLOW)
                }

                // External app schemes (`mailto:`, `tel:`, `intent://`) with strict anti-redirection validation.
                if (!isNavigableUrl(uri)) {
                    return when (val res = SafeExternalIntents.resolve(activityContext, uri)) {
                        is SafeExternalIntents.Resolution.LaunchExternal -> {
                            mainHandler.post { host.launchExternalIntent(res.intent) }
                            GeckoResult.fromValue(AllowOrDeny.DENY)
                        }
                        is SafeExternalIntents.Resolution.FallbackHttpUrl -> {
                            if (host.isUrlBlocked(res.url)) {
                                mainHandler.post { emitBlocked(res.url) }
                            } else {
                                mainHandler.post { loadUrl(res.url) }
                            }
                            GeckoResult.fromValue(AllowOrDeny.DENY)
                        }
                        SafeExternalIntents.Resolution.Blocked ->
                            GeckoResult.fromValue(AllowOrDeny.DENY)
                    }
                }

                // Authoritative `dorabora_core` URL blocking (covers redirects, schedules, quotas, 80k+ lists).
                if (host.isUrlBlocked(unwrapViewSource(uri))) {
                    mainHandler.post {
                        swipeLayout.isRefreshing = false
                        emitBlocked(uri)
                    }
                    return GeckoResult.fromValue(AllowOrDeny.DENY)
                }

                if (request.target == GeckoSession.NavigationDelegate.TARGET_WINDOW_NEW) {
                    val openerOrigin = originOf(currentUrl)
                    if (openerOrigin.isEmpty() || host.effectiveSitePermission(openerOrigin, "popups") != "block") {
                        mainHandler.post { callbacks.onNewTabRequested(uri, incognito) }
                    }
                    return GeckoResult.fromValue(AllowOrDeny.DENY)
                }

                return GeckoResult.fromValue(AllowOrDeny.ALLOW)
            }

            override fun onSubframeLoadRequest(
                session: GeckoSession,
                request: GeckoSession.NavigationDelegate.LoadRequest,
            ): GeckoResult<AllowOrDeny> {
                val uri = request.uri?.trim().orEmpty()
                if (isNavigableUrl(uri) && host.isUrlBlocked(unwrapViewSource(uri))) {
                    return GeckoResult.fromValue(AllowOrDeny.DENY)
                }
                return GeckoResult.fromValue(AllowOrDeny.ALLOW)
            }

            override fun onNewSession(session: GeckoSession, uri: String): GeckoResult<GeckoSession>? {
                val openerOrigin = originOf(currentUrl)
                if (openerOrigin.isNotEmpty() && host.effectiveSitePermission(openerOrigin, "popups") == "block") {
                    return GeckoResult.fromValue(null)
                }
                val clean = uri.trim()
                if (isNavigableUrl(clean)) {
                    mainHandler.post { callbacks.onNewTabRequested(clean, incognito) }
                    return GeckoResult.fromValue(null)
                }
                // Handle `window.open("")` followed by script assignment (`w.location = ...`) safely.
                val temp = GeckoSession(
                    GeckoSessionSettings.Builder().usePrivateMode(incognito).build(),
                )
                pendingPopupSessions.add(temp)
                var forwarded = false
                val cleanupTemp = {
                    if (pendingPopupSessions.remove(temp)) {
                        runCatching { temp.close() }
                    }
                }
                temp.navigationDelegate = object : GeckoSession.NavigationDelegate {
                    override fun onLoadRequest(
                        s: GeckoSession,
                        req: GeckoSession.NavigationDelegate.LoadRequest,
                    ): GeckoResult<AllowOrDeny> {
                        val target = req.uri?.trim().orEmpty()
                        if (!forwarded && target.isNotEmpty() && target != "about:blank") {
                            forwarded = true
                            if (isNavigableUrl(target)) {
                                mainHandler.post { callbacks.onNewTabRequested(target, incognito) }
                            }
                            mainHandler.post { cleanupTemp() }
                            return GeckoResult.fromValue(AllowOrDeny.DENY)
                        }
                        return GeckoResult.fromValue(AllowOrDeny.ALLOW)
                    }
                }
                temp.open(engine.runtime)
                mainHandler.postDelayed({ cleanupTemp() }, 10_000L)
                return GeckoResult.fromValue(temp)
            }

            override fun onLocationChange(
                session: GeckoSession,
                url: String?,
                perms: MutableList<GeckoSession.PermissionDelegate.ContentPermission>,
                hasUserGesture: Boolean,
            ) {
                val loc = url?.trim().orEmpty()
                if (loc.isEmpty() || loc == "about:blank" || !isNavigableUrl(loc)) return
                if (host.isUrlBlocked(unwrapViewSource(loc))) {
                    session.stop()
                    swipeLayout.isRefreshing = false
                    emitBlocked(loc)
                    return
                }
                currentUrl = loc
                resetScrollPillState()
                if (incognito) {
                    originOf(loc).takeIf { it.isNotEmpty() }?.let { host.recordIncognitoOrigin(it) }
                } else if (isHttpUrl(loc)) {
                    host.recordHistory(loc, currentTitle)
                }
                callbacks.onTabStatePatch(
                    TabStatePatch(
                        tabId = tabId,
                        url = loc,
                        title = currentTitle.takeIf { it.isNotEmpty() },
                        canGoBack = canGoBackState,
                        canGoForward = canGoForwardState,
                        clearBlockedUrl = true,
                        clearNetworkError = true,
                        clearSslErrorHost = true,
                    ),
                )
            }

            override fun onLoadError(
                session: GeckoSession,
                uri: String?,
                error: WebRequestError,
            ): GeckoResult<String>? {
                val failedUrl = uri?.trim().orEmpty().ifEmpty { currentUrl }
                swipeLayout.isRefreshing = false
                if (!isNavigableUrl(failedUrl)) {
                    return GeckoResult.fromValue(null)
                }
                if (ChromeErrorMapper.isCertificateError(error)) {
                    val hostName = hostOf(failedUrl)
                    if (hostName.isNotEmpty()) {
                        callbacks.onTabStatePatch(
                            TabStatePatch(
                                tabId = tabId,
                                url = failedUrl,
                                loading = false,
                                progress = 100,
                                sslErrorHost = hostName,
                            ),
                        )
                    }
                } else {
                    callbacks.onTabStatePatch(
                        TabStatePatch(
                            tabId = tabId,
                            url = failedUrl,
                            loading = false,
                            progress = 100,
                            networkError = ChromeErrorMapper.toChromeErrorCode(error),
                        ),
                    )
                }
                return GeckoResult.fromValue(null)
            }
        }

        session.progressDelegate = object : GeckoSession.ProgressDelegate {
            override fun onPageStart(session: GeckoSession, url: String) {
                if (!isNavigableUrl(url)) return
                if (host.isUrlBlocked(unwrapViewSource(url))) {
                    session.stop()
                    swipeLayout.isRefreshing = false
                    emitBlocked(url)
                    return
                }
                currentUrl = url
                resetScrollPillState()
                callbacks.onTabStatePatch(
                    TabStatePatch(
                        tabId = tabId,
                        url = url,
                        loading = true,
                        progress = 18,
                        clearBlockedUrl = true,
                        clearNetworkError = true,
                        clearSslErrorHost = true,
                    ),
                )
            }

            override fun onProgressChange(session: GeckoSession, progress: Int) {
                callbacks.onTabStatePatch(
                    TabStatePatch(
                        tabId = tabId,
                        progress = progress.coerceIn(0, 100),
                        loading = progress < 100,
                    ),
                )
            }

            override fun onPageStop(session: GeckoSession, success: Boolean) {
                swipeLayout.isRefreshing = false
                callbacks.onTabStatePatch(
                    TabStatePatch(
                        tabId = tabId,
                        loading = false,
                        progress = 100,
                        canGoBack = canGoBackState,
                        canGoForward = canGoForwardState,
                    ),
                )
            }
        }

        session.contentDelegate = object : GeckoSession.ContentDelegate {
            override fun onTitleChange(session: GeckoSession, title: String?) {
                val clean = title?.trim().orEmpty()
                if (clean.isEmpty() || clean == "about:blank") return
                currentTitle = clean
                if (!incognito && isHttpUrl(currentUrl)) {
                    host.recordHistory(currentUrl, clean)
                }
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, title = clean))
            }

            override fun onFullScreen(session: GeckoSession, fullScreen: Boolean) {
                callbacks.onFullscreenChanged(fullScreen)
            }

            override fun onCloseRequest(session: GeckoSession) {
                callbacks.onCloseTabRequested(tabId)
            }

            override fun onContextMenu(
                session: GeckoSession,
                screenX: Int,
                screenY: Int,
                element: GeckoSession.ContentDelegate.ContextElement,
            ) {
                val link = element.linkUri?.takeIf { isHttpUrl(it) }
                val mediaSrc = element.srcUri?.takeIf {
                    isHttpUrl(it) && element.type == GeckoSession.ContentDelegate.ContextElement.TYPE_IMAGE
                }
                if (link != null || mediaSrc != null) {
                    showChromeContextSheet(link, mediaSrc)
                }
            }

            override fun onExternalResponse(session: GeckoSession, response: WebResponse) {
                handleExternalDownload(response)
            }

            override fun onCrash(session: GeckoSession) {
                recoverSessionAfterProcessExit()
            }

            override fun onKill(session: GeckoSession) {
                recoverSessionAfterProcessExit()
            }
        }

        session.mediaSessionDelegate = object : MediaSession.Delegate {
            override fun onPlay(session: GeckoSession, mediaSession: MediaSession) {
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, audible = true))
            }

            override fun onPause(session: GeckoSession, mediaSession: MediaSession) {
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, audible = false))
            }

            override fun onStop(session: GeckoSession, mediaSession: MediaSession) {
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, audible = false))
            }

            override fun onDeactivated(session: GeckoSession, mediaSession: MediaSession) {
                callbacks.onTabStatePatch(TabStatePatch(tabId = tabId, audible = false))
            }
        }

        session.permissionDelegate = buildPermissionDelegate()
        session.promptDelegate = buildPromptDelegate()
    }

    private fun buildPermissionDelegate(): GeckoSession.PermissionDelegate =
        object : GeckoSession.PermissionDelegate {
            override fun onAndroidPermissionsRequest(
                session: GeckoSession,
                permissions: Array<out String>?,
                callback: GeckoSession.PermissionDelegate.Callback,
            ) {
                val perms = permissions?.filterNotNull()?.toTypedArray()
                if (perms.isNullOrEmpty()) {
                    callback.reject()
                    return
                }
                host.ensureAndroidPermissions(perms) { granted ->
                    if (granted) callback.grant() else callback.reject()
                }
            }

            override fun onContentPermissionRequest(
                session: GeckoSession,
                perm: GeckoSession.PermissionDelegate.ContentPermission,
            ): GeckoResult<Int> {
                val origin = originOf(perm.uri)
                return when (perm.permission) {
                    // Widevine / EME DRM playback + Storage Access API + Autoplay: seamless Chrome parity.
                    GeckoSession.PermissionDelegate.PERMISSION_MEDIA_KEY_SYSTEM_ACCESS,
                    GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_INAUDIBLE,
                    GeckoSession.PermissionDelegate.PERMISSION_AUTOPLAY_AUDIBLE,
                    GeckoSession.PermissionDelegate.PERMISSION_PERSISTENT_STORAGE,
                    GeckoSession.PermissionDelegate.PERMISSION_STORAGE_ACCESS,
                    -> GeckoResult.fromValue(GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW)

                    GeckoSession.PermissionDelegate.PERMISSION_GEOLOCATION ->
                        promptSiteAndOsPermission(
                            origin = origin,
                            permKey = "geolocation",
                            promptTitle = "Location request",
                            promptBody = "${origin.ifEmpty { "This site" }} wants to know your location.",
                            osPermissions = arrayOf(
                                Manifest.permission.ACCESS_FINE_LOCATION,
                                Manifest.permission.ACCESS_COARSE_LOCATION,
                            ),
                        )

                    GeckoSession.PermissionDelegate.PERMISSION_DESKTOP_NOTIFICATION ->
                        promptSiteAndOsPermission(
                            origin = origin,
                            permKey = "notifications",
                            promptTitle = "Notifications",
                            promptBody = "${origin.ifEmpty { "This site" }} wants to send notifications.",
                            osPermissions = emptyArray(),
                        )

                    else -> GeckoResult.fromValue(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
                }
            }

            override fun onMediaPermissionRequest(
                session: GeckoSession,
                uri: String,
                video: Array<out GeckoSession.PermissionDelegate.MediaSource>?,
                audio: Array<out GeckoSession.PermissionDelegate.MediaSource>?,
                callback: GeckoSession.PermissionDelegate.MediaCallback,
            ) {
                val wantVideo = !video.isNullOrEmpty()
                val wantAudio = !audio.isNullOrEmpty()
                if (!wantVideo && !wantAudio) {
                    callback.reject()
                    return
                }
                val origin = originOf(uri)
                val effective = host.effectiveSitePermission(origin, "media")
                if (effective == "block") {
                    callback.reject()
                    return
                }
                val osPerms = ArrayList<String>()
                val labels = ArrayList<String>()
                if (wantVideo) {
                    osPerms += Manifest.permission.CAMERA
                    labels += "camera"
                }
                if (wantAudio) {
                    osPerms += Manifest.permission.RECORD_AUDIO
                    labels += "microphone"
                }
                val grantMedia = {
                    host.ensureAndroidPermissions(osPerms.toTypedArray()) { ok ->
                        if (ok) {
                            if (!incognito && origin.isNotEmpty()) {
                                host.rememberSitePermission(origin, "media", "allow")
                            }
                            callback.grant(video?.firstOrNull(), audio?.firstOrNull())
                        } else {
                            callback.reject()
                        }
                    }
                }
                if (effective == "allow") {
                    grantMedia()
                    return
                }
                showManagedDialog(
                    AlertDialog.Builder(activityContext)
                        .setTitle("Site permission")
                        .setMessage("${origin.ifEmpty { "This site" }} wants to use your ${labels.joinToString(" and ")}.")
                        .setPositiveButton("Allow") { _, _ -> grantMedia() }
                        .setNegativeButton("Block") { _, _ ->
                            if (!incognito && origin.isNotEmpty()) {
                                host.rememberSitePermission(origin, "media", "block")
                            }
                            callback.reject()
                        }
                        .setOnCancelListener { callback.reject() },
                    onSkipped = { callback.reject() },
                )
            }
        }

    private fun promptSiteAndOsPermission(
        origin: String,
        permKey: String,
        promptTitle: String,
        promptBody: String,
        osPermissions: Array<String>,
    ): GeckoResult<Int> {
        val res = GeckoResult<Int>()
        val effective = host.effectiveSitePermission(origin, permKey)
        if (effective == "block") {
            res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
            return res
        }
        val finishAllow = {
            if (osPermissions.isEmpty()) {
                if (!incognito && origin.isNotEmpty()) {
                    host.rememberSitePermission(origin, permKey, "allow")
                }
                res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW)
            } else {
                host.ensureAndroidPermissions(osPermissions) { ok ->
                    if (ok) {
                        if (!incognito && origin.isNotEmpty()) {
                            host.rememberSitePermission(origin, permKey, "allow")
                        }
                        res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_ALLOW)
                    } else {
                        res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
                    }
                }
            }
        }
        if (effective == "allow") {
            finishAllow()
            return res
        }
        showManagedDialog(
            AlertDialog.Builder(activityContext)
                .setTitle(promptTitle)
                .setMessage(promptBody)
                .setPositiveButton("Allow") { _, _ -> finishAllow() }
                .setNegativeButton("Block") { _, _ ->
                    if (!incognito && origin.isNotEmpty()) {
                        host.rememberSitePermission(origin, permKey, "block")
                    }
                    res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
                }
                .setOnCancelListener {
                    res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
                },
            onSkipped = {
                res.complete(GeckoSession.PermissionDelegate.ContentPermission.VALUE_DENY)
            },
        )
        return res
    }

    private fun buildPromptDelegate(): GeckoSession.PromptDelegate =
        object : GeckoSession.PromptDelegate {
            override fun onBeforeUnloadPrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.BeforeUnloadPrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> =
                GeckoResult.fromValue(prompt.confirm(AllowOrDeny.ALLOW))

            override fun onAlertPrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.AlertPrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                showManagedDialog(
                    AlertDialog.Builder(activityContext)
                        .setTitle(prompt.title)
                        .setMessage(prompt.message.orEmpty())
                        .setPositiveButton("OK") { _, _ -> res.complete(prompt.dismiss()) }
                        .setOnCancelListener { res.complete(prompt.dismiss()) },
                    onSkipped = { res.complete(prompt.dismiss()) },
                )
                return res
            }

            override fun onButtonPrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.ButtonPrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                showManagedDialog(
                    AlertDialog.Builder(activityContext)
                        .setTitle(prompt.title)
                        .setMessage(prompt.message.orEmpty())
                        .setPositiveButton("OK") { _, _ ->
                            res.complete(prompt.confirm(GeckoSession.PromptDelegate.ButtonPrompt.Type.POSITIVE))
                        }
                        .setNegativeButton("Cancel") { _, _ ->
                            res.complete(prompt.confirm(GeckoSession.PromptDelegate.ButtonPrompt.Type.NEGATIVE))
                        }
                        .setOnCancelListener { res.complete(prompt.dismiss()) },
                    onSkipped = { res.complete(prompt.dismiss()) },
                )
                return res
            }

            override fun onTextPrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.TextPrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                val pad = (16 * activityContext.resources.displayMetrics.density).toInt()
                val input = EditText(activityContext).apply {
                    setText(prompt.defaultValue.orEmpty())
                }
                val box = LinearLayout(activityContext).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(pad, pad / 2, pad, 0)
                    addView(input)
                }
                showManagedDialog(
                    AlertDialog.Builder(activityContext)
                        .setTitle(prompt.title)
                        .setMessage(prompt.message.orEmpty())
                        .setView(box)
                        .setPositiveButton("OK") { _, _ ->
                            res.complete(prompt.confirm(input.text?.toString().orEmpty()))
                        }
                        .setNegativeButton("Cancel") { _, _ -> res.complete(prompt.dismiss()) }
                        .setOnCancelListener { res.complete(prompt.dismiss()) },
                    onSkipped = { res.complete(prompt.dismiss()) },
                )
                return res
            }

            override fun onAuthPrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.AuthPrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                val pad = (16 * activityContext.resources.displayMetrics.density).toInt()
                val layout = LinearLayout(activityContext).apply {
                    orientation = LinearLayout.VERTICAL
                    setPadding(pad, pad / 2, pad, 0)
                }
                val userField = EditText(activityContext).apply {
                    hint = "Username"
                    setText(prompt.authOptions.username.orEmpty())
                }
                val passField = EditText(activityContext).apply {
                    hint = "Password"
                    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                }
                layout.addView(userField)
                layout.addView(passField)
                showManagedDialog(
                    AlertDialog.Builder(activityContext)
                        .setTitle(prompt.title ?: "Sign in")
                        .setMessage(prompt.message)
                        .setView(layout)
                        .setPositiveButton("Sign in") { _, _ ->
                            res.complete(
                                prompt.confirm(
                                    userField.text?.toString().orEmpty(),
                                    passField.text?.toString().orEmpty(),
                                ),
                            )
                        }
                        .setNegativeButton("Cancel") { _, _ -> res.complete(prompt.dismiss()) }
                        .setOnCancelListener { res.complete(prompt.dismiss()) },
                    onSkipped = { res.complete(prompt.dismiss()) },
                )
                return res
            }

            override fun onChoicePrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.ChoicePrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                val flatChoices = flattenChoices(prompt.choices)
                if (flatChoices.isEmpty()) {
                    return GeckoResult.fromValue(prompt.dismiss())
                }
                val labels = flatChoices.map { it.label ?: "" }.toTypedArray()
                if (prompt.type == GeckoSession.PromptDelegate.ChoicePrompt.Type.MULTIPLE) {
                    val checked = flatChoices.map { it.selected }.toBooleanArray()
                    showManagedDialog(
                        AlertDialog.Builder(activityContext)
                            .setTitle(prompt.title)
                            .setMultiChoiceItems(labels, checked) { _, which, isChecked ->
                                if (!flatChoices[which].disabled) {
                                    checked[which] = isChecked
                                }
                            }
                            .setPositiveButton("OK") { _, _ ->
                                val pickedIds = flatChoices
                                    .filterIndexed { idx, c -> checked[idx] && !c.disabled }
                                    .mapNotNull { it.id }
                                    .toTypedArray()
                                res.complete(prompt.confirm(pickedIds))
                            }
                            .setNegativeButton("Cancel") { _, _ -> res.complete(prompt.dismiss()) }
                            .setOnCancelListener { res.complete(prompt.dismiss()) },
                        onSkipped = { res.complete(prompt.dismiss()) },
                    )
                } else {
                    val selectedIdx = flatChoices.indexOfFirst { it.selected }.coerceAtLeast(0)
                    showManagedDialog(
                        AlertDialog.Builder(activityContext)
                            .setTitle(prompt.title)
                            .setSingleChoiceItems(labels, selectedIdx) { dlg, which ->
                                val picked = flatChoices.getOrNull(which)
                                val pickedId = picked?.id
                                if (picked != null && !picked.disabled && !pickedId.isNullOrEmpty()) {
                                    res.complete(prompt.confirm(pickedId))
                                    dlg.dismiss()
                                }
                            }
                            .setOnCancelListener {
                                if (!prompt.isComplete) {
                                    res.complete(prompt.dismiss())
                                }
                            },
                        onSkipped = { res.complete(prompt.dismiss()) },
                    )
                }
                return res
            }

            override fun onFilePrompt(
                session: GeckoSession,
                prompt: GeckoSession.PromptDelegate.FilePrompt,
            ): GeckoResult<GeckoSession.PromptDelegate.PromptResponse> {
                val res = GeckoResult<GeckoSession.PromptDelegate.PromptResponse>()
                val multiple = prompt.type == GeckoSession.PromptDelegate.FilePrompt.Type.MULTIPLE
                val mimeList = prompt.mimeTypes?.filter { it.isNotBlank() }.orEmpty()
                val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = if (mimeList.size == 1) mimeList[0] else "*/*"
                    if (mimeList.size > 1) {
                        putExtra(Intent.EXTRA_MIME_TYPES, mimeList.toTypedArray())
                    }
                    if (multiple) {
                        putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
                    }
                }
                val launched = host.launchFilePicker(intent) { uris ->
                    if (uris.isNullOrEmpty()) {
                        res.complete(prompt.dismiss())
                    } else if (multiple) {
                        res.complete(prompt.confirm(activityContext, uris))
                    } else {
                        res.complete(prompt.confirm(activityContext, uris[0]))
                    }
                }
                if (!launched) {
                    res.complete(prompt.dismiss())
                }
                return res
            }
        }

    private fun flattenChoices(
        raw: Array<out GeckoSession.PromptDelegate.ChoicePrompt.Choice>?,
    ): List<GeckoSession.PromptDelegate.ChoicePrompt.Choice> {
        if (raw == null) return emptyList()
        val out = ArrayList<GeckoSession.PromptDelegate.ChoicePrompt.Choice>()
        for (item in raw) {
            if (item.separator) continue
            val nested = item.items
            if (!nested.isNullOrEmpty()) {
                out.addAll(flattenChoices(nested))
            } else {
                out.add(item)
            }
        }
        return out
    }

    private fun handleExternalDownload(response: WebResponse) {
        val url = response.uri?.trim().orEmpty()
        val contentDisposition = headerIgnoreCase(response.headers, "Content-Disposition")
        val mimeType = headerIgnoreCase(response.headers, "Content-Type")
            ?.substringBefore(';')
            ?.trim()
            ?.ifEmpty { "application/octet-stream" }
            ?: "application/octet-stream"
        val guessed = URLUtil.guessFileName(url.ifEmpty { "https://download/file" }, contentDisposition, mimeType)
        val safeName = sanitizeDownloadName(guessed)

        val bodyStream = response.body
        if (bodyStream != null) {
            // Stream authenticated / in-flight Gecko WebResponse directly to Downloads (zero double-fetch).
            downloadIoExecutor.execute {
                val ok = PdfPrintSupport.writeStreamToDownloads(activityContext, bodyStream, safeName, mimeType)
                mainHandler.post {
                    if (ok) {
                        if (!incognito && isHttpUrl(url)) {
                            host.recordDownload(url, safeName)
                        }
                        callbacks.onDownloadStarted(url, safeName)
                        Toast.makeText(activityContext, "Downloaded $safeName", Toast.LENGTH_SHORT).show()
                    } else {
                        Toast.makeText(activityContext, "Download failed", Toast.LENGTH_SHORT).show()
                    }
                }
            }
            return
        }

        enqueueSystemDownload(url, safeName, mimeType)
    }

    private fun enqueueSystemDownload(url: String, safeName: String, mimeType: String? = null) {
        if (!isHttpUrl(url)) {
            Toast.makeText(activityContext, "Unsupported download link", Toast.LENGTH_SHORT).show()
            return
        }
        val enqueued = runCatching {
            val dm = activityContext.getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
            val req = DownloadManager.Request(Uri.parse(url))
                .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            if (!mimeType.isNullOrBlank()) {
                req.setMimeType(mimeType)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeName)
            } else {
                runCatching {
                    req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, safeName)
                }.onFailure {
                    req.setDestinationInExternalFilesDir(activityContext, Environment.DIRECTORY_DOWNLOADS, safeName)
                }
            }
            dm.enqueue(req)
            true
        }.getOrDefault(false)

        if (!enqueued) {
            Toast.makeText(activityContext, "Could not start download", Toast.LENGTH_SHORT).show()
            return
        }
        if (!incognito) {
            host.recordDownload(url, safeName)
        }
        callbacks.onDownloadStarted(url, safeName)
    }

    private fun showChromeContextSheet(link: String?, image: String?) {
        val labels = ArrayList<String>()
        val actions = ArrayList<() -> Unit>()

        if (!link.isNullOrEmpty()) {
            labels += "Open in new tab"
            actions += { callbacks.onNewTabRequested(link, incognito) }

            if (!incognito) {
                labels += "Open in Incognito tab"
                actions += { callbacks.onNewTabRequested(link, true) }
            }

            labels += "Copy link address"
            actions += {
                val cm = activityContext.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("url", link))
            }

            labels += "Share link"
            actions += {
                val send = Intent(Intent.ACTION_SEND)
                    .setType("text/plain")
                    .putExtra(Intent.EXTRA_TEXT, link)
                host.launchExternalIntent(Intent.createChooser(send, null))
            }
        }

        if (!image.isNullOrEmpty()) {
            labels += "Open image in new tab"
            actions += { callbacks.onNewTabRequested(image, incognito) }

            labels += "Download image"
            actions += {
                val name = sanitizeDownloadName(Uri.parse(image).lastPathSegment ?: "image.jpg")
                enqueueSystemDownload(image, name)
            }
        }

        if (labels.isEmpty()) return
        showManagedDialog(
            AlertDialog.Builder(activityContext)
                .setTitle(link ?: image)
                .setItems(labels.toTypedArray()) { _, which ->
                    actions.getOrNull(which)?.invoke()
                },
        )
    }

    private fun recoverSessionAfterProcessExit() {
        if (closed) return
        runCatching {
            if (!session.isOpen) {
                session.open(engine.runtime)
                geckoView.setSession(session)
            }
            if (currentUrl.isNotEmpty()) {
                session.loadUri(currentUrl)
            }
        }
    }

    private fun showManagedDialog(
        builder: AlertDialog.Builder,
        onSkipped: () -> Unit = {},
    ) {
        if (closed || !host.isActivityAlive) {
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

    private fun emitBlocked(uri: String) {
        val clean = unwrapViewSource(uri)
        if (!incognito) {
            host.recordBlockHit(clean)
        }
        callbacks.onTabStatePatch(
            TabStatePatch(
                tabId = tabId,
                url = uri,
                blockedUrl = clean,
                loading = false,
                progress = 100,
            ),
        )
    }

    override fun loadUrl(targetUrl: String) {
        if (closed) return
        val clean = targetUrl.trim()
        if (isNavigableUrl(clean) && host.isUrlBlocked(unwrapViewSource(clean))) {
            emitBlocked(clean)
            return
        }
        currentUrl = clean
        session.loadUri(clean)
    }

    override fun navAction(action: String) {
        if (closed) return
        when (action) {
            "back" -> if (canGoBackState) session.goBack()
            "forward" -> if (canGoForwardState) session.goForward()
            "reload" -> session.reload()
            "stop" -> {
                session.stop()
                swipeLayout.isRefreshing = false
            }
        }
    }

    override fun setActive(active: Boolean) {
        if (closed) return
        runCatching {
            session.setActive(active)
            engine.runtime.webExtensionController.setTabActive(session, active)
        }
    }

    override fun setDesktopMode(enabled: Boolean) {
        if (closed) return
        session.settings.userAgentMode = if (enabled) {
            GeckoSessionSettings.USER_AGENT_MODE_DESKTOP
        } else {
            GeckoSessionSettings.USER_AGENT_MODE_MOBILE
        }
        session.settings.viewportMode = if (enabled) {
            GeckoSessionSettings.VIEWPORT_MODE_DESKTOP
        } else {
            GeckoSessionSettings.VIEWPORT_MODE_MOBILE
        }
        session.reload(GeckoSession.LOAD_FLAGS_BYPASS_CACHE)
    }

    override fun updateSurfaceBackdrop(color: Int) {
        if (closed) return
        geckoView.coverUntilFirstPaint(color)
    }

    override fun find(query: String, forward: Boolean) {
        if (closed) return
        if (query.isEmpty()) {
            clearFind()
            return
        }
        lastFindQuery = query
        val flags = GeckoSession.FINDER_DISPLAY_HIGHLIGHT_ALL or
            if (forward) GeckoSession.FINDER_FIND_FORWARD else GeckoSession.FINDER_FIND_BACKWARDS
        session.finder.find(query, flags).accept(
            { res ->
                val active = if (res != null && res.total > 0) res.current.coerceAtLeast(1) else 0
                val total = res?.total?.coerceAtLeast(0) ?: 0
                mainHandler.post {
                    if (!closed) {
                        callbacks.onTabStatePatch(
                            TabStatePatch(
                                tabId = tabId,
                                findActiveMatch = active,
                                findTotalMatches = total,
                            ),
                        )
                    }
                }
            },
            { /* ignore cancelled finder queries */ },
        )
    }

    override fun clearFind() {
        if (closed) return
        lastFindQuery = ""
        runCatching { session.finder.clear() }
    }

    override fun printPage() {
        if (closed) return
        PdfPrintSupport.printSession(activityContext, session, currentTitle.ifEmpty { hostOf(currentUrl) })
    }

    override fun savePageAsPdf() {
        if (closed) return
        PdfPrintSupport.saveSessionPdfToDownloads(
            activityContext,
            session,
            currentTitle.ifEmpty { hostOf(currentUrl) },
        )
    }

    override fun exitFullScreen() {
        if (closed) return
        runCatching { session.exitFullScreen() }
    }

    private fun emitScrollPillHidden(hidden: Boolean) {
        if (scrollPillHidden == hidden) return
        scrollPillHidden = hidden
        callbacks.onScrollPillHiddenChanged(tabId, hidden)
    }

    private fun resetScrollPillState() {
        currentScrollY = 0
        scrollDownAccPx = 0
        scrollUpAccPx = 0
        emitScrollPillHidden(false)
    }

    override fun close() {
        if (closed) return
        closed = true
        removeExtListener?.invoke()
        removeExtListener = null
        mainHandler.removeCallbacksAndMessages(null)
        for (dlg in openDialogs.toList()) {
            runCatching { dlg.dismiss() }
        }
        openDialogs.clear()
        for (tmp in pendingPopupSessions.toList()) {
            runCatching { tmp.close() }
        }
        pendingPopupSessions.clear()
        (swipeLayout.parent as? ViewGroup)?.removeView(swipeLayout)
        runCatching { geckoView.releaseSession() }
        runCatching { session.close() }
    }

    companion object {
        private val HEX_COLOR_REGEX = Regex("^#[0-9a-fA-F]{6}$")
        private val downloadIoExecutor = Executors.newCachedThreadPool()

        private fun unwrapViewSource(uri: String): String =
            if (uri.startsWith("view-source:", ignoreCase = true)) uri.substring(12) else uri

        private fun isHttpUrl(uri: String): Boolean =
            uri.startsWith("http://", ignoreCase = true) ||
                uri.startsWith("https://", ignoreCase = true)

        private fun isNavigableUrl(uri: String): Boolean = isHttpUrl(unwrapViewSource(uri))

        private fun hostOf(rawUrl: String): String =
            runCatching { Uri.parse(unwrapViewSource(rawUrl)).host?.lowercase().orEmpty() }.getOrDefault("")

        private fun originOf(rawUrl: String?): String = runCatching {
            val u = Uri.parse(unwrapViewSource(rawUrl.orEmpty()))
            val s = u.scheme?.lowercase() ?: return ""
            val a = u.authority?.lowercase() ?: return ""
            "$s://$a"
        }.getOrDefault("")

        private fun headerIgnoreCase(headers: Map<String, String>?, name: String): String? =
            headers?.entries?.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value

        private fun sanitizeDownloadName(rawName: String): String =
            rawName
                .substringAfterLast('/')
                .substringAfterLast('\\')
                .replace(Regex("[\\x00-\\x1F\\\\/:*?\"<>|]+"), "_")
                .trim(' ', '.')
                .take(120)
                .ifEmpty { "download" }
    }
}
