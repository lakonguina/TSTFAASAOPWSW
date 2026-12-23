package com.tstfaasaopwsw

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Wakes reconciliation: a due delay (alarm) or a phone reboot. */
class TickReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val app = context.applicationContext
        val pending = goAsync()
        Thread {
            try {
                runCatching { PolicyManager.reconcile(app) }
                    .onFailure { FirebaseCloud.recordNonFatal(app, it, "tick_reconcile") }
                Updater.checkInBackground(app)
                ImportedLists.refreshInBackground(app)
                FirebaseCloud.recordSample(app, false, null, null, false, emptyList())
                FirebaseCloud.syncNowAsync(app)
            } finally {
                pending.finish()
            }
        }.apply { isDaemon = true }.start()
    }
}
