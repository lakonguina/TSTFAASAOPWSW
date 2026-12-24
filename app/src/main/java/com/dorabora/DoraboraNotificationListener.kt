package com.dorabora

import android.content.ComponentName
import android.content.Context
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

/**
 * Privacy-preserving notification trigger listener for Telemetry v2.
 *
 * Strictly records ONLY the source application package (`appId`), display label, timestamp,
 * and coarse Android notification category (e.g. `msg`, `social`). Message titles, text bodies,
 * senders, and ongoing system notifications are NEVER read or stored.
 */
class DoraboraNotificationListener : NotificationListenerService() {

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val statusBar = sbn ?: return
        if (statusBar.isOngoing) return
        val pkg = statusBar.packageName?.trim().orEmpty()
        if (
            pkg.isEmpty() ||
            pkg == packageName ||
            pkg == "android" ||
            pkg == "com.android.systemui"
        ) {
            return
        }
        val label = runCatching {
            val info = packageManager.getApplicationInfo(pkg, 0)
            packageManager.getApplicationLabel(info).toString().trim()
        }.getOrDefault("").ifEmpty { pkg }
        val category = statusBar.notification?.category?.trim()?.take(32)
        FirebaseCloud.recordNotificationEvent(applicationContext, pkg, label, category)
    }

    companion object {
        fun isEnabled(context: Context): Boolean = runCatching {
            val flat = Settings.Secure.getString(
                context.contentResolver,
                "enabled_notification_listeners",
            ).orEmpty()
            val expected = ComponentName(context, DoraboraNotificationListener::class.java)
                .flattenToString()
            flat.contains(expected) || flat.contains(context.packageName)
        }.getOrDefault(false)
    }
}
