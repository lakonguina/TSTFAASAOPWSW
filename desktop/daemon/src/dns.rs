//! Resilient local UDP + TCP DNS filter server (IPv4 + IPv6) mirroring Android's `DnsFilter`.
//!
//! Key reliability & kernel-safety invariants:
//! 1. **ICMP / transient error immunity**: Linux `UdpSocket::recv_from` can surface `ECONNREFUSED`
//!    (when a local client closes its ephemeral UDP port before an upstream reply returns),
//!    `EINTR`, `EAGAIN`, or `ETIMEDOUT`. The listener loop NEVER exits on socket errors while
//!    `running == true` and automatically re-binds if the underlying descriptor ever faults.
//! 2. **Zero-`dup()` concurrency**: Replies share `Arc<UdpSocket>` (`&self` `send_to`) with a
//!    bounded in-flight concurrency guard (`MAX_INFLIGHT_RELAYS`) so bursts never exhaust `RLIMIT_NOFILE`.
//! 3. **Dual-stack IPv4 + IPv6**: When bound to `127.0.0.1:<port>`, also binds `[::1]:<port>` when
//!    IPv6 loopback is available so `nftables` `inet` redirects never hit a closed IPv6 port.
//! 4. **LAN / Captive-portal compatibility**: Discovers non-loopback system resolvers from
//!    `/run/systemd/resolve/resolv.conf` and `/etc/resolv.conf` alongside public DNS fallbacks.

use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, RwLock};
use std::thread;
use std::time::{Duration, Instant};

use dorabora_core::suffix_match;

const DEFAULT_FALLBACK_UPSTREAM: &str = "8.8.8.8:53";
const DEFAULT_PRIMARY_UPSTREAM: &str = "1.1.1.1:53";
const UPSTREAM_TIMEOUT: Duration = Duration::from_millis(1500);
const RECV_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_DNS_PACKET: usize = 4096;
const MAX_INFLIGHT_RELAYS: usize = 128;
const RESOLVE_CACHE_TTL: Duration = Duration::from_secs(60);
const RESOLVE_CACHE_MAX: usize = 512;

