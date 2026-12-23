//! Authenticated loopback HTTP/CONNECT proxy for the TSTFAASAOPWSW embedded browser.
//!
//! Because `tst_daemon` runs as `root` (exempt from the `nftables` non-root DNS redirect),
//! routing the embedded browser through this proxy lets it open feed-controlled sites (e.g.
//! `x.com` with only its feed hidden) while every other browser/app on the PC gets NXDOMAIN.
//! Whole-site blocks and imported blocklists are still hard-blocked here too.
//!
//! The proxy runs on loopback (`127.0.0.1`) without credentials so Chromium tabs route
//! seamlessly through `http://127.0.0.1:<port>` without `407` authentication prompts. Access
//! control stays at the hard-block check below plus the loopback-only bind; the system-wide DNS
//! sinkhole still forces other apps through NXDOMAIN.

use std::io::{self, BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tst_core::time;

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
                    eprintln!("tst_daemon browser proxy accept error (retrying): {e}");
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
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, _val)) = trimmed.split_once(':') {
            // Strip hop-by-hop proxy headers; never forward them upstream.
            if name.eq_ignore_ascii_case("proxy-authorization")
                || name.eq_ignore_ascii_case("proxy-connection")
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
            guard.store.mature();
            guard
                .store
                .is_host_hard_blocked_in_browser(&host, time::now_minute_of_day())
        })
        .unwrap_or(false);

    if blocked {
        let _ = client.write_all(
            b"HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain\r\nContent-Length: 24\r\n\r\nBlocked by TSTFAASAOPWSW",
        );
        return Ok(());
    }

    let mut upstream = match TcpStream::connect((host.as_str(), port)) {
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
        upstream.write_all(b"\r\n")?;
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
    if let Some(rest) = authority.strip_prefix('[') {
        if let Some((host, tail)) = rest.split_once(']') {
            let port = tail
                .strip_prefix(':')
                .and_then(|p| p.parse::<u16>().ok())
                .unwrap_or(default_port);
            return (host.to_string(), port);
        }
    }
    if let Some((h, p)) = authority.rsplit_once(':') {
        if let Ok(port) = p.parse::<u16>() {
            return (h.to_string(), port);
        }
    }
    (authority.to_string(), default_port)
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
