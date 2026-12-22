package com.tstfaasaopwsw

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.setValue
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature

/**
 * Injects the shared Rust `document_start` cosmetic CSS/JS script into Android's
 * built-in Chromium [WebView] before first paint via [WebViewCompat.addDocumentStartJavaScript].
 */
object ElementHider {
    /** Increments whenever cosmetic rule toggles change so live tabs re-attach their script. */
    var revision by mutableLongStateOf(0L)
        private set

    fun scriptFor(store: Store): String =
        runCatching { store.core.cosmeticScript() }.getOrDefault("")

    fun sync(store: Store, onComplete: (() -> Unit)? = null) {
        revision++
        onComplete?.invoke()
    }

    @SuppressLint("RequiresFeature")
    fun attachDocumentStart(
        webView: WebView,
        script: String,
        previous: ScriptHandler?,
    ): ScriptHandler? {
        runCatching { previous?.remove() }
        if (script.isEmpty()) return null
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            return runCatching {
                WebViewCompat.addDocumentStartJavaScript(webView, script, setOf("*"))
            }.getOrNull()
        }
        return null
    }
}
