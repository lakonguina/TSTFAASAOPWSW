use std::collections::HashSet;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream, UdpSocket};
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use tst_core::{time, ScheduleKeys, Store, Window};
use tst_daemon::dns::{parse_question, start_dns_filter};
use tst_daemon::enforcer::{LinuxEnforcer, PlatformEnforcer};
use tst_daemon::protocol::{Request, Response};
use tst_daemon::proxy::start_browser_proxy;
use tst_daemon::usage::meter_apps_with_snapshot;
use tst_daemon::{bind_socket, handle_connection, DaemonState};

fn send_req(stream: &mut UnixStream, req: &Request) -> Response {
    let mut line = serde_json::to_string(req).unwrap();
    line.push('\n');
    stream.write_all(line.as_bytes()).unwrap();
    stream.flush().unwrap();
    let mut reader = BufReader::new(stream.try_clone().unwrap());
    let mut resp = String::new();
    reader.read_line(&mut resp).unwrap();
    serde_json::from_str(&resp).unwrap()
}

fn build_dns_query(tx_id: u16, domain: &str) -> Vec<u8> {
    let mut pkt = vec![
        (tx_id >> 8) as u8,
        (tx_id & 0xFF) as u8,
        0x01,
        0x00, // standard query, RD=1
        0x00,
        0x01, // QDCOUNT=1
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
        0x00,
    ];
    for label in domain.split('.') {
        pkt.push(label.len() as u8);
        pkt.extend_from_slice(label.as_bytes());
    }
    pkt.push(0); // root label
    pkt.extend_from_slice(&[0x00, 0x01, 0x00, 0x01]); // QTYPE=A, QCLASS=IN
    pkt
}

