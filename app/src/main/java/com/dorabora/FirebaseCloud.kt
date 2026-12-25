package com.dorabora

import android.app.Activity
import android.app.role.RoleManager
import android.app.usage.UsageEvents
import android.app.usage.UsageStatsManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.CancellationSignal
import android.os.PowerManager
import android.provider.Settings
import androidx.core.content.ContextCompat
import androidx.credentials.CredentialManager
import androidx.credentials.CredentialManagerCallback
import androidx.credentials.CustomCredential
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetCredentialResponse
import androidx.credentials.exceptions.GetCredentialCancellationException
import androidx.credentials.exceptions.GetCredentialException
import androidx.credentials.exceptions.NoCredentialException
import com.google.android.libraries.identity.googleid.GetSignInWithGoogleOption
import com.google.android.libraries.identity.googleid.GoogleIdTokenCredential
import com.google.firebase.FirebaseApp
import com.google.firebase.auth.FirebaseAuth
import com.google.firebase.auth.GoogleAuthProvider
import com.dorabora.core.FfiTelemetryTracker
import com.dorabora.core.ruleChangeEventFromRpcJson
import io.sentry.ITransaction
import io.sentry.Sentry
import io.sentry.android.core.SentryAndroid
import io.sentry.protocol.User
import java.io.EOFException
import java.io.File
import java.io.InterruptedIOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URL
import java.net.UnknownHostException
import java.security.MessageDigest
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

/**
 * Android Sentry observability (Kotlin + ANR + NDK Rust crashes + cold-start perf),
 * Firebase Auth, and shared-Rust (`FfiTelemetryTracker`) cross-device activity sync.
 *
 * Gracefully degrades to a no-op if `google-services.json` or `SENTRY_DSN` is absent.
 */
object FirebaseCloud {

    private const val PREFS_NAME = "dorabora_cloud_prefs"
    private const val DEFAULT_API_URL = "https://europe-west1-dorabora.cloudfunctions.net/api"
    private const val WEB_CLIENT_ID = "140656858261-n8qj2miu7pf2stln1eg3v5lvsu6dqck1.apps.googleusercontent.com"
    private const val REQUIRED_TERMS_VERSION = "2026-12-23"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_API_URL = "api_url"
    private const val KEY_TELEMETRY_ENABLED = "telemetry_enabled"
    private const val KEY_CAPTURE_TITLES = "capture_titles"
    private const val KEY_EXCLUDED_DOMAINS = "excluded_domains"
    private const val KEY_TERMS_ACCEPTED_VERSION = "terms_accepted_version"
    private const val KEY_LAST_SYNC_MS = "last_sync_ms"
    private const val KEY_LAST_USAGE_SWEEP_MS = "last_usage_sweep_ms"
    private const val KEY_OPEN_USAGE_PKG = "open_usage_pkg"
    private const val KEY_OPEN_USAGE_START_MS = "open_usage_start_ms"

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val syncLock = Any()
    @Volatile private var tracker: FfiTelemetryTracker? = null
    @Volatile private var coldStartTx: ITransaction? = null
    @Volatile private var lastSyncError: String? = null

    private class HttpStatusException(val code: Int, val body: String) :
        IllegalStateException("HTTP $code: $body")

    private fun isTransientNetworkError(t: Throwable): Boolean {
        var cur: Throwable? = t
        while (cur != null) {
            if (
                cur is UnknownHostException ||
                cur is SocketTimeoutException ||
                cur is ConnectException ||
                cur is NoRouteToHostException ||
                cur is SocketException ||
                cur is InterruptedIOException ||
                cur is EOFException
            ) {
                return true
            }
            cur = cur.cause
        }
        return false
    }

    private fun isAllowedApiUrl(raw: String): Boolean {
        if (raw.isEmpty()) return true
        val parsed = runCatching { URL(raw) }.getOrNull() ?: return false
        return parsed.protocol.equals("https", ignoreCase = true) && parsed.host.isNotBlank()
    }

    fun isFirebaseReady(context: Context): Boolean =
        runCatching { FirebaseApp.getApps(context.applicationContext).isNotEmpty() }
            .getOrDefault(false)

    fun initObservability(context: Context) {
        val appCtx = context.applicationContext
        val dsn = BuildConfig.SENTRY_DSN.trim()
        if (dsn.isNotEmpty() && !Sentry.isEnabled()) {
            runCatching {
                SentryAndroid.init(appCtx) { options ->
                    options.dsn = dsn
                    options.release = "dorabora-android@${BuildConfig.VERSION_NAME}"
                    options.environment = if (BuildConfig.DEBUG) "dev" else "production"
                    options.tracesSampleRate = if (BuildConfig.DEBUG) 1.0 else 0.1
                    options.isAnrEnabled = true
                    options.isEnableNdk = true
                    options.isAttachStacktrace = true
                    options.setTag("platform", "android")
                }
                val uid = if (isFirebaseReady(appCtx)) {
                    runCatching { FirebaseAuth.getInstance().currentUser?.uid }.getOrNull()
                } else {
                    null
                }
                if (!uid.isNullOrBlank()) {
                    Sentry.setUser(User().apply { id = uid })
                }
                coldStartTx = Sentry.startTransaction("browser_cold_start", "app.start")
            }
        }
        ensureTracker(appCtx)
    }

