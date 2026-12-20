use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixStream;
use std::sync::{Arc, Mutex};
use std::thread;

use tst_core::{time, Store};
use tst_daemon::enforcer::LinuxEnforcer;
use tst_daemon::protocol::{Request, Response};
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
