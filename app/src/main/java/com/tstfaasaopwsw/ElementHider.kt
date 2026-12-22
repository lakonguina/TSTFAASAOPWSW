package com.tstfaasaopwsw

import android.annotation.SuppressLint
import android.webkit.WebView
import androidx.webkit.ScriptHandler
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.CopyOnWriteArrayList

/**
 * Injects the shared Rust `document_start` cosmetic CSS/JS script into Android's
 * built-in Chromium [WebView] before first paint via [WebViewCompat.addDocumentStartJavaScript].
 */
object ElementHider {
    private val listeners = CopyOnWriteArrayList<() -> Unit>()

    fun addListener(listener: () -> Unit) {
        listeners.add(listener)
    }

    fun removeListener(listener: () -> Unit) {
        listeners.remove(listener)
    }

    fun scriptFor(store: Store): String =
        runCatching { store.core.cosmeticScript() }.getOrDefault("")

    fun sync(store: Store, onComplete: (() -> Unit)? = null) {
        for (listener in listeners) {
            runCatching { listener() }
        }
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