/// Extracts the lowercased QNAME from a DNS query packet (uncompressed labels).
pub fn parse_question(pkt: &[u8]) -> Option<String> {
    if pkt.len() < 12 {
        return None;
    }
    let mut i = 12;
    let mut out = String::new();
    while i < pkt.len() {
        let label_len = pkt[i] as usize;
        if label_len == 0 {
            break;
        }
        if (label_len & 0xC0) != 0 {
            return None;
        }
        if i + 1 + label_len > pkt.len() {
            return None;
        }
        if !out.is_empty() {
            out.push('.');
        }
        for &b in &pkt[i + 1..i + 1 + label_len] {
            out.push((b as char).to_ascii_lowercase());
        }
        i += 1 + label_len;
    }
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// Computes the byte offset immediately after the first Question entry (QNAME + QTYPE + QCLASS).
fn question_end(pkt: &[u8]) -> Option<usize> {
    if pkt.len() < 12 {
        return None;
    }
    let mut i = 12;
    while i < pkt.len() {
        let label_len = pkt[i] as usize;
        if label_len == 0 {
            let end = i + 1 + 4;
            return (end <= pkt.len()).then_some(end);
        }
        if (label_len & 0xC0) != 0 {
            return None;
        }
        i += 1 + label_len;
    }
    None
}

/// Synthesizes an `NXDOMAIN` DNS response preserving Transaction ID and Question section.
pub fn build_nxdomain(pkt: &[u8]) -> Option<Vec<u8>> {
    let q_end = question_end(pkt)?;
    let mut reply = pkt[..q_end].to_vec();
    reply[2] |= 0x80; // QR = 1 (response), preserve OPCODE & RD
    reply[3] = 0x83; // RA = 1, RCODE = 3 (NXDOMAIN)
    reply[4] = 0;
    reply[5] = 1; // QDCOUNT = 1
    reply[6] = 0;
    reply[7] = 0; // ANCOUNT = 0
    reply[8] = 0;
    reply[9] = 0; // NSCOUNT = 0
    reply[10] = 0;
    reply[11] = 0; // ARCOUNT = 0
    Some(reply)
}

/// Synthesizes a `SERVFAIL` response when all upstream resolvers are unreachable so clients
/// fail fast instead of hanging until OS socket timeout.
fn build_servfail(pkt: &[u8]) -> Option<Vec<u8>> {
    let q_end = question_end(pkt)?;
    let mut reply = pkt[..q_end].to_vec();
    reply[2] |= 0x80;
    reply[3] = 0x82; // RA = 1, RCODE = 2 (SERVFAIL)
    reply[4] = 0;
    reply[5] = 1;
    reply[6..12].fill(0);
    Some(reply)
}

/// Discovers non-loopback system DNS resolvers so LAN / router / captive-portal networks work
/// seamlessly without ever looping back into `127.0.0.53` (`systemd-resolved`) or ourselves.
fn discover_upstreams(configured_primary: SocketAddr, fallback: SocketAddr) -> Vec<SocketAddr> {
    let mut list = Vec::with_capacity(5);
    for path in ["/run/systemd/resolve/resolv.conf", "/etc/resolv.conf"] {
        let Ok(contents) = fs::read_to_string(path) else {
            continue;
        };
        for raw_line in contents.lines() {
            let line = raw_line.trim();
            if line.starts_with('#') || line.starts_with(';') {
                continue;
            }
            let mut parts = line.split_whitespace();
            if parts.next() != Some("nameserver") {
                continue;
            }
            let Some(ip_raw) = parts.next() else {
                continue;
            };
            // Strip optional IPv6 zone suffix (e.g. `fe80::1%wlan0`, skip link-local scoped).
            if ip_raw.contains('%') {
                continue;
            }
            let Ok(ip) = ip_raw.parse::<IpAddr>() else {
                continue;
            };
            if ip.is_loopback() || ip.is_unspecified() {
                continue;
            }
            let candidate = SocketAddr::new(ip, 53);
            if !list.contains(&candidate) {
                list.push(candidate);
            }
            if list.len() >= 2 {
                break;
            }
        }
        if !list.is_empty() {
            break;
        }
    }
    if !list.contains(&configured_primary) {
        list.push(configured_primary);
    }
    if !list.contains(&fallback) {
        list.push(fallback);
    }
    list
}

/// Live handle to a running UDP + TCP DNS filter server.
#[derive(Clone)]
pub struct DnsFilterHandle {
    listen_addr: SocketAddr,
    ipv6_enabled: bool,
    blocked: Arc<RwLock<HashSet<String>>>,
    running: Arc<AtomicBool>,
    udp_healthy: Arc<AtomicBool>,
}

impl DnsFilterHandle {
    pub fn listen_addr(&self) -> SocketAddr {
        self.listen_addr
    }

    pub fn ipv6_enabled(&self) -> bool {
        self.ipv6_enabled
    }

    /// Returns `true` while the primary UDP DNS listener is actively bound and serving.
    /// Checked by `LinuxEnforcer` so `nftables` redirects are torn down immediately if unhealthy.
    pub fn is_healthy(&self) -> bool {
        self.running.load(Ordering::SeqCst) && self.udp_healthy.load(Ordering::SeqCst)
    }

    pub fn update_domains(&self, domains: &BTreeSet<String>) {
        if let Ok(mut guard) = self.blocked.write() {
            guard.clear();
            for d in domains {
                let lower = d.trim().to_ascii_lowercase();
                if !lower.is_empty() {
                    guard.insert(lower);
                }
            }
        }
    }

    pub fn is_blocked(&self, domain: &str) -> bool {
        self.blocked
            .read()
            .map(|set| suffix_match(&domain.to_ascii_lowercase(), &set))
            .unwrap_or(false)
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
        self.udp_healthy.store(false, Ordering::SeqCst);
    }
}

struct InflightGuard(Arc<AtomicUsize>);

impl Drop for InflightGuard {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

#[derive(Clone)]
struct DnsWorkerShared {
    blocked: Arc<RwLock<HashSet<String>>>,
    running: Arc<AtomicBool>,
    inflight: Arc<AtomicUsize>,
    primary_upstream: SocketAddr,
    fallback_upstream: SocketAddr,
}

fn spawn_udp_worker(
    initial_socket: UdpSocket,
    rebind_addr: SocketAddr,
    healthy_flag: Option<Arc<AtomicBool>>,
    shared: DnsWorkerShared,
) {
    thread::spawn(move || {
        let mut current_sock = Some(Arc::new(initial_socket));
        while shared.running.load(Ordering::SeqCst) {
            let Some(sock) = current_sock.take() else {
                // Self-heal: attempt to re-bind the UDP socket if it ever faulted.
                match UdpSocket::bind(rebind_addr) {
                    Ok(rebound) => {
                        let _ = rebound.set_read_timeout(Some(RECV_TIMEOUT));
                        if let Some(ref flag) = healthy_flag {
                            flag.store(true, Ordering::SeqCst);
                        }
                        current_sock = Some(Arc::new(rebound));
                        continue;
                    }
                    Err(_) => {
                        if let Some(ref flag) = healthy_flag {
                            flag.store(false, Ordering::SeqCst);
                        }
                        thread::sleep(Duration::from_millis(200));
                        continue;
                    }
                }
            };

            let step = catch_unwind(AssertUnwindSafe(|| run_udp_loop(&sock, &shared)));

            if !shared.running.load(Ordering::SeqCst) {
                break;
            }
            if step.is_err() {
                eprintln!(
                    "warning: dorabora_daemon DNS UDP loop recovered from panic on {rebind_addr}"
                );
            }
            drop(sock);
            if let Some(ref flag) = healthy_flag {
                flag.store(false, Ordering::SeqCst);
            }
            thread::sleep(Duration::from_millis(50));
        }
        if let Some(ref flag) = healthy_flag {
            flag.store(false, Ordering::SeqCst);
        }
    });
}

fn run_udp_loop(socket: &Arc<UdpSocket>, shared: &DnsWorkerShared) {
    let mut buf = [0u8; MAX_DNS_PACKET];
    let mut consecutive_unexpected_errors: u32 = 0;

    while shared.running.load(Ordering::SeqCst) {
        let (len, peer) = match socket.recv_from(&mut buf) {
            Ok(v) => {
                consecutive_unexpected_errors = 0;
                v
            }
            Err(e) => match e.kind() {
                // Normal idle poll timeout, signal interruption, OR ICMP Port Unreachable
                // from a client that closed its ephemeral DNS port early: NEVER exit!
                io::ErrorKind::WouldBlock
                | io::ErrorKind::TimedOut
                | io::ErrorKind::Interrupted
                | io::ErrorKind::ConnectionRefused
                | io::ErrorKind::ConnectionReset
                | io::ErrorKind::ConnectionAborted => {
                    consecutive_unexpected_errors = 0;
                    continue;
                }
                _ => {
                    consecutive_unexpected_errors = consecutive_unexpected_errors.saturating_add(1);
                    if consecutive_unexpected_errors > 32 {
                        eprintln!("warning: UDP DNS socket error ({e}), triggering re-bind");
                        return;
                    }
                    thread::sleep(Duration::from_millis(10));
                    continue;
                }
            },
        };

        let query = buf[..len].to_vec();
        let parsed_qname = parse_question(&query);
        if parsed_qname.as_deref() == Some("healthcheck.dorabora.invalid") {
            if let Some(reply) = build_nxdomain(&query) {
                let _ = socket.send_to(&reply, peer);
            }
            continue;
        }
        let is_blocked = parsed_qname
            .and_then(|qname| {
                shared
                    .blocked
                    .read()
                    .ok()
                    .map(|set| suffix_match(&qname, &set))
            })
            .unwrap_or(false);

        if is_blocked {
            if let Some(reply) = build_nxdomain(&query) {
                let _ = socket.send_to(&reply, peer);
            }
            continue;
        }

        // Bound concurrent upstream threads and share `Arc<UdpSocket>` (zero FD duplication).
        let active = shared.inflight.fetch_add(1, Ordering::SeqCst);
        if active >= MAX_INFLIGHT_RELAYS {
            shared.inflight.fetch_sub(1, Ordering::SeqCst);
            if let Some(reply) = build_servfail(&query) {
                let _ = socket.send_to(&reply, peer);
            }
            continue;
        }

        let reply_sock = Arc::clone(socket);
        let guard = InflightGuard(Arc::clone(&shared.inflight));
        let primary = shared.primary_upstream;
        let fallback = shared.fallback_upstream;
        thread::spawn(move || {
            let _keep = guard;
            let upstreams = discover_upstreams(primary, fallback);
            if let Some(reply) = relay_upstream(&query, &upstreams) {
                let _ = reply_sock.send_to(&reply, peer);
            } else if let Some(servfail) = build_servfail(&query) {
                let _ = reply_sock.send_to(&servfail, peer);
            }
        });
    }
}

fn spawn_tcp_worker(tcp: TcpListener, shared: DnsWorkerShared) {
    thread::spawn(move || {
        while shared.running.load(Ordering::SeqCst) {
            let res = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                match tcp.accept() {
                    Ok((stream, _)) => {
                        let active = shared.inflight.fetch_add(1, Ordering::SeqCst);
                        if active >= MAX_INFLIGHT_RELAYS {
                            shared.inflight.fetch_sub(1, Ordering::SeqCst);
                            return;
                        }
                        let _ = stream.set_nonblocking(false);
                        let conn_blocked = Arc::clone(&shared.blocked);
                        let guard = InflightGuard(Arc::clone(&shared.inflight));
                        let primary = shared.primary_upstream;
                        let fallback = shared.fallback_upstream;
                        thread::spawn(move || {
                            let _keep = guard;
                            let upstreams = discover_upstreams(primary, fallback);
                            let _ = handle_tcp_dns_client(stream, &conn_blocked, &upstreams);
                        });
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(RECV_TIMEOUT);
                    }
                    // Never kill the TCP listener on transient accept errors (`EINTR`, `ECONNABORTED`, `EMFILE`).
                    Err(_) => {
                        thread::sleep(Duration::from_millis(50));
                    }
                }
            }));
            if res.is_err() {
                thread::sleep(Duration::from_millis(50));
            }
        }
    });
}

