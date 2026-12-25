package com.dorabora.engine

import android.content.Context
import android.content.Intent
import android.net.Uri

/**
 * Security boundary for non-HTTP(S) external navigation schemes (`mailto:`, `tel:`, `intent://`).
 *
 * Defends against Android Intent Redirection / arbitrary internal Component launch vulnerabilities:
 * - Never allows targeting Dorabora's own package or explicit internal components.
 * - Forces `CATEGORY_BROWSABLE`, clears `component` and `selector`, and strips grant-URI flags.
 * - Validates `S.browser_fallback_url` strictly as `http://` or `https://`.
 */
internal object SafeExternalIntents {

    private val SAFE_DIRECT_SCHEMES = setOf("mailto", "tel", "sms", "geo", "market")

    sealed interface Resolution {
        data class LaunchExternal(val intent: Intent) : Resolution
        data class FallbackHttpUrl(val url: String) : Resolution
        data object Blocked : Resolution
    }

    fun resolve(context: Context, rawUri: String): Resolution {
        val trimmed = rawUri.trim()
        val scheme = Uri.parse(trimmed).scheme?.lowercase() ?: return Resolution.Blocked

        if (scheme in SAFE_DIRECT_SCHEMES) {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(trimmed)).apply {
                addCategory(Intent.CATEGORY_BROWSABLE)
                component = null
                selector = null
                sanitizeFlags(this)
            }
            return Resolution.LaunchExternal(intent)
        }

        if (scheme == "intent") {
            val parsed = runCatching {
                Intent.parseUri(trimmed, Intent.URI_INTENT_SCHEME)
            }.getOrNull() ?: return Resolution.Blocked

            val fallback = parsed.getStringExtra("browser_fallback_url")?.trim().orEmpty()
            parsed.removeExtra("browser_fallback_url")

            // Forbid self-targeting or explicit component targeting (Intent Redirection defense).
            if (parsed.`package` == context.packageName || parsed.component?.packageName == context.packageName) {
                return validHttpFallback(fallback)
            }
            parsed.addCategory(Intent.CATEGORY_BROWSABLE)
            parsed.component = null
            parsed.selector = null
            sanitizeFlags(parsed)

            val canResolve = runCatching {
                context.packageManager.resolveActivity(parsed, 0) != null
            }.getOrDefault(false)
            if (canResolve) {
                return Resolution.LaunchExternal(parsed)
            }
            return validHttpFallback(fallback)
        }

        return Resolution.Blocked
    }

    private fun validHttpFallback(url: String): Resolution =
        if (url.startsWith("https://", ignoreCase = true) || url.startsWith("http://", ignoreCase = true)) {
            Resolution.FallbackHttpUrl(url)
        } else {
            Resolution.Blocked
        }

    private fun sanitizeFlags(intent: Intent) {
        val dangerousMask =
            Intent.FLAG_GRANT_READ_URI_PERMISSION or
                Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION or
                Intent.FLAG_GRANT_PREFIX_URI_PERMISSION
        intent.flags = (intent.flags and dangerousMask.inv()) or Intent.FLAG_ACTIVITY_NEW_TASK
    }
}
