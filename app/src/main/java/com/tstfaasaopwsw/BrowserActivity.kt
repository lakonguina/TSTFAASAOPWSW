package com.tstfaasaopwsw

import android.content.Intent
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier

/**
 * Embedded Chromium browser (Android [android.webkit.WebView]), enforced as the default browser.
 * Consults [Store] on every navigation + SPA route transition and injects `document_start`
 * cosmetic CSS/JS rules from the shared Rust core (see [BrowserTab] and [ElementHider]).
 */
class BrowserActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge() // web content runs full-bleed under the status/nav bars
        Updater.checkInBackground(this) // auto-update from GitHub (throttled)
        ImportedLists.seedBuiltins(this) // ship-with Nitter blocklist, imported once
        val store = Store.get(this)
        ElementHider.sync(store)
        val start = intent?.dataString?.takeIf { it.isNotBlank() }
        setContent {
            ForcelistTheme {
                Surface(Modifier.fillMaxSize()) {
                    Browser(
                        store = store,
                        start = start,
                        onSettings = { startActivity(Intent(this, MainActivity::class.java)) },
                        onExit = { finish() },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        recreate() // new VIEW intent: reloads the browser on this URL
    }

    companion object {
        const val HOME = "https://www.google.com"

        /** Address bar: URL as-is, otherwise completed, otherwise a search. */
        fun normalize(input: String): String {
            val s = input.trim()
            return when {
                s.contains("://") || s.startsWith("about:") -> s
                s.contains('.') && !s.contains(' ') -> "https://$s"
                else -> "https://www.google.com/search?q=" + Uri.encode(s)
            }
        }
    }
}
