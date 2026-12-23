package com.tstfaasaopwsw

import android.content.Context
import android.content.pm.PackageInstaller
import android.os.Handler
import android.os.Looper
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.json.JSONArray

/**
 * Automatic update from GitHub Releases, no USB. As Device Owner, [ApkInstaller] installs
 * silently. Queries recent releases: if tag `vN` is newer than [BuildConfig.VERSION_CODE],
 * downloads the attached APK, streams progress to the UI, and awaits [UpdateReceiver].
 */
object Updater {

    private const val PREF = "updater"
    private const val K_LAST = "lastCheck"
    private const val MIN_INTERVAL_MS = 6 * 3_600_000L // at most one auto check / 6 h
    private val updateInFlight = AtomicBoolean(false)

    /** Starts a throttled background check (<= once per 6 h); serialized against concurrent runs. */
    fun checkInBackground(context: Context) {
        val app = context.applicationContext
        if (!updateInFlight.compareAndSet(false, true)) return
        Thread {
            try {
                runCatching { check(app) }.onFailure {
                    FirebaseCloud.recordNonFatal(app, it, "updater_bg")
                }
            } finally {
                updateInFlight.set(false)
            }
        }.apply { isDaemon = true }.start()
    }

    /** Immediate user-triggered update check with live download & PackageInstaller feedback. */
    fun checkNow(context: Context, onResult: (String) -> Unit) {
        val app = context.applicationContext
        val main = Handler(Looper.getMainLooper())
        val emit = { msg: String -> main.post { onResult(msg) } }
        if (!updateInFlight.compareAndSet(false, true)) {
            emit("Update check already in progress…")
            return
        }

        Thread {
            val finalStatus = try {
                runCatching {
                    val sp = app.getSharedPreferences(PREF, Context.MODE_PRIVATE)
                    sp.edit().putLong(K_LAST, System.currentTimeMillis()).apply()
                    val (code, url) = latestRelease()
                        ?: return@runCatching "Could not reach GitHub Releases"
                    if (code <= BuildConfig.VERSION_CODE) {
                        return@runCatching "Up to date (v${BuildConfig.VERSION_NAME})"
                    }

                    emit("Downloading update v$code…")
                    val apk = Downloads.toApk(app, url)
                        ?: return@runCatching "Failed to download v$code APK"

                    emit("Installing update v$code (~5s)…")
                    val latch = CountDownLatch(1)
                    var installCode = -1
                    var installDetail: String? = null
                    UpdateReceiver.setListener { st, detail ->
                        installCode = st
                        installDetail = detail
                        latch.countDown()
                    }
                    try {
                        ApkInstaller.install(app, apk)
                        val completed = latch.await(25, TimeUnit.SECONDS)
                        if (!completed) {
                            "Update v$code handed to Android installer…"
                        } else {
                            when (installCode) {
                                PackageInstaller.STATUS_SUCCESS ->
                                    "Update v$code installed — restarting…"
                                PackageInstaller.STATUS_PENDING_USER_ACTION ->
                                    "Confirm update v$code in Android prompt…"
                                PackageInstaller.STATUS_FAILURE_INCOMPATIBLE ->
                                    "Install failed: APK signature mismatch with installed app"
                                else ->
                                    "Install failed: ${installDetail ?: "code $installCode"}"
                            }
                        }
                    } finally {
                        UpdateReceiver.setListener(null)
                    }
                }.getOrElse { err ->
                    FirebaseCloud.recordNonFatal(app, err, "updater_manual")
                    "Update check failed: ${err.message ?: "unknown error"}"
                }
            } finally {
                updateInFlight.set(false)
            }
            emit(finalStatus)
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
