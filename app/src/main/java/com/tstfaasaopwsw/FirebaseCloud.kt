package com.tstfaasaopwsw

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
import com.tstfaasaopwsw.core.FfiTelemetryTracker
import io.sentry.ITransaction
import io.sentry.Sentry
import io.sentry.android.core.SentryAndroid
import io.sentry.protocol.User
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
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

    private const val PREFS_NAME = "tst_cloud_prefs"
    private const val DEFAULT_API_URL = "https://europe-west1-tstfaasaopwsw.cloudfunctions.net/api"
    private const val WEB_CLIENT_ID = "369149218706-ch8k9oelfh7ncojfrifsn8vgeu8jtco3.apps.googleusercontent.com"
    private const val KEY_DEVICE_ID = "device_id"
    private const val KEY_API_URL = "api_url"
    private const val KEY_TELEMETRY_ENABLED = "telemetry_enabled"
    private const val KEY_CAPTURE_TITLES = "capture_titles"
    private const val KEY_EXCLUDED_DOMAINS = "excluded_domains"
    private const val KEY_LAST_SYNC_MS = "last_sync_ms"

    private val ioExecutor = Executors.newSingleThreadExecutor()
    @Volatile private var tracker: FfiTelemetryTracker? = null
    @Volatile private var coldStartTx: ITransaction? = null
    @Volatile private var lastSyncError: String? = null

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
                    options.release = "tstfaasaopwsw-android@${BuildConfig.VERSION_NAME}"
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
        return (if (saved.isNotEmpty()) saved else DEFAULT_API_URL).trimEnd('/')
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

    private fun pushConfigToTracker(context: Context, target: FfiTelemetryTracker) {
        val signedIn = isFirebaseReady(context) &&
            runCatching { FirebaseAuth.getInstance().currentUser != null }.getOrDefault(false)
        val cfg = JSONObject()
            .put("enabled", signedIn)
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
            .put("isDefaultBrowser", isDefaultBrowser(appCtx))
            .toString()
    }

    fun signInWithGoogle(activity: Activity, onDone: (String, String?) -> Unit) {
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
                                    onSignedIn(activity)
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
        ensureTracker(appCtx)?.let { runCatching { it.flushAll() } }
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

    private fun onSignedIn(context: Context) {
        val appCtx = context.applicationContext
        prefs(appCtx).edit().putBoolean(KEY_TELEMETRY_ENABLED, true).apply()
        runCatching {
            val uid = FirebaseAuth.getInstance().currentUser?.uid
            if (Sentry.isEnabled() && !uid.isNullOrBlank()) {
                Sentry.setUser(User().apply { id = uid })
            }
        }
        ensureTracker(appCtx)?.let { pushConfigToTracker(appCtx, it) }
        ioExecutor.execute { registerDeviceSync(appCtx) }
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
        if (apiUrl != null) ed.putString(KEY_API_URL, apiUrl.trim().trimEnd('/'))
        if (telemetryEnabled != null) ed.putBoolean(KEY_TELEMETRY_ENABLED, telemetryEnabled)
        if (capturePageTitles != null) ed.putBoolean(KEY_CAPTURE_TITLES, capturePageTitles)
        if (excludedDomainsJson != null) ed.putString(KEY_EXCLUDED_DOMAINS, excludedDomainsJson)
        ed.apply()
        ensureTracker(appCtx)?.let { pushConfigToTracker(appCtx, it) }
        ioExecutor.execute { pushProfilePrefs(appCtx) }
        return getStatusJson(appCtx)
    }

    fun recordSample(
        context: Context,
        browserInForeground: Boolean,
        activeTabUrl: String?,
        activeTabTitle: String?,
        activeTabIncognito: Boolean,
        openTabs: List<Triple<String, String, Boolean>>,
    ) {
        val appCtx = context.applicationContext
        val t = ensureTracker(appCtx) ?: return
        val pm = appCtx.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val isIdle = pm != null && !pm.isInteractive
        val fgApp = if (browserInForeground) {
            Pair(appCtx.packageName, "TSTFAASAOPWSW")
        } else {
            detectForegroundAppPackage(appCtx)?.let { Pair(it, it) }
        }

        val sample = JSONObject()
            .put("isUserIdle", isIdle)
            .put("timezone", TimeZone.getDefault().id)
        if (fgApp != null) {
            sample.put(
                "activeApp",
                JSONObject().put("appId", fgApp.first).put("appLabel", fgApp.second),
            )
            sample.put(
                "openApps",
                JSONArray().put(JSONObject().put("appId", fgApp.first).put("appLabel", fgApp.second)),
            )
        }
        if (browserInForeground && !activeTabUrl.isNullOrBlank()) {
            sample.put(
                "activeTab",
                JSONObject()
                    .put("url", activeTabUrl)
                    .put("title", activeTabTitle.orEmpty())
                    .put("incognito", activeTabIncognito),
            )
        }
        val tabsArr = JSONArray()
        for ((url, title, incog) in openTabs) {
            tabsArr.put(JSONObject().put("url", url).put("title", title).put("incognito", incog))
        }
        sample.put("openTabs", tabsArr)
        ioExecutor.execute { runCatching { t.recordSampleJson(sample.toString()) } }
    }

    fun syncNowAsync(context: Context, onDone: ((String) -> Unit)? = null) {
        val appCtx = context.applicationContext
        ioExecutor.execute {
            syncBlocking(appCtx)
            onDone?.invoke(getStatusJson(appCtx))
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

    private fun detectForegroundAppPackage(context: Context): String? {
        if (!AppUsage.hasPermission(context)) return null
        return runCatching {
            val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
            val now = System.currentTimeMillis()
            val events = usm.queryEvents(now - 60_000L, now)
            val ev = UsageEvents.Event()
            var latestPkg: String? = null
            while (events.hasNextEvent()) {
                events.getNextEvent(ev)
                if (ev.eventType == UsageEvents.Event.ACTIVITY_RESUMED) {
                    latestPkg = ev.packageName
                }
            }
            latestPkg
        }.getOrNull()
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

    private fun registerDeviceSync(context: Context) {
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
        runCatching { postJson("$api/v1/devices/register", "POST", token, body) }
            .onFailure { recordNonFatal(context, it, "cloud_register") }
    }

    private fun pushProfilePrefs(context: Context) {
        val p = prefs(context)
        val api = resolvedApiUrl(context)
        if (api.isEmpty()) return
        val token = fetchIdTokenBlocking(context) ?: return
        val body = JSONObject()
            .put("timezone", TimeZone.getDefault().id)
            .put("telemetryEnabled", p.getBoolean(KEY_TELEMETRY_ENABLED, false))
            .put("capturePageTitles", p.getBoolean(KEY_CAPTURE_TITLES, true))
            .put("excludedDomains", JSONArray(parseExcluded(p.getString(KEY_EXCLUDED_DOMAINS, "[]"))))
            .toString()
        // Android HttpURLConnection rejects "PATCH" with ProtocolException; backend accepts POST.
        runCatching { postJson("$api/v1/profile", "POST", token, body) }
            .onFailure { recordNonFatal(context, it, "cloud_profile") }
    }

    private fun syncBlocking(context: Context) {
        val p = prefs(context)
        val api = resolvedApiUrl(context)
        val t = ensureTracker(context) ?: return
        if (api.isEmpty()) return
        val token = fetchIdTokenBlocking(context) ?: return
        runCatching {
            t.flushAll()
            val batchRaw = t.peekBatchJson(500u)
            val events = JSONArray(batchRaw)
            if (events.length() == 0) {
                p.edit().putLong(KEY_LAST_SYNC_MS, System.currentTimeMillis()).apply()
                lastSyncError = null
                return
            }
            val payload = JSONObject()
                .put("deviceId", deviceId(context))
                .put("platform", "android")
                .put("appVersion", BuildConfig.VERSION_NAME)
                .put("osVersion", "Android ${Build.VERSION.RELEASE}")
                .put("events", events)
                .toString()
            val resp = postJson("$api/v1/activity/sync", "POST", token, payload)
            val accepted = resp.optJSONArray("acceptedIds")
            val ids = if (accepted != null) {
                List(accepted.length()) { accepted.optString(it) }
            } else {
                List(events.length()) { events.getJSONObject(it).optString("eventId") }
            }
            t.ackEvents(ids)
            p.edit().putLong(KEY_LAST_SYNC_MS, System.currentTimeMillis()).apply()
            lastSyncError = null
        }.onFailure { err ->
            lastSyncError = err.message ?: "Sync failed"
            recordNonFatal(context, err, "cloud_sync")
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
                throw IllegalStateException("HTTP $code: $text")
            }
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }
}
