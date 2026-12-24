//! Authenticated loopback HTTP/CONNECT proxy for the Dorabora embedded browser.
//!
//! Because `dorabora_daemon` runs as `root` (exempt from the `nftables` non-root DNS redirect),
//! routing the embedded browser through this proxy lets it open feed-controlled sites (e.g.
//! `x.com` with only its feed hidden) while every other browser/app on the PC gets NXDOMAIN.
//! Whole-site blocks and imported blocklists are still hard-blocked here too.
//!
//! The proxy runs on loopback (`127.0.0.1`) without credentials so Chromium tabs route
//! seamlessly through `http://127.0.0.1:<port>` without `407` authentication prompts. Access
//! control stays at the hard-block check below plus the loopback-only bind; the system-wide DNS
//! sinkhole still forces other apps through NXDOMAIN.

use std::io::{self, BufRead, BufReader, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream, ToSocketAddrs};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use dorabora_core::time;

use crate::dns::resolve_host_upstream;
use crate::DaemonState;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ACCEPT_POLL: Duration = Duration::from_millis(200);

/// Live handle to the authenticated browser proxy server.
#[derive(Clone)]
pub struct BrowserProxyHandle {
    listen_addr: SocketAddr,
    running: Arc<AtomicBool>,
}

impl BrowserProxyHandle {
    pub fn listen_addr(&self) -> SocketAddr {
        self.listen_addr
    }

    /// Full proxy URL (`http://127.0.0.1:<port>`) for the embedded Chromium browser.
    pub fn proxy_url(&self) -> String {
        format!("http://{}", self.listen_addr)
    }

    pub fn stop(&self) {
        self.running.store(false, Ordering::SeqCst);
    }
}

/// Starts the loopback HTTP/CONNECT proxy bound to `bind_addr`.
pub fn start_browser_proxy(
    bind_addr: SocketAddr,
    state: Arc<Mutex<DaemonState>>,
) -> io::Result<BrowserProxyHandle> {
    let listener = TcpListener::bind(bind_addr)?;
    let listen_addr = listener.local_addr()?;
    listener.set_nonblocking(true)?;

    let running = Arc::new(AtomicBool::new(true));

    let handle = BrowserProxyHandle {
        listen_addr,
        running: Arc::clone(&running),
    };

    thread::spawn(move || {
        while running.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let conn_state = Arc::clone(&state);
                    thread::spawn(move || {
                        let _ = handle_client(stream, &conn_state);
                    });
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(ACCEPT_POLL);
                }
                Err(e) => {
                    eprintln!("dorabora_daemon browser proxy accept error (retrying): {e}");
                    thread::sleep(ACCEPT_POLL);
                }
            }
        }
    });

    Ok(handle)
}

fn handle_client(mut client: TcpStream, state: &Arc<Mutex<DaemonState>>) -> io::Result<()> {
    let _ = client.set_read_timeout(Some(CONNECT_TIMEOUT));
    let mut reader = BufReader::new(client.try_clone()?);

    let mut request_line = String::new();
    if reader.read_line(&mut request_line)? == 0 {
        return Ok(());
    }
    let parts: Vec<&str> = request_line.split_whitespace().collect();
    if parts.len() < 3 {
        let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
        return Ok(());
    }
    let method = parts[0];
    let target = parts[1];
    let version = parts[2];

    let mut headers = Vec::new();
    let mut total_header_bytes = 0usize;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        total_header_bytes += line.len();
        if headers.len() >= 128 || total_header_bytes > 32_768 {
            let _ = client.write_all(b"HTTP/1.1 431 Request Header Fields Too Large\r\n\r\n");
            return Ok(());
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, _val)) = trimmed.split_once(':') {
            // Strip hop-by-hop proxy/connection headers so persistent sockets are never reused across hosts.
            if name.eq_ignore_ascii_case("proxy-authorization")
                || name.eq_ignore_ascii_case("proxy-connection")
                || name.eq_ignore_ascii_case("connection")
            {
                continue;
            }
        }
        headers.push(line);
    }

    let (host, port, upstream_path) = if method.eq_ignore_ascii_case("CONNECT") {
        let (h, p) = parse_authority(target, 443);
        (h, p, None)
    } else {
        let Some((h, p, path)) = parse_http_url(target) else {
            let _ = client.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n");
            return Ok(());
        };
        (h, p, Some(path))
    };

    let blocked = state
        .lock()
        .map(|mut guard| {
            let (_, matured) = guard.store.mature_with_events(time::now_ms());
            if !matured.is_empty() {
                guard.record_matured_rule_changes(&matured);
                let _ = guard.store.save_to_file(&guard.state_path);
            }
            let is_blocked = guard
                .store
                .is_host_hard_blocked_in_browser(&host, time::now_minute_of_day());
            if is_blocked {
                guard.record_block_hit("daemon_proxy", Some(&host), None);
            }
            is_blocked
        })
        .unwrap_or(false);

    if blocked {
        let _ = client.write_all(
            b"HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 19\r\n\r\nBlocked by Dorabora",
        );
        return Ok(());
    }

    let mut upstream = match connect_upstream(&host, port) {
        Ok(s) => s,
        Err(_) => {
            let _ = client.write_all(b"HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
            return Ok(());
        }
    };

    let _ = client.set_read_timeout(None);
    if method.eq_ignore_ascii_case("CONNECT") {
        client.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")?;
        client.flush()?;
    } else if let Some(path) = upstream_path {
        write!(upstream, "{method} {path} {version}\r\n")?;
        for h in &headers {
            upstream.write_all(h.as_bytes())?;
        }
        upstream.write_all(b"Connection: close\r\n\r\n")?;
        upstream.flush()?;
    }

    let buffered = reader.buffer().to_vec();
    if !buffered.is_empty() {
        upstream.write_all(&buffered)?;
    }

    let mut client_read = client.try_clone()?;
    let mut upstream_write = upstream.try_clone()?;
    let t = thread::spawn(move || {
        let _ = io::copy(&mut client_read, &mut upstream_write);
        let _ = upstream_write.shutdown(std::net::Shutdown::Write);
    });

    let _ = io::copy(&mut upstream, &mut client);
    let _ = client.shutdown(std::net::Shutdown::Write);
    let _ = t.join();
    Ok(())
}