/// Starts a local UDP + TCP DNS filter server bound to `bind_addr` (plus `[::1]:port` when
/// `bind_addr` is IPv4 loopback with an explicit port).
pub fn start_dns_filter(
    bind_addr: SocketAddr,
    upstream: SocketAddr,
) -> io::Result<DnsFilterHandle> {
    let socket = UdpSocket::bind(bind_addr)?;
    let listen_addr = socket.local_addr()?;
    socket.set_read_timeout(Some(RECV_TIMEOUT))?;

    let tcp_listener = TcpListener::bind(listen_addr).ok();
    if let Some(ref tcp) = tcp_listener {
        let _ = tcp.set_nonblocking(true);
    }

    // Bind matching IPv6 loopback `[::1]:port` whenever IPv4 loopback is used so `nftables`
    // dual-stack `inet` redirects work identically over IPv6 without `connection refused`.
    let v6_addr = SocketAddr::new(IpAddr::V6(Ipv6Addr::LOCALHOST), listen_addr.port());
    let v6_udp = if listen_addr.is_ipv4() && listen_addr.ip().is_loopback() {
        UdpSocket::bind(v6_addr).ok().inspect(|s| {
            let _ = s.set_read_timeout(Some(RECV_TIMEOUT));
        })
    } else {
        None
    };
    let v6_tcp = if v6_udp.is_some() {
        TcpListener::bind(v6_addr).ok().inspect(|t| {
            let _ = t.set_nonblocking(true);
        })
    } else {
        None
    };
    let ipv6_enabled = v6_udp.is_some();

    let blocked = Arc::new(RwLock::new(HashSet::new()));
    let running = Arc::new(AtomicBool::new(true));
    let udp_healthy = Arc::new(AtomicBool::new(true));
    let inflight = Arc::new(AtomicUsize::new(0));

    let fallback: SocketAddr = DEFAULT_FALLBACK_UPSTREAM
        .parse()
        .expect("valid fallback DNS");

    let shared = DnsWorkerShared {
        blocked: Arc::clone(&blocked),
        running: Arc::clone(&running),
        inflight,
        primary_upstream: upstream,
        fallback_upstream: fallback,
    };

    if let Some(tcp) = tcp_listener {
        spawn_tcp_worker(tcp, shared.clone());
    }
    if let Some(tcp6) = v6_tcp {
        spawn_tcp_worker(tcp6, shared.clone());
    }

    spawn_udp_worker(
        socket,
        listen_addr,
        Some(Arc::clone(&udp_healthy)),
        shared.clone(),
    );

    if let Some(sock6) = v6_udp {
        spawn_udp_worker(sock6, v6_addr, None, shared);
    }

    Ok(DnsFilterHandle {
        listen_addr,
        ipv6_enabled,
        blocked,
        running,
        udp_healthy,
    })
}

