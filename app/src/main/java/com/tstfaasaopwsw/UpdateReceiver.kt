package com.tstfaasaopwsw

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.util.Log

/** Result of an install started by [ApkInstaller], forwarded to [Updater] for live UI feedback. */
class UpdateReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, -1)
        val msg = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            // Silent as Device Owner; otherwise launches the system confirmation sheet.
            @Suppress("DEPRECATION")
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            confirm?.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)?.let {
                runCatching { context.startActivity(it) }
            }
            statusListener?.invoke(status, "Confirm update in system dialog…")
        } else {
            Log.i("Updater", "install status=$status $msg")
            statusListener?.invoke(status, msg)
        }
    }

    companion object {
        @Volatile
        private var statusListener: ((Int, String?) -> Unit)? = null

        internal fun setListener(listener: ((Int, String?) -> Unit)?) {
            statusListener = listener
        }
    }
}