    fun markUiReady() {
        runCatching {
            coldStartTx?.finish()
            coldStartTx = null
        }
    }

    fun recordNonFatal(context: Context, throwable: Throwable, tag: String = "") {
        if (!Sentry.isEnabled()) return
        runCatching {
            Sentry.withScope { scope ->
                if (tag.isNotBlank()) scope.setTag("area", tag)
                scope.setTag("device_id", deviceId(context))
                Sentry.captureException(throwable)
            }
        }
    }

    private fun prefs(context: Context) =
        context.applicationContext.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    private fun resolvedApiUrl(context: Context): String {
        val saved = prefs(context).getString(KEY_API_URL, null)?.trim().orEmpty()
        val chosen = if (saved.isNotEmpty() && isAllowedApiUrl(saved)) saved else DEFAULT_API_URL
        return chosen.trimEnd('/')
    }

    private fun deviceId(context: Context): String {
        val p = prefs(context)
        val existing = p.getString(KEY_DEVICE_ID, null)
        if (!existing.isNullOrBlank()) return existing
        val model = Build.MODEL.lowercase().replace(Regex("[^a-z0-9]"), "").take(16)
        val created = "android-${model.ifEmpty { "device" }}-${UUID.randomUUID().toString().take(8)}"
        p.edit().putString(KEY_DEVICE_ID, created).apply()
        return created
    }

    private fun ensureTracker(context: Context): FfiTelemetryTracker? {
        tracker?.let { return it }
        return synchronized(this) {
            tracker ?: runCatching {
                val queuePath = File(context.applicationContext.filesDir, "telemetry_queue.json").absolutePath
                val created = FfiTelemetryTracker.open(deviceId(context), queuePath)
                pushConfigToTracker(context, created)
                tracker = created
                created
            }.getOrNull()
        }
    }

    private fun isTermsAccepted(context: Context): Boolean =
        prefs(context).getString(KEY_TERMS_ACCEPTED_VERSION, null) == REQUIRED_TERMS_VERSION

    private fun pushConfigToTracker(context: Context, target: FfiTelemetryTracker) {
        val signedIn = isFirebaseReady(context) &&
            runCatching { FirebaseAuth.getInstance().currentUser != null }.getOrDefault(false)
        val enabled = signedIn && isTermsAccepted(context)
        val cfg = JSONObject()
            .put("enabled", enabled)
            .put("capturePageTitles", true)
            .put("excludedDomains", JSONArray())
            .toString()
        runCatching { target.setConfigJson(cfg) }
    }

    private fun parseExcluded(raw: String?): List<String> = runCatching {
        val arr = JSONArray(raw ?: "[]")
        List(arr.length()) { arr.optString(it).trim().lowercase() }.filter { it.isNotEmpty() }
    }.getOrDefault(emptyList())

