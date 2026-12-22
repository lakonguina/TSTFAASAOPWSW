package com.tstfaasaopwsw

import android.content.Context
import android.os.Handler
import android.os.Looper
import org.json.JSONArray

/**
 * Automatic update from GitHub Releases, no USB. As Device Owner, [ApkInstaller] installs
 * silently. Queries `releases/latest`: if tag `vN` is newer than [BuildConfig.VERSION_CODE],
 * downloads the attached APK and installs it.
 */
object Updater {

    private const val PREF = "updater"
    private const val K_LAST = "lastCheck"
    private const val MIN_INTERVAL_MS = 6 * 3_600_000L // at most one auto check / 6 h

    /** Starts a throttled background check (<= once per 6 h); silent on network error. */
    fun checkInBackground(context: Context) {
        val app = context.applicationContext
        Thread { runCatching { check(app) } }.apply { isDaemon = true }.start()
    }

    /** Immediate user-triggered update check (bypasses the 6 h throttle and reports status). */
    fun checkNow(context: Context, onResult: (String) -> Unit) {
        val app = context.applicationContext
        val main = Handler(Looper.getMainLooper())
        Thread {
            val status = runCatching {
                val sp = app.getSharedPreferences(PREF, Context.MODE_PRIVATE)
                sp.edit().putLong(K_LAST, System.currentTimeMillis()).apply()
                val (code, url) = latestRelease()
                    ?: return@runCatching "Could not reach GitHub Releases"
                if (code <= BuildConfig.VERSION_CODE) {
                    "Up to date (v${BuildConfig.VERSION_NAME})"
                } else {
                    val apk = Downloads.toApk(app, url)
                        ?: return@runCatching "Failed to download v$code APK"
                    ApkInstaller.install(app, apk)
                    "Installing update v$code…"
                }
            }.getOrElse { "Update check failed" }
            main.post { onResult(status) }
        }.apply { isDaemon = true }.start()
    }

    private fun check(context: Context) {
        val sp = context.getSharedPreferences(PREF, Context.MODE_PRIVATE)
        val now = System.currentTimeMillis()
        if (now - sp.getLong(K_LAST, 0L) < MIN_INTERVAL_MS) return
        sp.edit().putLong(K_LAST, now).apply()

        val (code, url) = latestRelease() ?: return
        if (code <= BuildConfig.VERSION_CODE) return
        val apk = Downloads.toApk(context, url) ?: return
        ApkInstaller.install(context, apk)
    }

    /** (versionCode, APK url) of the newest Android release (`vN` with an `.apk`), or null. */
    private fun latestRelease(): Pair<Int, String>? {
        val body = Downloads.getText("https://api.github.com/repos/${Config.githubRepo}/releases?per_page=20")
            ?: return null
        val releases = JSONArray(body)
        var best: Pair<Int, String>? = null
        for (r in 0 until releases.length()) {
            val obj = releases.getJSONObject(r)
            if (obj.optBoolean("draft") || obj.optBoolean("prerelease")) continue
            val code = obj.optString("tag_name").removePrefix("v").toIntOrNull() ?: continue
            if (best != null && code <= best.first) continue
            val assets = obj.optJSONArray("assets") ?: continue
            for (i in 0 until assets.length()) {
                val a = assets.getJSONObject(i)
                if (a.optString("name").endsWith(".apk")) {
                    val url = a.optString("browser_download_url")
                    if (url.isNotEmpty()) best = code to url
                    break
                }
            }
        }
        return best
    }
}