fn relay_upstream(query: &[u8], upstreams: &[SocketAddr]) -> Option<Vec<u8>> {
    if query.len() < 12 {
        return None;
    }
    let mut fallback_error: Option<Vec<u8>> = None;
    for &target in upstreams {
        let bind_addr = if target.is_ipv6() {
            "[::]:0"
        } else {
            "0.0.0.0:0"
        };
        let Ok(sock) = UdpSocket::bind(bind_addr) else {
            continue;
        };
        let _ = sock.set_read_timeout(Some(UPSTREAM_TIMEOUT));
        let _ = sock.set_write_timeout(Some(UPSTREAM_TIMEOUT));
        if sock.connect(target).is_err() || sock.send(query).is_err() {
            continue;
        }
        let mut buf = [0u8; MAX_DNS_PACKET];
        if let Ok(len) = sock.recv(&mut buf) {
            if len < 12 || buf[0] != query[0] || buf[1] != query[1] {
                continue;
            }
            let rcode = buf[3] & 0x0f;
            // Fail over to the next upstream on SERVFAIL (2) or REFUSED (5), keeping the reply as fallback.
            if rcode == 2 || rcode == 5 {
                if fallback_error.is_none() {
                    fallback_error = Some(buf[..len].to_vec());
                }
                continue;
            }
            return Some(buf[..len].to_vec());
        }
    }
    fallback_error
}

