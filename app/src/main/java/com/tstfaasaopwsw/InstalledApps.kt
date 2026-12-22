package com.tstfaasaopwsw

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import androidx.webkit.WebViewCompat
import org.json.JSONArray
import org.json.JSONObject

/**
 * Discovers launchable Android applications (plus currently frozen/blocked packages so they
 * remain visible for unblocking), excluding ourselves and the system Chromium WebView provider.
 */
internal object InstalledApps {

    fun toJson(context: Context): String {
        val pm = context.packageManager
        val store = Store.get(context)
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val launchable = pm.queryIntentActivities(launcher, 0)
            .map { it.activityInfo.packageName }
            .toSet()

        val protectedPkgs = setOfNotNull(
            context.packageName,
            runCatching { WebViewCompat.getCurrentWebViewPackage(context)?.packageName }.getOrNull(),
            "com.google.android.webview",
            "com.android.webview",
        )

        val candidates = (launchable + store.blocked) - protectedPkgs
        val rows = candidates.mapNotNull { pkg ->
            runCatching {
                val ai = pm.getApplicationInfo(pkg, PackageManager.MATCH_UNINSTALLED_PACKAGES)
                val label = pm.getApplicationLabel(ai).toString().ifBlank { pkg }
                pkg to label
            }.getOrNull()
        }.sortedBy { (_, label) -> label.lowercase() }

        val array = JSONArray()
        for ((pkg, label) in rows) {
            array.put(
                JSONObject()
                    .put("app_id", pkg)
                    .put("label", label)
                    .put("icon_url", "https://appassets.androidplatform.net/app-icon/$pkg"),
            )
        }
        return array.toString()
    }
}
