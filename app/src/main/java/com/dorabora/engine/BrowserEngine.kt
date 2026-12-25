package com.dorabora.engine

import android.content.Intent
import android.net.Uri
import android.view.View
import org.mozilla.geckoview.WebRequestError

/**
 * Engine-agnostic browser abstraction decoupling [com.dorabora.BrowserActivity] and the shared
 * `@dorabora/ui` Chrome Material 3 controller from the underlying web rendering engine.
 */
interface BrowserEngine {
    /** Pre-initializes the rendering runtime and built-in WebExtension bridge. */
    fun warmUp()

    /** Updates the engine's preferred `prefers-color-scheme` (`"dark"`, `"light"`, or `"system"`). */
    fun setPreferredColorScheme(isDark: Boolean?)

    /** Broadcasts active `dorabora_core` cosmetic feed-hiding rules to all open tabs via WebExtension storage. */
    fun syncCosmetics(enabledElements: List<String>, remoteCosmetics: Boolean)

    /** Creates an isolated tab session (standard or private/incognito). */
    fun createTabSession(
        config: TabSessionConfig,
        hostAccess: BrowserHostAccess,
        callbacks: TabSessionCallbacks,
    ): EngineTabSession

    /** Clears cookies, DOM storage, and caches for a single host or origin. */
    fun clearSiteData(rawUrl: String)

    /** Clears ephemeral session cookies/caches after all private tabs close. */
    fun clearPrivateBrowsingData()
}

/** Immutable configuration for a newly created [EngineTabSession]. */
data class TabSessionConfig(
    val tabId: String,
    val incognito: Boolean,
    val initialBackdropColor: Int,
)

/** Host services exposed by the Android Activity to an [EngineTabSession] without tight coupling. */
interface BrowserHostAccess {
    val isActivityAlive: Boolean
    fun isUrlBlocked(url: String): Boolean
    fun recordBlockHit(url: String)
    fun recordHistory(url: String, title: String)
    fun recordDownload(url: String, fileName: String)
    fun recordIncognitoOrigin(origin: String)
    fun isInsecureHostAllowed(host: String): Boolean
    fun effectiveSitePermission(origin: String, permission: String): String
    fun rememberSitePermission(origin: String, permission: String, decision: String)
    fun ensureAndroidPermissions(permissions: Array<String>, onResult: (Boolean) -> Unit)
    fun launchFilePicker(intent: Intent, onResult: (Array<Uri>?) -> Unit): Boolean
    fun launchExternalIntent(intent: Intent): Boolean
}

/** Strongly-typed lifecycle and UI events emitted by an [EngineTabSession]. */
interface TabSessionCallbacks {
    fun onTabStatePatch(patch: TabStatePatch)
    fun onNewTabRequested(url: String, incognito: Boolean = false)
    fun onDownloadStarted(url: String, fileName: String)
    fun onFullscreenChanged(fullscreen: Boolean)
    fun onBottomColorChanged(tabId: String, color: Int)
    fun onScrollPillHiddenChanged(tabId: String, hidden: Boolean)
    fun onCloseTabRequested(tabId: String)
}

/** Partial state update mapped onto `@dorabora/ui`'s `NativeTabEvent` contract. */
data class TabStatePatch(
    val tabId: String,
    val url: String? = null,
    val title: String? = null,
    val loading: Boolean? = null,
    val progress: Int? = null,
    val canGoBack: Boolean? = null,
    val canGoForward: Boolean? = null,
    val blockedUrl: String? = null,
    val clearBlockedUrl: Boolean = false,
    val networkError: String? = null,
    val clearNetworkError: Boolean = false,
    val sslErrorHost: String? = null,
    val clearSslErrorHost: Boolean = false,
    val audible: Boolean? = null,
    val findActiveMatch: Int? = null,
    val findTotalMatches: Int? = null,
)

/** Controls a single live browser tab view and its underlying engine session. */
interface EngineTabSession {
    val tabId: String
    val incognito: Boolean
    val containerView: View
    val bottomBarColor: Int?

    fun loadUrl(targetUrl: String)
    fun navAction(action: String)
    fun setActive(active: Boolean)
    fun setDesktopMode(enabled: Boolean)
    fun updateSurfaceBackdrop(color: Int)
    fun find(query: String, forward: Boolean)
    fun clearFind()
    fun printPage()
    fun savePageAsPdf()
    fun exitFullScreen()
    fun close()
}

/**
 * Translates Gecko [WebRequestError] codes into authentic Chromium `NET::ERR_*` identifiers
 * so interstitials match Google Chrome on PC and Android with zero Firefox/Gecko leakage.
 */
internal object ChromeErrorMapper {
    fun isCertificateError(error: WebRequestError): Boolean =
        error.category == WebRequestError.ERROR_CATEGORY_SECURITY ||
            error.code == WebRequestError.ERROR_SECURITY_SSL ||
            error.code == WebRequestError.ERROR_SECURITY_BAD_CERT ||
            error.code == WebRequestError.ERROR_BAD_HSTS_CERT

    fun toChromeErrorCode(error: WebRequestError): String = when (error.code) {
        WebRequestError.ERROR_UNKNOWN_HOST -> "ERR_NAME_NOT_RESOLVED"
        WebRequestError.ERROR_CONNECTION_REFUSED -> "ERR_CONNECTION_REFUSED"
        WebRequestError.ERROR_NET_TIMEOUT -> "ERR_CONNECTION_TIMED_OUT"
        WebRequestError.ERROR_OFFLINE -> "ERR_INTERNET_DISCONNECTED"
        WebRequestError.ERROR_NET_RESET -> "ERR_CONNECTION_RESET"
        WebRequestError.ERROR_NET_INTERRUPT -> "ERR_NETWORK_CHANGED"
        WebRequestError.ERROR_REDIRECT_LOOP -> "ERR_TOO_MANY_REDIRECTS"
        WebRequestError.ERROR_PORT_BLOCKED -> "ERR_UNSAFE_PORT"
        WebRequestError.ERROR_PROXY_CONNECTION_REFUSED,
        WebRequestError.ERROR_UNKNOWN_PROXY_HOST,
        -> "ERR_PROXY_CONNECTION_FAILED"
        WebRequestError.ERROR_INVALID_CONTENT_ENCODING -> "ERR_CONTENT_DECODING_FAILED"
        WebRequestError.ERROR_CORRUPTED_CONTENT -> "ERR_INVALID_RESPONSE"
        WebRequestError.ERROR_UNSAFE_CONTENT_TYPE -> "ERR_UNSAFE_REDIRECT"
        WebRequestError.ERROR_MALFORMED_URI -> "ERR_INVALID_URL"
        WebRequestError.ERROR_UNKNOWN_PROTOCOL -> "ERR_UNKNOWN_URL_SCHEME"
        WebRequestError.ERROR_CONTENT_CRASHED -> "ERR_RENDERER_CRASHED"
        else -> "ERR_CONNECTION_FAILED"
    }
}
