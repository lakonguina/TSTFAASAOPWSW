package com.tstfaasaopwsw

import android.content.Context
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.VpnService
import java.io.FileOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.util.concurrent.ExecutorService

/** Decides, for an outgoing DNS packet, whether to block (NXDOMAIN) or relay concurrently. */
object DnsFilter {

    private val FALLBACK_UPSTREAMS = listOf("1.1.1.1", "8.8.8.8")
    private const val VIRT_DNS_IP = "10.111.222.2"
    private const val UPSTREAM_TIMEOUT_MS = 1_800

    /**
     * Handles an IPv4/UDP packet to the virtual DNS:
     * - Blocked domains (`controlledDomains` + imported blocklists, checked inside Rust with
     *   zero collection copies) get an immediate synchronous `NXDOMAIN` reply.
     * - Allowed domains are relayed concurrently on [pool] using a fresh `vpn.protect`-ed
     *   [DatagramSocket] per query so parallel A/AAAA lookups never stall or cross replies.
     */
    fun handle(
        pkt: ByteArray,
        len: Int,
        store: Store,
        vpn: VpnService,
        out: FileOutputStream,
        pool: ExecutorService,
    ) {
        if (len < 28) return
        if ((pkt[0].toInt() ushr 4 and 0xF) != 4) return // IPv4 only
        val ihl = (pkt[0].toInt() and 0xF) * 4
        if (ihl < 20 || ihl + 8 > len) return
        if (pkt[9].toInt() and 0xFF != 17) return // UDP only
        val dstPort = ((pkt[ihl + 2].toInt() and 0xFF) shl 8) or (pkt[ihl + 3].toInt() and 0xFF)
        if (dstPort != 53) return
        val dnsStart = ihl + 8
        if (dnsStart + 12 > len) return

        val domain = (DnsPacket.question(pkt, dnsStart, len) ?: return).lowercase()
        val isBlocked = store.isDomainBlockedForFirewall(domain)

        val srcIp = pkt.copyOfRange(12, 16)
        val dstIp = pkt.copyOfRange(16, 20)
        val srcPort = ((pkt[ihl].toInt() and 0xFF) shl 8) or (pkt[ihl + 1].toInt() and 0xFF)

        if (isBlocked) {
            val nx = DnsPacket.nxdomain(pkt, dnsStart, len)
            val replyPkt = DnsPacket.buildUdpReply(dstIp, srcIp, srcPort, nx)
            synchronized(out) { runCatching { out.write(replyPkt) } }
            return
        }

        val query = pkt.copyOfRange(dnsStart, len)
        runCatching {
            pool.execute {
                val dnsReply = resolve(query, vpn) ?: return@execute
                val replyPkt = DnsPacket.buildUdpReply(dstIp, srcIp, srcPort, dnsReply)
                synchronized(out) { runCatching { out.write(replyPkt) } }
            }
        }
    }

    /** Discovers non-VPN underlying DHCP/router IPv4 DNS servers + public fallbacks (captive-portal safe). */
    @Suppress("DEPRECATION")
    private fun activeUpstreams(vpn: VpnService): List<String> {
        val list = ArrayList<String>(4)
        runCatching {
            val cm = vpn.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            if (cm != null) {
                val networks = ArrayList<android.net.Network>()
                cm.activeNetwork?.let { active ->
                    val caps = cm.getNetworkCapabilities(active)
                    if (caps != null && !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                        networks.add(active)
                    }
                }
                for (net in cm.allNetworks) {
                    if (networks.contains(net)) continue
                    val caps = cm.getNetworkCapabilities(net) ?: continue
                    if (
                        !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN) &&
                        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                    ) {
                        networks.add(net)
                    }
                }
                for (net in networks) {
                    val lp = cm.getLinkProperties(net) ?: continue
                    lp.dnsServers.forEach { addr ->
                        val ip = addr.hostAddress ?: return@forEach
                        if (addr is Inet4Address && !addr.isLoopbackAddress && ip != VIRT_DNS_IP && !list.contains(ip)) {
                            list.add(ip)
                        }
                    }
                }
            }
        }
        for (fb in FALLBACK_UPSTREAMS) {
            if (!list.contains(fb)) list.add(fb)
        }
        return list
    }

    /** Relays [query] over a dedicated VPN-protected UDP socket with DHCP + public fallback DNS. */
    private fun resolve(query: ByteArray, vpn: VpnService): ByteArray? {
        if (query.size < 12) return null
        var fallbackReply: ByteArray? = null
        for (host in activeUpstreams(vpn)) {
            val reply = runCatching {
                DatagramSocket().use { socket ->
                    if (!vpn.protect(socket)) return@use null
                    socket.soTimeout = UPSTREAM_TIMEOUT_MS
                    val server = InetAddress.getByName(host)
                    socket.connect(server, 53)
                    socket.send(DatagramPacket(query, query.size))
                    val buf = ByteArray(4_096)
                    val dp = DatagramPacket(buf, buf.size)
                    socket.receive(dp)
                    val resp = buf.copyOf(dp.length)
                    if (resp.size >= 12 && resp[0] == query[0] && resp[1] == query[1]) resp else null
                }
            }.getOrNull()
            if (reply != null) {
                val rcode = reply[3].toInt() and 0x0F
                if (rcode != 2 && rcode != 5) return reply
                if (fallbackReply == null) fallbackReply = reply
            }
        }
        return fallbackReply
    }
}