    fun isDefaultBrowser(context: Context): Boolean = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val rm = context.getSystemService(RoleManager::class.java)
            rm?.isRoleHeld(RoleManager.ROLE_BROWSER) == true
        } else {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com"))
            val resolved = context.packageManager.resolveActivity(intent, 0)
            resolved?.activityInfo?.packageName == context.packageName
        }
    }.getOrDefault(false)

    fun openUsageAccessSettings(activity: Activity) {
        val pkgIntent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).apply {
            data = Uri.parse("package:${activity.packageName}")
        }
        runCatching { activity.startActivity(pkgIntent) }.onFailure {
            runCatching { activity.startActivity(Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS)) }
        }
    }

    fun openNotificationAccessSettings(activity: Activity) {
        runCatching {
            activity.startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }
    }

    fun requestDefaultBrowser(activity: Activity) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val rm = activity.getSystemService(RoleManager::class.java)
            if (rm != null && rm.isRoleAvailable(RoleManager.ROLE_BROWSER) && !rm.isRoleHeld(RoleManager.ROLE_BROWSER)) {
                runCatching {
                    @Suppress("DEPRECATION")
                    activity.startActivityForResult(rm.createRequestRoleIntent(RoleManager.ROLE_BROWSER), 9042)
                    return
                }
            }
        }
        runCatching { activity.startActivity(Intent(Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS)) }
    }

    fun getStatusJson(context: Context): String {
        val appCtx = context.applicationContext
        val p = prefs(appCtx)
        val user = if (isFirebaseReady(appCtx)) {
            runCatching { FirebaseAuth.getInstance().currentUser }.getOrNull()
        } else {
            null
        }
        val queued = ensureTracker(appCtx)?.let { runCatching { it.queuedCount().toInt() }.getOrDefault(0) } ?: 0
        val lastSync = p.getLong(KEY_LAST_SYNC_MS, 0L)
        return JSONObject()
            .put("signedIn", user != null)
            .put("uid", user?.uid ?: JSONObject.NULL)
            .put("email", user?.email ?: JSONObject.NULL)
            .put("deviceId", deviceId(appCtx))
            .put("apiUrl", resolvedApiUrl(appCtx))
            .put("telemetryEnabled", p.getBoolean(KEY_TELEMETRY_ENABLED, false))
            .put("capturePageTitles", p.getBoolean(KEY_CAPTURE_TITLES, true))
            .put("excludedDomains", JSONArray(parseExcluded(p.getString(KEY_EXCLUDED_DOMAINS, "[]"))))
            .put("queuedEvents", queued)
            .put("lastSyncMs", if (lastSync > 0L) lastSync else JSONObject.NULL)
            .put("lastSyncError", lastSyncError ?: JSONObject.NULL)
            .put("usageAccessGranted", AppUsage.hasPermission(appCtx))
            .put("notificationAccessGranted", DoraboraNotificationListener.isEnabled(appCtx))
            .put("locationGranted", DeviceContext.hasLocationPermission(appCtx))
            .put("desktopFocusGranted", true)
            .put("desktopFocusNeedsRelogin", false)
            .put("termsAcceptedVersion", p.getString(KEY_TERMS_ACCEPTED_VERSION, null) ?: JSONObject.NULL)
            .put("requiredTermsVersion", REQUIRED_TERMS_VERSION)
            .put("isDefaultBrowser", isDefaultBrowser(appCtx))
            .toString()
    }

    fun acceptTerms(context: Context, version: String): String {
        val appCtx = context.applicationContext
        val cleanVersion = version.trim().ifEmpty { REQUIRED_TERMS_VERSION }
        prefs(appCtx).edit()
            .putString(KEY_TERMS_ACCEPTED_VERSION, cleanVersion)
            .putBoolean(KEY_TELEMETRY_ENABLED, true)
            .apply()
        ensureTracker(appCtx)?.let { pushConfigToTracker(appCtx, it) }
        ioExecutor.execute { pushProfilePrefs(appCtx) }
        return getStatusJson(appCtx)
    }

    fun signInWithGoogle(
        activity: Activity,
        onStatusUpdated: ((String) -> Unit)? = null,
        onDone: (String, String?) -> Unit,
    ) {
        if (!isFirebaseReady(activity)) {
            onDone(getStatusJson(activity), "Firebase not configured in this build")
            return
        }
        val webClientId = runCatching {
            val resId = activity.resources.getIdentifier(
                "default_web_client_id",
                "string",
                activity.packageName,
            )
            if (resId != 0) activity.getString(resId).trim() else ""
        }.getOrDefault("").ifEmpty { WEB_CLIENT_ID }

        val signInOption = GetSignInWithGoogleOption.Builder(webClientId).build()
        val request = GetCredentialRequest.Builder()
            .addCredentialOption(signInOption)
            .build()
        val credentialManager = CredentialManager.create(activity)
        credentialManager.getCredentialAsync(
            context = activity,
            request = request,
            cancellationSignal = CancellationSignal(),
            executor = ContextCompat.getMainExecutor(activity),
            callback = object : CredentialManagerCallback<GetCredentialResponse, GetCredentialException> {
                override fun onResult(result: GetCredentialResponse) {
                    val cred = result.credential
                    if (cred is CustomCredential &&
                        cred.type == GoogleIdTokenCredential.TYPE_GOOGLE_ID_TOKEN_CREDENTIAL
                    ) {
                        val idToken = runCatching {
                            GoogleIdTokenCredential.createFrom(cred.data).idToken
                        }.getOrNull()
                        if (idToken.isNullOrBlank()) {
                            onDone(getStatusJson(activity), "Missing Google ID token")
                            return
                        }
                        FirebaseAuth.getInstance()
                            .signInWithCredential(GoogleAuthProvider.getCredential(idToken, null))
                            .addOnCompleteListener { task ->
                                if (task.isSuccessful) {
                                    onSignedIn(activity, onStatusUpdated)
                                    onDone(getStatusJson(activity), null)
                                } else {
                                    task.exception?.let { recordNonFatal(activity, it, "google_sign_in") }
                                    onDone(
                                        getStatusJson(activity),
                                        task.exception?.localizedMessage ?: "Firebase Google Sign-In failed",
                                    )
                                }
                            }
                    } else {
                        onDone(getStatusJson(activity), "Unexpected credential type")
                    }
                }

                override fun onError(e: GetCredentialException) {
                    if (e !is GetCredentialCancellationException) {
                        recordNonFatal(activity, e, "google_sign_in")
                    }
                    val msg = when (e) {
                        is GetCredentialCancellationException -> "Google Sign-In cancelled"
                        is NoCredentialException ->
                            "No Google account available on this device. Add a Google account in Android Settings."
                        else -> e.errorMessage?.toString()
                            ?: e.localizedMessage
                            ?: "Google Sign-In failed"
                    }
                    onDone(getStatusJson(activity), msg)
                }
            },
        )
    }

    fun signOut(context: Context): String {
        val appCtx = context.applicationContext
        ensureTracker(appCtx)?.let { t ->
            runCatching {
                t.flushAll()
                // Drain buffered events so a different account signing in next never receives them.
                repeat(20) {
                    val raw = t.peekBatchJson(500u)
                    val arr = JSONArray(raw)
                    if (arr.length() == 0) return@repeat
                    val ids = List(arr.length()) { arr.getJSONObject(it).optString("eventId") }
                    t.ackEvents(ids)
                }
            }
        }
        prefs(appCtx).edit()
            .remove(KEY_LAST_USAGE_SWEEP_MS)
            .remove(KEY_OPEN_USAGE_PKG)
            .remove(KEY_OPEN_USAGE_START_MS)
            .apply()
        if (isFirebaseReady(appCtx)) {
            runCatching { FirebaseAuth.getInstance().signOut() }
        }
        if (Sentry.isEnabled()) {
            runCatching { Sentry.setUser(null) }
        }
        lastSyncError = null
        ensureTracker(appCtx)?.let { pushConfigToTracker(appCtx, it) }
        return getStatusJson(appCtx)
    }

    private fun onSignedIn(context: Context, onStatusUpdated: ((String) -> Unit)? = null) {
        val appCtx = context.applicationContext
        prefs(appCtx).edit().putBoolean(KEY_TELEMETRY_ENABLED, true).apply()
        runCatching {
            val uid = FirebaseAuth.getInstance().currentUser?.uid
            if (Sentry.isEnabled() && !uid.isNullOrBlank()) {
                Sentry.setUser(User().apply { id = uid })
            }
        }
        ensureTracker(appCtx)?.let { pushConfigToTracker(appCtx, it) }
        ioExecutor.execute { registerDeviceSync(appCtx, onStatusUpdated) }
    }

    fun updatePrefs(
        context: Context,
        apiUrl: String?,
        telemetryEnabled: Boolean?,
        capturePageTitles: Boolean?,
        excludedDomainsJson: String?,
    ): String {
        val appCtx = context.applicationContext
        val ed = prefs(appCtx).edit()
        if (apiUrl != null) {
            val clean = apiUrl.trim().trimEnd('/')
            if (isAllowedApiUrl(clean)) {
                ed.putString(KEY_API_URL, clean)
            }
        }
        if (telemetryEnabled != null) ed.putBoolean(KEY_TELEMETRY_ENABLED, telemetryEnabled)
        if (capturePageTitles != null) ed.putBoolean(KEY_CAPTURE_TITLES, capturePageTitles)
        if (excludedDomainsJson != null) ed.putString(KEY_EXCLUDED_DOMAINS, excludedDomainsJson)
        ed.apply()
        ensureTracker(appCtx)?.let { pushConfigToTracker(appCtx, it) }
        ioExecutor.execute { pushProfilePrefs(appCtx) }
        return getStatusJson(appCtx)
    }

    data class TabSampleInfo(
        val url: String,
        val title: String,
        val incognito: Boolean,
        val referrerHost: String = "direct",
        val audible: Boolean = false,
    )

    fun recordSample(
        context: Context,
        browserInForeground: Boolean,
        activeTab: TabSampleInfo?,
        openTabs: List<TabSampleInfo>,
    ) {
        val appCtx = context.applicationContext
        val t = ensureTracker(appCtx) ?: return
        val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val isIdle = pm != null && !pm.isInteractive
        val audibleCount = openTabs.count { it.audible }

        // External Android apps are swept exclusively via contiguous `UsageEvents` in `syncBlocking`,
        // so `recordSample` only tracks foreground Dorabora sessions (zero double-counting).
        val sample = JSONObject()
            .put("isUserIdle", isIdle)
            .put("timezone", TimeZone.getDefault().id)
            .put("context", DeviceContext.snapshot(appCtx, openTabs.size, audibleCount))
        if (browserInForeground) {
            sample.put(
                "activeApp",
                JSONObject().put("appId", appCtx.packageName).put("appLabel", "Dorabora"),
            )
            sample.put(
                "openApps",
                JSONArray().put(
                    JSONObject().put("appId", appCtx.packageName).put("appLabel", "Dorabora"),
                ),
            )
        }
        if (browserInForeground && activeTab != null && activeTab.url.isNotBlank()) {
            sample.put(
                "activeTab",
                JSONObject()
                    .put("url", activeTab.url)
                    .put("title", activeTab.title)
                    .put("incognito", activeTab.incognito)
                    .put("referrerHost", activeTab.referrerHost)
                    .put("audible", activeTab.audible),
            )
        }
        val tabsArr = JSONArray()
        for (tab in openTabs) {
            tabsArr.put(
                JSONObject()
                    .put("url", tab.url)
                    .put("title", tab.title)
                    .put("incognito", tab.incognito)
                    .put("referrerHost", tab.referrerHost)
                    .put("audible", tab.audible),
            )
        }
        sample.put("openTabs", tabsArr)
        ioExecutor.execute { runCatching { t.recordSampleJson(sample.toString()) } }
    }

    fun recordInstantEventJson(context: Context, eventJson: String) {
        val appCtx = context.applicationContext
        val t = ensureTracker(appCtx) ?: return
        ioExecutor.execute { runCatching { t.recordInstantEventJson(eventJson) } }
    }

    fun recordRuleChangeFromRpc(context: Context, requestJson: String) {
        val appCtx = context.applicationContext
        val evJson = runCatching {
            ruleChangeEventFromRpcJson(requestJson, TimeZone.getDefault().id)
        }.getOrNull() ?: return
        recordInstantEventJson(appCtx, evJson)
    }

    fun recordBlockHit(context: Context, rawUrl: String, source: String = "android_webview") {
        val appCtx = context.applicationContext
        val host = runCatching { Uri.parse(rawUrl).host?.trim()?.lowercase().orEmpty() }
            .getOrDefault("")
        if (host.isEmpty()) return
        val extra = JSONObject()
            .put("hit", JSONObject().put("source", source).put("target", host))
            .put("ctx", DeviceContext.snapshot(appCtx))
        val payload = JSONObject()
            .put("kind", "block_hit")
            .put("timezone", TimeZone.getDefault().id)
            .put("host", host)
            .put("extra", extra)
            .put("dedupKey", "hit:$source:$host")
            .put("dedupWindowMs", 5_000L)
            .toString()
        recordInstantEventJson(appCtx, payload)
    }

    fun recordNotificationEvent(
        context: Context,
        pkg: String,
        appLabel: String,
        category: String?,
    ) {
        val appCtx = context.applicationContext
        if (pkg.isBlank() || !isTermsAccepted(appCtx)) return
        val notifMeta = JSONObject()
        if (!category.isNullOrBlank()) notifMeta.put("category", category)
        val extra = JSONObject()
            .put("notif", notifMeta)
            .put("ctx", DeviceContext.snapshot(appCtx))
        val payload = JSONObject()
            .put("kind", "notification")
            .put("timezone", TimeZone.getDefault().id)
            .put("appId", pkg)
            .put("appLabel", appLabel.take(120))
            .put("extra", extra)
            .put("dedupKey", "notif:$pkg")
            .put("dedupWindowMs", 2_000L)
            .toString()
        recordInstantEventJson(appCtx, payload)
    }

    fun syncNowAsync(context: Context, onDone: ((String) -> Unit)? = null) {
        val appCtx = context.applicationContext
        ioExecutor.execute {
            syncBlocking(appCtx)
            onDone?.invoke(getStatusJson(appCtx))
        }
    }

    /** Runs [syncBlocking] sequentially on [ioExecutor] and waits up to 25s (safe for BroadcastReceiver.goAsync). */
    internal fun syncOnExecutorBlocking(context: Context) {
        val appCtx = context.applicationContext
        runCatching {
            ioExecutor.submit { syncBlocking(appCtx) }.get(25, TimeUnit.SECONDS)
        }
    }

    fun getStatsOverviewAsync(
        context: Context,
        days: Int,
        platform: String,
        state: String,
        flush: Boolean,
        onDone: (String?, String?) -> Unit,
    ) {
        val appCtx = context.applicationContext
        ioExecutor.execute {
            runCatching {
                val api = resolvedApiUrl(appCtx)
                if (api.isEmpty()) throw IllegalStateException("Cloud API not configured")
                if (flush) {
                    syncBlocking(appCtx)
                }
                val token = fetchIdTokenBlocking(appCtx)
                    ?: throw IllegalStateException("Sign in with Google in Settings to view activity stats")
                if (flush) {
                    runCatching { postJson("$api/v1/stats/flush", "POST", token, "{}") }
                }
                val qs = "days=${days.coerceIn(1, 90)}&platform=${Uri.encode(platform)}&state=${Uri.encode(state)}"
                val data = getJson("$api/v1/stats/overview?$qs", token)
                onDone(data.toString(), null)
            }.onFailure { err ->
                recordNonFatal(appCtx, err, "cloud_stats")
                onDone(null, err.message ?: "Failed to load activity stats")
            }
        }
    }

    private fun getJson(urlStr: String, bearer: String): JSONObject {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 10_000
            readTimeout = 20_000
            setRequestProperty("Authorization", "Bearer $bearer")
        }
        try {
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                throw IllegalStateException("HTTP $code: $text")
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    private fun fetchIdTokenBlocking(context: Context): String? {
        if (!isFirebaseReady(context)) return null
        val user = FirebaseAuth.getInstance().currentUser ?: return null
        val latch = java.util.concurrent.CountDownLatch(1)
        var token: String? = null
        user.getIdToken(false).addOnCompleteListener { task ->
            if (task.isSuccessful) token = task.result?.token
            latch.countDown()
        }
        latch.await(10, TimeUnit.SECONDS)
        return token
    }

    private fun registerDeviceSync(context: Context, onStatusUpdated: ((String) -> Unit)? = null) {
        val api = resolvedApiUrl(context)
        if (api.isEmpty()) return
        val token = fetchIdTokenBlocking(context) ?: return
        val body = JSONObject()
            .put("deviceId", deviceId(context))
            .put("name", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            .put("platform", "android")
            .put("osVersion", "Android ${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT})")
            .put("appVersion", BuildConfig.VERSION_NAME)
            .put("timezone", TimeZone.getDefault().id)
            .toString()
        runCatching {
            val resp = postJson("$api/v1/devices/register", "POST", token, body)
            val serverTerms = resp.optJSONObject("user")?.optString("termsAcceptedVersion", "").orEmpty()
            if (serverTerms == REQUIRED_TERMS_VERSION) {
                prefs(context).edit().putString(KEY_TERMS_ACCEPTED_VERSION, serverTerms).apply()
                ensureTracker(context)?.let { pushConfigToTracker(context, it) }
                onStatusUpdated?.invoke(getStatusJson(context))
            }
        }.onFailure { err ->
            if (!isTransientNetworkError(err)) {
                recordNonFatal(context, err, "cloud_register")
            }
        }
    }

    private fun pushProfilePrefs(context: Context) {
        val p = prefs(context)
        val api = resolvedApiUrl(context)
        if (api.isEmpty()) return
        val token = fetchIdTokenBlocking(context) ?: return
        val bodyObj = JSONObject()
            .put("timezone", TimeZone.getDefault().id)
            .put("telemetryEnabled", true)
            .put("capturePageTitles", true)
            .put("excludedDomains", JSONArray())
        val acceptedTerms = p.getString(KEY_TERMS_ACCEPTED_VERSION, null)
        if (!acceptedTerms.isNullOrBlank()) {
            bodyObj.put("termsAcceptedVersion", acceptedTerms)
        }
        // Android HttpURLConnection rejects "PATCH" with ProtocolException; backend accepts POST.
        runCatching { postJson("$api/v1/profile", "POST", token, bodyObj.toString()) }
            .onFailure { err ->
                if (!isTransientNetworkError(err)) {
                    recordNonFatal(context, err, "cloud_profile")
                }
            }
    }

    private fun sha256Hex32(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        val sb = StringBuilder(32)
        for (i in 0 until 16) {
            sb.append(String.format("%02x", digest[i]))
        }
        return sb.toString()
    }

    private data class UsageSweepResult(
        val events: List<JSONObject>,
        val nextOpenPkg: String?,
        val nextOpenStartMs: Long,
    )

    /**
     * Incrementally replays contiguous Android `UsageEvents` (`sinceMs`..`nowMs`) with carried-over
     * foreground app state so external Android app screen time is captured with zero gaps and zero
     * overlapping `eventId`s.
     */
    private fun collectExternalAppUsageEvents(
        context: Context,
        sinceMs: Long,
        nowMs: Long,
        carriedPkg: String?,
        carriedStartMs: Long,
    ): UsageSweepResult {
        if (!AppUsage.hasPermission(context) || nowMs <= sinceMs + 1000L) {
            return UsageSweepResult(emptyList(), carriedPkg, carriedStartMs)
        }
        val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as? UsageStatsManager
            ?: return UsageSweepResult(emptyList(), null, 0L)
        val pm = context.packageManager
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val isInteractiveNow = power?.isInteractive ?: true
        val devId = deviceId(context)
        val tz = TimeZone.getDefault().id
        val selfPkg = context.packageName
        val labelCache = HashMap<String, String>()
        val activeStart = LinkedHashMap<String, Long>()
        val activeClass = HashMap<String, String>()
        val out = ArrayList<JSONObject>()

        if (!carriedPkg.isNullOrBlank() && carriedPkg != selfPkg && carriedStartMs in (sinceMs - 60_000L)..nowMs) {
            activeStart[carriedPkg] = maxOf(carriedStartMs, sinceMs)
        }

        fun appLabelFor(pkg: String): String = labelCache.getOrPut(pkg) {
            runCatching {
                val info = pm.getApplicationInfo(pkg, 0)
                pm.getApplicationLabel(info).toString().trim()
            }.getOrDefault("").ifEmpty { pkg }
        }

        fun emitSplitSegments(pkg: String, startMs: Long, endMs: Long) {
            if (pkg.isBlank() || pkg == selfPkg) return
            var cursor = startMs.coerceAtLeast(sinceMs)
            val clampedEnd = endMs.coerceAtMost(nowMs)
            if (clampedEnd - cursor < 1000L) return
            val label = appLabelFor(pkg).take(120)
            while (cursor < clampedEnd) {
                val nextHour = ((cursor / 3_600_000L) + 1L) * 3_600_000L
                val segEnd = minOf(clampedEnd, nextHour)
                val durSec = ((segEnd - cursor) / 1000L).toInt()
                if (durSec in 1..86_400) {
                    val eventId = sha256Hex32("android-usage|$devId|$pkg|$cursor|$segEnd")
                    out.add(
                        JSONObject()
                            .put("eventId", eventId)
                            .put("schemaVersion", 2)
                            .put("deviceId", devId)
                            .put("platform", "android")
                            .put("kind", "app")
                            .put("state", "active")
                            .put("startedAtMs", cursor)
                            .put("endedAtMs", segEnd)
                            .put("durationSec", durSec)
                            .put("timezone", tz)
                            .put("appId", pkg)
                            .put("appLabel", label),
                    )
                }
                cursor = segEnd
            }
        }

        fun closeAllAt(ts: Long, exceptPkg: String? = null) {
            val it = activeStart.entries.iterator()
            while (it.hasNext()) {
                val (openPkg, started) = it.next()
                if (openPkg == exceptPkg) continue
                if (ts > started) emitSplitSegments(openPkg, started, ts)
                it.remove()
                activeClass.remove(openPkg)
            }
        }

        val events = runCatching { usm.queryEvents(sinceMs, nowMs) }.getOrNull()
            ?: return UsageSweepResult(emptyList(), carriedPkg, carriedStartMs)
        val ev = UsageEvents.Event()
        var lastUnlockEmitMs = 0L
        while (events.hasNextEvent()) {
            events.getNextEvent(ev)
            val pkg = ev.packageName.orEmpty()
            val cls = ev.className.orEmpty()
            val ts = ev.timeStamp
            when (ev.eventType) {
                UsageEvents.Event.ACTIVITY_RESUMED -> {
                    if (pkg.isNotEmpty()) {
                        // Any foreground switch (including returning to Dorabora) closes prior apps immediately.
                        closeAllAt(ts, exceptPkg = pkg)
                        if (pkg != selfPkg) {
                            if (!activeStart.containsKey(pkg)) {
                                activeStart[pkg] = ts
                            }
                            if (cls.isNotEmpty()) {
                                activeClass[pkg] = cls
                            }
                        }
                    }
                }
                UsageEvents.Event.ACTIVITY_PAUSED,
                UsageEvents.Event.ACTIVITY_STOPPED -> {
                    val currentCls = activeClass[pkg]
                    if (cls.isNotEmpty() && !currentCls.isNullOrEmpty() && cls != currentCls) {
                        // Ignore stale pause/stop from an older activity within the same foreground app.
                    } else {
                        val started = activeStart.remove(pkg)
                        activeClass.remove(pkg)
                        if (started != null && ts > started) {
                            emitSplitSegments(pkg, started, ts)
                        }
                    }
                }
                UsageEvents.Event.SCREEN_NON_INTERACTIVE,
                UsageEvents.Event.KEYGUARD_SHOWN -> {
                    closeAllAt(ts)
                }
                UsageEvents.Event.SCREEN_INTERACTIVE,
                UsageEvents.Event.KEYGUARD_HIDDEN -> {
                    if (ts >= sinceMs && ts - lastUnlockEmitMs >= 5_000L) {
                        lastUnlockEmitMs = ts
                        val unlockSrc = if (ev.eventType == UsageEvents.Event.KEYGUARD_HIDDEN) {
                            "keyguard_hidden"
                        } else {
                            "screen_interactive"
                        }
                        val unlockExtra = JSONObject()
                            .put("unlock", JSONObject().put("source", unlockSrc))
                        if (nowMs - ts in 0L..60_000L) {
                            unlockExtra.put("ctx", DeviceContext.snapshot(context))
                        }
                        out.add(
                            JSONObject()
                                .put("eventId", sha256Hex32("android-unlock|$devId|$ts"))
                                .put("schemaVersion", 2)
                                .put("deviceId", devId)
                                .put("platform", "android")
                                .put("kind", "unlock")
                                .put("state", "event")
                                .put("startedAtMs", ts)
                                .put("endedAtMs", ts)
                                .put("durationSec", 0)
                                .put("timezone", tz)
                                .put("extra", unlockExtra),
                        )
                    }
                }
            }
        }

        var nextOpenPkg: String? = null
        var nextOpenStartMs = 0L
        if (isInteractiveNow && activeStart.isNotEmpty()) {
            val latest = activeStart.entries.last()
            val started = latest.value
            if (nowMs > started && nowMs - started <= 6L * 3_600_000L) {
                emitSplitSegments(latest.key, started, nowMs)
                nextOpenPkg = latest.key
                nextOpenStartMs = nowMs
            }
        }
        return UsageSweepResult(out, nextOpenPkg, nextOpenStartMs)
    }

    internal fun syncBlocking(context: Context) {
        synchronized(syncLock) {
            val p = prefs(context)
            val api = resolvedApiUrl(context)
            val t = ensureTracker(context) ?: return
            if (api.isEmpty() || !isTermsAccepted(context)) return
            val token = fetchIdTokenBlocking(context) ?: return
            runCatching {
                t.flushAll()
                for (round in 0 until 10) {
                    val batchRaw = t.peekBatchJson(500u)
                    val events = JSONArray(batchRaw)
                    if (events.length() == 0) break
                    val batchIds = List(events.length()) { events.getJSONObject(it).optString("eventId") }
                    val payload = JSONObject()
                        .put("deviceId", deviceId(context))
                        .put("platform", "android")
                        .put("appVersion", BuildConfig.VERSION_NAME)
                        .put("osVersion", "Android ${Build.VERSION.RELEASE}")
                        .put("events", events)
                        .toString()
                    try {
                        val resp = postJson("$api/v1/activity/sync", "POST", token, payload)
                        val accepted = resp.optJSONArray("acceptedIds")
                        val ids = if (accepted != null) {
                            List(accepted.length()) { accepted.optString(it) }
                        } else {
                            batchIds
                        }
                        t.ackEvents(ids)
                        if (ids.isEmpty() || events.length() < 500) break
                    } catch (httpErr: HttpStatusException) {
                        if (httpErr.code == 400) {
                            // Never let a permanently invalid batch poison the offline queue forever.
                            recordNonFatal(context, httpErr, "cloud_sync_poison_batch")
                            t.ackEvents(batchIds)
                            continue
                        }
                        throw httpErr
                    }
                }

                // Sweep external Android app foreground sessions via contiguous UsageEvents since last cursor.
                if (AppUsage.hasPermission(context)) {
                    val nowMs = System.currentTimeMillis()
                    val prevSweep = p.getLong(KEY_LAST_USAGE_SWEEP_MS, 0L)
                    val sinceMs = if (prevSweep > 0L) {
                        maxOf(prevSweep, nowMs - 7L * 86_400_000L)
                    } else {
                        nowMs - 24L * 3_600_000L
                    }
                    val carriedPkg = if (prevSweep > 0L) p.getString(KEY_OPEN_USAGE_PKG, null) else null
                    val carriedStart = if (prevSweep > 0L) p.getLong(KEY_OPEN_USAGE_START_MS, 0L) else 0L
                    val sweep = collectExternalAppUsageEvents(
                        context,
                        sinceMs,
                        nowMs,
                        carriedPkg,
                        carriedStart,
                    )
                    var offset = 0
                    while (offset < sweep.events.size) {
                        val chunk = JSONArray()
                        val end = minOf(offset + 400, sweep.events.size)
                        for (i in offset until end) {
                            chunk.put(sweep.events[i])
                        }
                        val extPayload = JSONObject()
                            .put("deviceId", deviceId(context))
                            .put("platform", "android")
                            .put("appVersion", BuildConfig.VERSION_NAME)
                            .put("osVersion", "Android ${Build.VERSION.RELEASE}")
                            .put("events", chunk)
                            .toString()
                        try {
                            postJson("$api/v1/activity/sync", "POST", token, extPayload)
                        } catch (httpErr: HttpStatusException) {
                            if (httpErr.code == 400) {
                                recordNonFatal(context, httpErr, "cloud_sync_ext_400")
                            } else {
                                throw httpErr
                            }
                        }
                        offset = end
                    }
                    p.edit()
                        .putLong(KEY_LAST_USAGE_SWEEP_MS, nowMs)
                        .putString(KEY_OPEN_USAGE_PKG, sweep.nextOpenPkg)
                        .putLong(KEY_OPEN_USAGE_START_MS, sweep.nextOpenStartMs)
                        .apply()
                }

                p.edit().putLong(KEY_LAST_SYNC_MS, System.currentTimeMillis()).apply()
                lastSyncError = null
            }.onFailure { err ->
                if (isTransientNetworkError(err)) {
                    lastSyncError = "Offline (will retry)"
                } else {
                    lastSyncError = err.message ?: "Sync failed"
                    recordNonFatal(context, err, "cloud_sync")
                }
            }
        }
    }

    private fun postJson(urlStr: String, method: String, bearer: String, body: String): JSONObject {
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            requestMethod = method
            connectTimeout = 10_000
            readTimeout = 15_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            setRequestProperty("Authorization", "Bearer $bearer")
        }
        try {
            conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            val stream = if (code in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader()?.use { it.readText() }.orEmpty()
            if (code !in 200..299) {
                throw HttpStatusException(code, text)
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }
}