#[test]
fn unix_socket_ipc_roundtrip_and_hosts_enforcement() {
    let dir = std::env::temp_dir().join(format!("tst_daemon_test_{}", time::now_ms()));
    std::fs::create_dir_all(&dir).unwrap();
    let state_path = dir.join("state.json");
    let sock_path = dir.join("daemon.sock");
    let hosts_path = dir.join("hosts");
    std::fs::write(&hosts_path, "127.0.0.1 localhost\n").unwrap();

    let enforcer = Box::new(LinuxEnforcer::new(false, Some(hosts_path.clone())));
    let state = Arc::new(Mutex::new(DaemonState::new(
        Store::new(),
        state_path.clone(),
        enforcer,
    )));
    let listener = bind_socket(&sock_path).unwrap();

    let server_state = Arc::clone(&state);
    thread::spawn(move || {
        if let Ok((stream, _)) = listener.accept() {
            let _ = handle_connection(stream, server_state);
        }
    });

    let mut client = UnixStream::connect(&sock_path).unwrap();
    assert!(matches!(
        send_req(&mut client, &Request::Ping),
        Response::Pong
    ));

    let resp = send_req(
        &mut client,
        &Request::BlockWeb {
            pattern: "x.com".into(),
        },
    );
    match resp {
        Response::Snapshot { snapshot } => assert!(snapshot.blocked_web.contains("x.com")),
        other => panic!("unexpected response: {other:?}"),
    }

    let check = send_req(
        &mut client,
        &Request::CheckUrl {
            url: "https://x.com/home".into(),
        },
    );
    assert!(matches!(check, Response::UrlCheck { blocked: true }));

    let hosts = std::fs::read_to_string(&hosts_path).unwrap();
    assert!(hosts.contains("127.0.0.1 localhost"));
    assert!(hosts.contains("0.0.0.0 x.com"));
    assert!(state_path.exists());

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn dns_filter_blocks_controlled_domains_with_nxdomain() {
    // Mock upstream DNS that answers NOERROR (RCODE=0) for any forwarded query.
    let upstream = UdpSocket::bind("127.0.0.1:0").unwrap();
    let upstream_addr = upstream.local_addr().unwrap();
    upstream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    thread::spawn(move || {
        let mut buf = [0u8; 512];
        if let Ok((len, peer)) = upstream.recv_from(&mut buf) {
            let mut reply = buf[..len].to_vec();
            reply[2] |= 0x80; // QR = 1
            reply[3] = 0x80; // RA = 1, RCODE = 0 (NOERROR)
            let _ = upstream.send_to(&reply, peer);
        }
    });

    let dns_handle = start_dns_filter("127.0.0.1:0".parse().unwrap(), upstream_addr).unwrap();
    let mut enforcer = LinuxEnforcer::new(true, None).with_dns(dns_handle.clone(), false);

    let mut store = Store::new();
    store.enable_element("x.com|Feed");
    let list_id = store.create_list("No bad", Some("https://example.org/hosts".into()));
    store.set_import_domains(&list_id, vec!["bad.com".to_string()]);
    let plan = store.reconcile();
    let report = enforcer.apply(&plan).unwrap();
    assert!(report.dns_domains_loaded >= 2);

    let client = UdpSocket::bind("127.0.0.1:0").unwrap();
    client
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();

    // Feed-controlled domain -> NXDOMAIN for non-browser apps
    let q1 = build_dns_query(0x1234, "sub.x.com");
    assert_eq!(parse_question(&q1).as_deref(), Some("sub.x.com"));
    client.send_to(&q1, dns_handle.listen_addr()).unwrap();
    let mut r1 = [0u8; 512];
    let (n1, _) = client.recv_from(&mut r1).unwrap();
    assert!(n1 >= 12);
    assert_eq!(r1[3] & 0x0F, 3); // NXDOMAIN

    // Imported blocklist domain -> NXDOMAIN
    let q2 = build_dns_query(0x5678, "cdn.bad.com");
    client.send_to(&q2, dns_handle.listen_addr()).unwrap();
    let mut r2 = [0u8; 512];
    let (n2, _) = client.recv_from(&mut r2).unwrap();
    assert!(n2 >= 12);
    assert_eq!(r2[3] & 0x0F, 3); // NXDOMAIN

    // Uncontrolled domain -> relayed upstream -> NOERROR
    let q3 = build_dns_query(0x9ABC, "allowed.org");
    client.send_to(&q3, dns_handle.listen_addr()).unwrap();
    let mut r3 = [0u8; 512];
    let (n3, _) = client.recv_from(&mut r3).unwrap();
    assert!(n3 >= 12);
    assert_eq!(r3[3] & 0x0F, 0); // NOERROR

    dns_handle.stop();
}

#[test]
fn browser_proxy_enforces_auth_and_hard_blocks_only() {
    // Local TCP echo target representing an allowed upstream server.
    let echo = TcpListener::bind("127.0.0.1:0").unwrap();
    let echo_addr = echo.local_addr().unwrap();
    thread::spawn(move || {
        if let Ok((mut s, _)) = echo.accept() {
            let mut buf = [0u8; 16];
            if let Ok(n) = s.read(&mut buf) {
                let _ = s.write_all(&buf[..n]);
            }
        }
    });

    let mut store = Store::new();
    store.block_web("blocked.com");
    store.enable_element("x.com|Feed");

    let state = Arc::new(Mutex::new(DaemonState::new(
        store,
        std::env::temp_dir().join("tst_proxy_test_state.json"),
        Box::new(LinuxEnforcer::new(true, None)),
    )));

    let proxy = start_browser_proxy("127.0.0.1:0".parse().unwrap(), Arc::clone(&state)).unwrap();
    let proxy_url = proxy.proxy_url();
    let creds = proxy_url
        .strip_prefix("http://")
        .unwrap()
        .split('@')
        .next()
        .unwrap();
    let auth_header = format!("Basic {}", simple_b64(creds.as_bytes()));

    // 1. Unauthenticated CONNECT -> 407
    {
        let mut s = TcpStream::connect(proxy.listen_addr()).unwrap();
        s.write_all(b"CONNECT blocked.com:443 HTTP/1.1\r\nHost: blocked.com:443\r\n\r\n")
            .unwrap();
        let mut resp = String::new();
        BufReader::new(s).read_line(&mut resp).unwrap();
        assert!(resp.contains("407"), "expected 407, got: {resp}");
    }

    // 2. Authenticated CONNECT to whole-site blocked domain -> 403
    {
        let mut s = TcpStream::connect(proxy.listen_addr()).unwrap();
        write!(
            s,
            "CONNECT blocked.com:443 HTTP/1.1\r\nHost: blocked.com:443\r\nProxy-Authorization: {auth_header}\r\n\r\n"
        )
        .unwrap();
        let mut resp = String::new();
        BufReader::new(s).read_line(&mut resp).unwrap();
        assert!(resp.contains("403"), "expected 403, got: {resp}");
    }

    // 3. Authenticated CONNECT to an allowed target -> 200 tunnel works
    {
        let mut s = TcpStream::connect(proxy.listen_addr()).unwrap();
        write!(
            s,
            "CONNECT {echo_addr} HTTP/1.1\r\nHost: {echo_addr}\r\nProxy-Authorization: {auth_header}\r\n\r\n"
        )
        .unwrap();
        let mut reader = BufReader::new(s.try_clone().unwrap());
        let mut resp = String::new();
        reader.read_line(&mut resp).unwrap();
        assert!(resp.contains("200"), "expected 200, got: {resp}");
        // Read empty header terminator line
        let mut blank = String::new();
        reader.read_line(&mut blank).unwrap();
        s.write_all(b"ping").unwrap();
        s.flush().unwrap();
        let mut back = [0u8; 4];
        reader.read_exact(&mut back).unwrap();
        assert_eq!(&back, b"ping");
    }

    proxy.stop();
}

#[test]
fn app_metering_exhausts_shared_list_quota_and_blocks_app() {
    let mut store = Store::new();
    let list_id = store.create_list("Gaming", None);
    store.set_window(&ScheduleKeys::app("steam"), Some(Window::new(0, 1440)));
    store.assign_to_list(&ScheduleKeys::app("steam"), &list_id);
    store.set_quota(&ScheduleKeys::list(&list_id), Some(1)); // 60s shared budget

    let mut running = HashSet::new();
    running.insert("steam".to_string());

    assert!(meter_apps_with_snapshot(&mut store, &running, 30));
    assert!(!store.effective_blocked_apps(12 * 60).contains("steam"));

    assert!(meter_apps_with_snapshot(&mut store, &running, 30));
    assert!(store.effective_blocked_apps(12 * 60).contains("steam"));
}

#[test]
fn builtin_nitter_seed_is_one_shot() {
    let mut store = Store::new();
    assert!(store.seed_builtin_blocklists());
    assert!(store.is_domain_import_blocked("nitter.net"));
    // Second call is a no-op even after deletion.
    let nitter_id = store
        .rule_lists()
        .into_iter()
        .find(|l| l.name == "Nitter instances")
        .unwrap()
        .id;
    store.delete_list(&nitter_id);
    assert!(!store.seed_builtin_blocklists());
    assert!(!store.is_domain_import_blocked("nitter.net"));
}

fn simple_b64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let t = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((t >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((t >> 12) & 0x3F) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[((t >> 6) & 0x3F) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(t & 0x3F) as usize] as char
        } else {
            '='
        });
    }
    out
}