fn handle_tcp_dns_client(
    mut stream: TcpStream,
    blocked: &Arc<RwLock<HashSet<String>>>,
    upstreams: &[SocketAddr],
) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(UPSTREAM_TIMEOUT));
    let _ = stream.set_write_timeout(Some(UPSTREAM_TIMEOUT));
    // Support RFC 7766 pipelined/reused TCP DNS connections (bounded to 16 queries per connection).
    for _ in 0..16 {
        let mut len_buf = [0u8; 2];
        if stream.read_exact(&mut len_buf).is_err() {
            break;
        }
        let qlen = u16::from_be_bytes(len_buf) as usize;
        if qlen == 0 || qlen > MAX_DNS_PACKET {
            break;
        }
        let mut query = vec![0u8; qlen];
        stream.read_exact(&mut query)?;

        let is_blocked = parse_question(&query)
            .and_then(|qname| blocked.read().ok().map(|set| suffix_match(&qname, &set)))
            .unwrap_or(false);

        let reply = if is_blocked {
            build_nxdomain(&query)
        } else {
            relay_tcp_upstream(&query, upstreams)
                .or_else(|| relay_upstream(&query, upstreams))
                .or_else(|| build_servfail(&query))
        };

        if let Some(pkt) = reply {
            if let Ok(rlen) = u16::try_from(pkt.len()) {
                stream.write_all(&rlen.to_be_bytes())?;
                stream.write_all(&pkt)?;
                stream.flush()?;
            }
        }
    }
    Ok(())
}

