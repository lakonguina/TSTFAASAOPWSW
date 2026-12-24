package com.tstfaasaopwsw

import android.content.Intent
import android.net.VpnService
import android.os.ParcelFileDescriptor
import java.io.FileDescriptor
import java.io.FileInputStream
import java.io.FileOutputStream
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Network firewall, domain level, for the WHOLE phone.
 *
 * A local VPN that captures **DNS only**: routes to ourselves only the queries to our
 * virtual resolver ([VIRT_DNS]); everything else goes direct. Each DNS query is filtered or
 * relayed concurrently by [DnsFilter] (`NXDOMAIN` when blocked by [Store.isDomainBlockedForFirewall]).
 */
class FilterVpnService : VpnService() {

    @Volatile private var activeSession: AtomicBoolean? = null
    private var tun: ParcelFileDescriptor? = null
    private var worker: Thread? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stop()
            return START_NOT_STICKY
        }
        if (activeSession?.get() != true) start()
        return START_STICKY
    }

    override fun onRevoke() {
        stop()
        super.onRevoke()
    }

    private fun start() {
        val builder = Builder()
            .setSession("TSTFAASAOPWSW")
            .addAddress(VIRT_ADDR, 32)
            .addDnsServer(VIRT_DNS)
            .addRoute(VIRT_DNS, 32) // only queries to our DNS go through the tunnel
            .setBlocking(true)
        // Exclude ourselves so the embedded browser & updater go direct.
        runCatching { builder.addDisallowedApplication(packageName) }
        val pfd = builder.establish() ?: return
        tun = pfd
        val sessionRunning = AtomicBoolean(true)
        activeSession = sessionRunning
        worker = Thread { loop(pfd.fileDescriptor, sessionRunning) }.apply {
            isDaemon = true
            start()
        }
    }

    private fun stop() {
        activeSession?.set(false)
        activeSession = null
        worker?.interrupt()
        worker = null
        runCatching { tun?.close() }
        tun = null
        stopSelf()
    }

    override fun onDestroy() {
        stop()
        super.onDestroy()
    }

    private fun loop(fd: FileDescriptor, sessionRunning: AtomicBoolean) {
        val store = Store.get(this)
        val input = FileInputStream(fd)
        val output = FileOutputStream(fd)
        val pool = ThreadPoolExecutor(
            4,
            8,
            30L,
            TimeUnit.SECONDS,
            ArrayBlockingQueue(64),
            ThreadPoolExecutor.DiscardOldestPolicy(),
        )
        val buf = ByteArray(32_767)
        try {
            while (sessionRunning.get()) {
                val n = input.read(buf)
                if (n <= 0) continue
                runCatching {
                    DnsFilter.handle(buf, n, store, this, output, pool)
                }
            }
        } catch (_: Exception) {
            // tun closed / thread interrupted: normal end.
        } finally {
            sessionRunning.set(false)
            pool.shutdownNow()
        }
    }

    companion object {
        const val ACTION_STOP = "com.tstfaasaopwsw.VPN_STOP"
        private const val VIRT_ADDR = "10.111.222.1"
        private const val VIRT_DNS = "10.111.222.2"
    }
}
