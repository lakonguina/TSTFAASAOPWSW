//! Authenticated loopback HTTP/CONNECT proxy for the TSTFAASAOPWSW embedded browser.
//!
//! Because `tst_daemon` runs as `root` (exempt from the `nftables` non-root DNS redirect),
//! routing the embedded browser through this proxy lets it open feed-controlled sites (e.g.
//! `x.com` with only its feed hidden) while every other browser/app on the PC gets NXDOMAIN.
//! Whole-site blocks and imported blocklists are still hard-blocked here too.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tst_core::time;

use crate::DaemonState;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const ACCEPT_POLL: Duration = Duration::from_millis(200);

/// Live handle to the authenticated browser proxy server.
#[derive(Clone)]
pub struct BrowserProxyHandle {
    listen_addr: SocketAddr,
    token: String,
    running: Arc<AtomicBool>,
}

impl BrowserProxyHandle {
    pub fn listen_addr(&self) -> SocketAddr {
        self.listen_addr
    }

    /// Full proxy URL (`http://tst:<token>@127.0.0.1:<port>`) for WebKitGTK `http_proxy`.
    pub fn proxy_url(&self) -> String {
        format!("http://tst:{}@{}", self.token, self.listen_addr)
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

    let token = generate_token();
    let expected_auth = format!("Basic {}", base64_encode(format!("tst:{token}").as_bytes()));
    let running = Arc::new(AtomicBool::new(true));

    let handle = BrowserProxyHandle {
        listen_addr,
        token,
        running: Arc::clone(&running),
    };

    thread::spawn(move || {
        while running.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let _ = stream.set_nonblocking(false);
                    let conn_state = Arc::clone(&state);
                    let auth = expected_auth.clone();
                    thread::spawn(move || {
                        let _ = handle_client(stream, &conn_state, &auth);
                    });
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(ACCEPT_POLL);
                }
                Err(_) => break,
            }
        }
    });

    Ok(handle)
}

fn handle_client(
    mut client: TcpStream,
    state: &Arc<Mutex<DaemonState>>,
    expected_auth: &str,
) -> io::Result<()> {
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
    let mut authorized = false;
    loop {
        let mut line = String::new();
        if reader.read_line(&mut line)? == 0 {
            break;
        }
        let trimmed = line.trim_end_matches(&['\r', '\n'][..]);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, val)) = trimmed.split_once(':') {
            if name.eq_ignore_ascii_case("proxy-authorization") {
                if val.trim() == expected_auth {
                    authorized = true;
                }
                continue;
            }
            if name.eq_ignore_ascii_case("proxy-connection") {
                continue;
            }
        }
        headers.push(line);
    }

    if !authorized {
        let _ = client.write_all(
            b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"tst\"\r\nContent-Length: 0\r\n\r\n",
        );
        return Ok(());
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

fn generate_token() -> String {
    let mut bytes = [0u8; 16];
    let filled = File::open("/dev/urandom")
        .and_then(|mut f| f.read_exact(&mut bytes))
        .is_ok();
    if !filled {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        bytes[..16].copy_from_slice(&nanos.to_le_bytes());
    }
    let mut hex = String::with_capacity(32);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(hex, "{b:02x}");
    }
    hex
}

fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3F) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}