fn relay_tcp_upstream(query: &[u8], upstreams: &[SocketAddr]) -> Option<Vec<u8>> {
    let qlen = u16::try_from(query.len()).ok()?;
    for &target in upstreams {
        let Ok(mut upstream) = TcpStream::connect_timeout(&target, UPSTREAM_TIMEOUT) else {
            continue;
        };
        let _ = upstream.set_read_timeout(Some(UPSTREAM_TIMEOUT));
        let _ = upstream.set_write_timeout(Some(UPSTREAM_TIMEOUT));
        if upstream.write_all(&qlen.to_be_bytes()).is_err() || upstream.write_all(query).is_err() {
            continue;
        }
        let mut rlen_buf = [0u8; 2];
        if upstream.read_exact(&mut rlen_buf).is_err() {
            continue;
        }
        let rlen = u16::from_be_bytes(rlen_buf) as usize;
        if rlen == 0 || rlen > 65_535 {
            continue;
        }
        let mut reply = vec![0u8; rlen];
        if upstream.read_exact(&mut reply).is_ok() {
            return Some(reply);
        }
    }
    None
}

/// Builds a standard RFC 1035 recursive DNS query packet (`qtype`: 1=A, 28=AAAA).
fn build_dns_query(host: &str, qtype: u16, tx_id: u16) -> Option<Vec<u8>> {
    let trimmed = host.trim().trim_end_matches('.');
    if trimmed.is_empty() || trimmed.len() > 253 {
        return None;
    }
    let mut pkt = Vec::with_capacity(trimmed.len() + 24);
    pkt.extend_from_slice(&tx_id.to_be_bytes());
    pkt.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
    for label in trimmed.split('.') {
        if label.is_empty() || label.len() > 63 {
            return None;
        }
        pkt.push(label.len() as u8);
        pkt.extend_from_slice(label.as_bytes());
    }
    pkt.push(0);
    pkt.extend_from_slice(&qtype.to_be_bytes());
    pkt.extend_from_slice(&1u16.to_be_bytes()); // IN
    Some(pkt)
}

/// Skips a DNS wire-format name (handling both uncompressed labels and RFC 1035 `0xC0` pointers).
fn skip_dns_name(pkt: &[u8], mut offset: usize) -> Option<usize> {
    let mut hops = 0usize;
    while offset < pkt.len() {
        let len = pkt[offset];
        if len == 0 {
            return Some(offset + 1);
        }
        if (len & 0xC0) == 0xC0 {
            return (offset + 2 <= pkt.len()).then_some(offset + 2);
        }
        if (len & 0xC0) != 0 {
            return None;
        }
        offset += 1 + (len as usize);
        hops += 1;
        if hops > 128 {
            return None;
        }
    }
    None
}