fn parse_authority(authority: &str, default_port: u16) -> (String, u16) {
    let host_port = authority.rsplit('@').next().unwrap_or(authority);
    if let Some(rest) = host_port.strip_prefix('[') {
        if let Some((host, tail)) = rest.split_once(']') {
            let port = tail
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(default_port);
            return (host.trim().trim_end_matches('.').to_string(), port);
        }
    }
    if let Some((h, p)) = host_port.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.trim().trim_end_matches('.').to_string(), port);
        }
    }
    (
        host_port.trim().trim_end_matches('.').to_string(),
        default_port,
    )
}

fn parse_http_url(url: &str) -> Option<(String, u16, String)> {
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))?;
    let default_port = if url.starts_with("https://") { 443 } else { 80 };
    let (authority, path) = match rest.find('/') {
        Some(idx) => (&rest[..idx], &rest[idx..]),
        None => (rest, "/"),
    };
    let (host, port) = parse_authority(authority, default_port);
    if host.is_empty() {
        return None;
    }
    Some((host, port, path.to_string()))
}

fn is_explicit_local_host(host: &str) -> bool {
    let lower = host.trim().to_ascii_lowercase();
    lower == "localhost" || lower.ends_with(".localhost")
}

/// Drops `/etc/hosts` sinkhole addresses (`0.0.0.0`, `::`, loopback) for public domains so
/// `connect_upstream` falls back to real upstream DNS (`resolve_host_upstream`).
fn filter_non_sinkholed_addrs(
    addrs: impl IntoIterator<Item = SocketAddr>,
    allow_loopback: bool,
) -> Vec<SocketAddr> {
    let mut out = Vec::new();
    for addr in addrs {
        let ip = addr.ip();
        if ip.is_unspecified() {
            continue;
        }
        if !allow_loopback && ip.is_loopback() {
            continue;
        }
        if !out.contains(&addr) {
            out.push(addr);
        }
    }
    // Prefer IPv4 first so hosts without global IPv6 routing never stall on dead AAAA addresses.
    out.sort_by_key(|a| if a.is_ipv4() { 0 } else { 1 });
    out
}

fn connect_upstream(host: &str, port: u16) -> io::Result<TcpStream> {
    if let Ok(ip) = host.parse::<IpAddr>() {
        return TcpStream::connect_timeout(&SocketAddr::new(ip, port), CONNECT_TIMEOUT);
    }

    let allow_loopback = is_explicit_local_host(host);
    let mut candidates = (host, port)
        .to_socket_addrs()
        .map(|iter| filter_non_sinkholed_addrs(iter, allow_loopback))
        .unwrap_or_default();

    // When `/etc/hosts` or local DNS sinkholes a controlled domain (e.g. `0.0.0.0 youtube.com`
    // for feed-only rules), resolve directly against upstream DNS bypassing `/etc/hosts`.
    if candidates.is_empty() && !allow_loopback {
        candidates = resolve_host_upstream(host)
            .into_iter()
            .map(|ip| SocketAddr::new(ip, port))
            .collect();
    }

    let mut last_err = io::Error::new(
        io::ErrorKind::AddrNotAvailable,
        format!("unable to resolve upstream host {host}"),
    );
    for addr in candidates {
        match TcpStream::connect_timeout(&addr, CONNECT_TIMEOUT) {
            Ok(stream) => return Ok(stream),
            Err(e) => last_err = e,
        }
    }
    Err(last_err)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn filter_drops_etc_hosts_sinkholes_for_public_domains() {
        let raw: Vec<SocketAddr> = vec![
            "0.0.0.0:443".parse().unwrap(),
            "[::]:443".parse().unwrap(),
            "127.0.0.1:443".parse().unwrap(),
        ];
        assert!(
            filter_non_sinkholed_addrs(raw.clone(), false).is_empty(),
            "sinkholed /etc/hosts addresses must trigger upstream DNS lookup"
        );
        let local = filter_non_sinkholed_addrs(raw, true);
        assert_eq!(local, vec!["127.0.0.1:443".parse().unwrap()]);
    }
}
