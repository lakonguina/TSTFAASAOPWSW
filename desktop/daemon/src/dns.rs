//! Local UDP DNS filter server mirroring Android's `DnsPacket` + `DnsFilter`.
//!
//! Answers queries for controlled or imported-blocklist domains with `NXDOMAIN`
//! (`O(labels)` via `tst_core::suffix_match`), and relays all other queries to
//! upstream resolvers (`1.1.1.1:53` with `8.8.8.8:53` fallback).

use std::collections::{BTreeSet, HashSet};
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream, UdpSocket};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, RwLock};
use std::thread;
use std::time::Duration;

use tst_core::suffix_match;

const DEFAULT_FALLBACK_UPSTREAM: &str = "8.8.8.8:53";
const UPSTREAM_TIMEOUT: Duration = Duration::from_secs(2);
const RECV_TIMEOUT: Duration = Duration::from_millis(250);
const MAX_DNS_PACKET: usize = 4096;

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
        // Compression pointers are not expected in the question section.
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

/// Live handle to a running UDP DNS filter server.
#[derive(Clone)]
pub struct DnsFilterHandle {
    listen_addr: SocketAddr,
    blocked: Arc<RwLock<HashSet<String>>>,
    running: Arc<AtomicBool>,
}

impl DnsFilterHandle {
    pub fn listen_addr(&self) -> SocketAddr {
        self.listen_addr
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
    }
}

/// Starts a local UDP + TCP DNS filter server bound to `bind_addr`.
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

    let blocked = Arc::new(RwLock::new(HashSet::new()));
    let running = Arc::new(AtomicBool::new(true));

    let handle = DnsFilterHandle {
        listen_addr,
        blocked: Arc::clone(&blocked),
        running: Arc::clone(&running),
    };

    let fallback: SocketAddr = DEFAULT_FALLBACK_UPSTREAM
        .parse()
        .expect("valid fallback DNS");

    if let Some(tcp) = tcp_listener {
        let tcp_blocked = Arc::clone(&blocked);
        let tcp_running = Arc::clone(&running);
        thread::spawn(move || {
            while tcp_running.load(Ordering::SeqCst) {
                match tcp.accept() {
                    Ok((stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let conn_blocked = Arc::clone(&tcp_blocked);
                        thread::spawn(move || {
                            let _ =
                                handle_tcp_dns_client(stream, &conn_blocked, upstream, fallback);
                        });
                    }
                    Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                        thread::sleep(RECV_TIMEOUT);
                    }
                    Err(_) => break,
                }
            }
        });
    }

    thread::spawn(move || {
        let mut buf = [0u8; MAX_DNS_PACKET];
        while running.load(Ordering::SeqCst) {
            let (len, peer) = match socket.recv_from(&mut buf) {
                Ok(v) => v,
                Err(e)
                    if e.kind() == io::ErrorKind::WouldBlock
                        || e.kind() == io::ErrorKind::TimedOut =>
                {
                    continue;
                }
                Err(_) => break,
            };

            let query = buf[..len].to_vec();
            let is_blocked = parse_question(&query)
                .and_then(|qname| blocked.read().ok().map(|set| suffix_match(&qname, &set)))
                .unwrap_or(false);

            if is_blocked {
                if let Some(reply) = build_nxdomain(&query) {
                    let _ = socket.send_to(&reply, peer);
                }
                continue;
            }

            if let Ok(reply_sock) = socket.try_clone() {
                thread::spawn(move || {
                    if let Some(reply) = relay_upstream(&query, upstream, fallback) {
                        let _ = reply_sock.send_to(&reply, peer);
                    }
                });
            }
        }
    });

    Ok(handle)
}

fn relay_upstream(query: &[u8], primary: SocketAddr, fallback: SocketAddr) -> Option<Vec<u8>> {
    for target in [primary, fallback] {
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
        if sock.send_to(query, target).is_err() {
            continue;
        }
        let mut buf = [0u8; MAX_DNS_PACKET];
        if let Ok((len, _)) = sock.recv_from(&mut buf) {
            return Some(buf[..len].to_vec());
        }
    }
    None
}

fn handle_tcp_dns_client(
    mut stream: TcpStream,
    blocked: &Arc<RwLock<HashSet<String>>>,
    primary: SocketAddr,
    fallback: SocketAddr,
) -> io::Result<()> {
    let _ = stream.set_read_timeout(Some(UPSTREAM_TIMEOUT));
    let _ = stream.set_write_timeout(Some(UPSTREAM_TIMEOUT));
    let mut len_buf = [0u8; 2];
    stream.read_exact(&mut len_buf)?;
    let qlen = u16::from_be_bytes(len_buf) as usize;
    if qlen == 0 || qlen > MAX_DNS_PACKET {
        return Ok(());
    }
    let mut query = vec![0u8; qlen];
    stream.read_exact(&mut query)?;

    let is_blocked = parse_question(&query)
        .and_then(|qname| blocked.read().ok().map(|set| suffix_match(&qname, &set)))
        .unwrap_or(false);

    let reply = if is_blocked {
        build_nxdomain(&query)
    } else {
        relay_tcp_upstream(&query, primary, fallback)
            .or_else(|| relay_upstream(&query, primary, fallback))
    };

    if let Some(pkt) = reply {
        if let Ok(rlen) = u16::try_from(pkt.len()) {
            stream.write_all(&rlen.to_be_bytes())?;
            stream.write_all(&pkt)?;
            stream.flush()?;
        }
    }
    Ok(())
}

fn relay_tcp_upstream(query: &[u8], primary: SocketAddr, fallback: SocketAddr) -> Option<Vec<u8>> {
    let qlen = u16::try_from(query.len()).ok()?;
    for target in [primary, fallback] {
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