/// Extracts all non-sinkholed `A` (IPv4) and `AAAA` (IPv6) answer IPs from a DNS response packet.
pub fn parse_dns_answer_ips(pkt: &[u8], expected_tx_id: u16) -> Vec<IpAddr> {
    if pkt.len() < 12 {
        return Vec::new();
    }
    if u16::from_be_bytes([pkt[0], pkt[1]]) != expected_tx_id {
        return Vec::new();
    }
    // Check QR=1 (response) and RCODE=0 (NOERROR).
    if (pkt[2] & 0x80) == 0 || (pkt[3] & 0x0F) != 0 {
        return Vec::new();
    }
    let qdcount = u16::from_be_bytes([pkt[4], pkt[5]]) as usize;
    let ancount = u16::from_be_bytes([pkt[6], pkt[7]]) as usize;
    let mut offset = 12usize;
    for _ in 0..qdcount {
        let Some(next) = skip_dns_name(pkt, offset) else {
            return Vec::new();
        };
        if next + 4 > pkt.len() {
            return Vec::new();
        }
        offset = next + 4;
    }
    let mut ips = Vec::new();
    for _ in 0..ancount {
        let Some(next) = skip_dns_name(pkt, offset) else {
            break;
        };
        if next + 10 > pkt.len() {
            break;
        }
        let rtype = u16::from_be_bytes([pkt[next], pkt[next + 1]]);
        let rclass = u16::from_be_bytes([pkt[next + 2], pkt[next + 3]]);
        let rdlen = u16::from_be_bytes([pkt[next + 8], pkt[next + 9]]) as usize;
        let rdata_start = next + 10;
        let rdata_end = rdata_start + rdlen;
        if rdata_end > pkt.len() {
            break;
        }
        if rclass == 1 {
            match (rtype, rdlen) {
                (1, 4) => {
                    let ip = IpAddr::V4(Ipv4Addr::new(
                        pkt[rdata_start],
                        pkt[rdata_start + 1],
                        pkt[rdata_start + 2],
                        pkt[rdata_start + 3],
                    ));
                    if !ip.is_unspecified() && !ip.is_loopback() && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
                (28, 16) => {
                    let mut octets = [0u8; 16];
                    octets.copy_from_slice(&pkt[rdata_start..rdata_end]);
                    let ip = IpAddr::V6(Ipv6Addr::from(octets));
                    if !ip.is_unspecified() && !ip.is_loopback() && !ips.contains(&ip) {
                        ips.push(ip);
                    }
                }
                _ => {}
            }
        }
        offset = rdata_end;
    }
    ips
}

type DnsCache = RwLock<HashMap<String, (Instant, Vec<IpAddr>)>>;

/// Resolves `host` directly against upstream DNS servers (bypassing `/etc/hosts` and local DNS
/// sinkholes) so the daemon's embedded browser proxy can reach feed-controlled sites like YouTube
/// even when `/etc/hosts` maps them to `0.0.0.0` for all other browsers/apps.
pub fn resolve_host_upstream(host: &str) -> Vec<IpAddr> {
    static CACHE: OnceLock<DnsCache> = OnceLock::new();
    static TX_SEQ: AtomicUsize = AtomicUsize::new(0x1337);

    let key = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if key.is_empty() {
        return Vec::new();
    }
    let cache = CACHE.get_or_init(|| RwLock::new(HashMap::new()));
    if let Ok(guard) = cache.read() {
        if let Some((expires_at, ips)) = guard.get(&key) {
            if Instant::now() < *expires_at && !ips.is_empty() {
                return ips.clone();
            }
        }
    }

    let primary: SocketAddr = DEFAULT_PRIMARY_UPSTREAM.parse().unwrap();
    let fallback: SocketAddr = DEFAULT_FALLBACK_UPSTREAM.parse().unwrap();
    let upstreams = discover_upstreams(primary, fallback);

    let mut resolved = Vec::new();
    for qtype in [1u16, 28u16] {
        let tx_id = (TX_SEQ.fetch_add(1, Ordering::Relaxed) & 0xFFFF) as u16;
        let Some(query) = build_dns_query(&key, qtype, tx_id) else {
            continue;
        };
        let reply = relay_upstream(&query, &upstreams)
            .filter(|pkt| pkt.len() >= 12 && (pkt[2] & 0x02) == 0)
            .or_else(|| relay_tcp_upstream(&query, &upstreams));
        if let Some(pkt) = reply {
            for ip in parse_dns_answer_ips(&pkt, tx_id) {
                if !resolved.contains(&ip) {
                    resolved.push(ip);
                }
            }
        }
        // Prefer IPv4 first; if we already have IPv4 addresses, skip extra AAAA latency.
        if qtype == 1 && !resolved.is_empty() {
            break;
        }
    }

    if !resolved.is_empty() {
        if let Ok(mut guard) = cache.write() {
            if guard.len() >= RESOLVE_CACHE_MAX {
                let now = Instant::now();
                guard.retain(|_, (exp, _)| *exp > now);
                if guard.len() >= RESOLVE_CACHE_MAX {
                    guard.clear();
                }
            }
            guard.insert(key, (Instant::now() + RESOLVE_CACHE_TTL, resolved.clone()));
        }
    }
    resolved
}

#[cfg(test)]
mod tests {
    use super::*;

    fn make_dns_query(domain: &str, tx_id: u16) -> Vec<u8> {
        let mut pkt = Vec::new();
        pkt.extend_from_slice(&tx_id.to_be_bytes());
        pkt.extend_from_slice(&[0x01, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        for label in domain.split('.') {
            pkt.push(label.len() as u8);
            pkt.extend_from_slice(label.as_bytes());
        }
        pkt.push(0);
        pkt.extend_from_slice(&[0x00, 0x01, 0x00, 0x01]);
        pkt
    }

    #[test]
    fn udp_dns_filter_survives_closed_client_socket_icmp_error() {
        // Bind a dummy local upstream UDP server that answers after 40ms so the impatient
        // client socket has already closed, triggering loopback ICMP Port Unreachable!
        let upstream_sock = UdpSocket::bind("127.0.0.1:0").expect("bind dummy upstream");
        let upstream_addr = upstream_sock.local_addr().unwrap();
        let upstream_running = Arc::new(AtomicBool::new(true));
        let up_flag = Arc::clone(&upstream_running);
        thread::spawn(move || {
            let _ = upstream_sock.set_read_timeout(Some(Duration::from_millis(200)));
            let mut buf = [0u8; 512];
            while up_flag.load(Ordering::SeqCst) {
                if let Ok((len, peer)) = upstream_sock.recv_from(&mut buf) {
                    thread::sleep(Duration::from_millis(40));
                    let mut reply = buf[..len].to_vec();
                    if reply.len() >= 4 {
                        reply[2] |= 0x80;
                        reply[3] = 0x80;
                    }
                    let _ = upstream_sock.send_to(&reply, peer);
                }
            }
        });

        let dns = start_dns_filter("127.0.0.1:0".parse().unwrap(), upstream_addr)
            .expect("start dns filter");
        let mut blocked = BTreeSet::new();
        blocked.insert("x.com".to_string());
        dns.update_domains(&blocked);

        // 1. Impatient client sends an allowed query and immediately closes its UDP socket
        //    before the 40ms upstream reply comes back -> generates ICMP Port Unreachable!
        for i in 0..5 {
            let ephemeral = UdpSocket::bind("127.0.0.1:0").unwrap();
            let q = make_dns_query("example.org", 100 + i);
            ephemeral.send_to(&q, dns.listen_addr()).unwrap();
            drop(ephemeral);
        }
        thread::sleep(Duration::from_millis(120));

        // 2. DNS filter MUST still be 100% healthy and responsive!
        assert!(
            dns.is_healthy(),
            "DNS filter must stay healthy after ICMP errors"
        );

        let client = UdpSocket::bind("127.0.0.1:0").unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(1)))
            .unwrap();

        let blocked_q = make_dns_query("api.x.com", 0x4242);
        client.send_to(&blocked_q, dns.listen_addr()).unwrap();
        let mut resp = [0u8; 512];
        let (rlen, _) = client
            .recv_from(&mut resp)
            .expect("DNS filter must still answer after closed-client ICMP errors");
        assert!(rlen >= 12);
        assert_eq!(&resp[0..2], &[0x42, 0x42]);
        assert_eq!(resp[3] & 0x0F, 3, "blocked domain must return NXDOMAIN");

        dns.stop();
        upstream_running.store(false, Ordering::SeqCst);
    }

    #[test]
    fn parses_compressed_cname_and_a_aaaa_dns_answers() {
        let tx_id = 0xBEEF;
        let mut pkt = build_dns_query("www.youtube.com", 1, tx_id).unwrap();
        // Mark as standard response with 3 answers: CNAME, sinkholed 0.0.0.0 A, real A.
        pkt[2] = 0x81;
        pkt[3] = 0x80;
        pkt[6] = 0x00;
        pkt[7] = 0x03;

        // Answer 1: compressed name pointer (0xC00C) -> CNAME "yt.google.com"
        pkt.extend_from_slice(&[0xC0, 0x0C, 0x00, 0x05, 0x00, 0x01, 0, 0, 0, 60, 0x00, 0x04]);
        pkt.extend_from_slice(&[2, b'y', b't', 0]);

        // Answer 2: compressed name pointer -> A 0.0.0.0 (must be ignored!)
        pkt.extend_from_slice(&[0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0, 0, 0, 60, 0x00, 0x04]);
        pkt.extend_from_slice(&[0, 0, 0, 0]);

        // Answer 3: compressed name pointer -> A 142.250.74.206
        pkt.extend_from_slice(&[0xC0, 0x0C, 0x00, 0x01, 0x00, 0x01, 0, 0, 0, 60, 0x00, 0x04]);
        pkt.extend_from_slice(&[142, 250, 74, 206]);

        let ips = parse_dns_answer_ips(&pkt, tx_id);
        assert_eq!(ips, vec![IpAddr::V4(Ipv4Addr::new(142, 250, 74, 206))]);
    }
}
