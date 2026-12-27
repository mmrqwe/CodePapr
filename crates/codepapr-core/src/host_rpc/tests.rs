use super::*;
use serde_json::json;
use tokio::io::{duplex, split, AsyncBufReadExt, DuplexStream};
use tokio::time::timeout;

const BUDGET: Duration = Duration::from_secs(2);

#[test]
fn test_normalize_workspace_path() {
    for (input, expected) in [
        (r"\\?\UNC\server\share\project", r"\\server\share\project"),
        (r"\\?\C:\project", r"C:\project"),
        (r"C:\project", r"C:\project"),
        (r"\\?\Volume{volume}\project", r"\\?\Volume{volume}\project"),
        ("/home/user/project", "/home/user/project"),
    ] {
        assert_eq!(normalize_workspace_path(input.to_string()), expected);
    }
}

fn client() -> (HostRpc, BufReader<DuplexStream>) {
    let (local, host) = duplex(4096);
    let (read, write) = split(local);
    (HostRpc::new(read, write, |_| {}), BufReader::new(host))
}

async fn next_request(host: &mut BufReader<DuplexStream>) -> Value {
    let mut line = String::new();
    timeout(BUDGET, host.read_line(&mut line))
        .await
        .unwrap()
        .unwrap();
    serde_json::from_str(&line).unwrap()
}

#[tokio::test]
async fn idle_disconnect_is_observable_and_does_not_keep_a_client_alive() {
    let (rpc, host) = client();
    let closed = rpc.closed();
    drop(host);
    timeout(BUDGET, closed).await.unwrap();
    assert!(!rpc.is_connected());

    let (rpc, mut host) = client();
    let closed = rpc.closed();
    drop(rpc);
    timeout(BUDGET, closed).await.unwrap();
    assert_eq!(host.read_line(&mut String::new()).await.unwrap(), 0);
}

#[tokio::test]
async fn eof_fails_in_flight_requests_and_rejects_new_ones() {
    let (rpc, mut host) = client();
    let peer = async {
        next_request(&mut host).await;
        next_request(&mut host).await;
        drop(host);
    };
    let (_, first, second) = timeout(BUDGET, async {
        tokio::join!(
            peer,
            rpc.call("a", &Value::Null),
            rpc.call("b", &Value::Null)
        )
    })
    .await
    .unwrap();
    assert!(matches!(first, Err(CallError::Disconnected)));
    assert!(matches!(second, Err(CallError::Disconnected)));
    assert!(matches!(
        rpc.call("c", &Value::Null).await,
        Err(CallError::NotSent)
    ));
    assert!(lock(&rpc.pending).is_empty());
}

#[tokio::test]
async fn dropping_the_client_releases_a_blocked_write_and_the_read_half() {
    use tokio::io::AsyncReadExt;
    let (read, mut peer) = duplex(32);
    let (write, mut stalled) = duplex(32);
    let rpc = HostRpc::new(read, write, |_| {});
    let input = json!({"history": "a".repeat(4096)});
    tokio::select! {
        byte = stalled.read_u8() => assert_eq!(byte.unwrap(), b'{'),
        _ = rpc.call("send", &input) => panic!("unexpected reply"),
    }
    drop(rpc);
    let mut buf = [0; 1];
    let n = timeout(BUDGET, peer.read(&mut buf))
        .await
        .expect("RPC transport leaked")
        .unwrap();
    assert_eq!(n, 0);
}

#[tokio::test]
async fn broken_writer_fails_waiters_even_if_reader_stays_open() {
    let (read, _peer) = duplex(100);
    let (write, receiver) = duplex(100);
    drop(receiver);
    let rpc = HostRpc::new(read, write, |_| {});
    let result = timeout(BUDGET, rpc.call("ping", &Value::Null))
        .await
        .unwrap();
    assert!(matches!(result, Err(CallError::Disconnected)));
    assert!(!rpc.is_connected());
}

#[tokio::test]
async fn malformed_replies_never_leave_a_request_waiting_forever() {
    for invalid in [
        json!({"id":"1","result":"wrong ID type"}),
        json!({"id":1,"jsonrpc":"1.0","result":"wrong version"}),
        json!({"id":null,"error":{"code":-32700,"message":"parse error"}}),
        json!({"result":"no ID"}),
    ] {
        let (rpc, mut host) = client();
        let peer = async {
            next_request(&mut host).await;
            host.write_all(format!("{invalid}\n").as_bytes())
                .await
                .unwrap();
        };
        let (_, response) = tokio::join!(peer, timeout(BUDGET, rpc.call("write", &Value::Null)));
        assert!(
            matches!(response, Ok(Err(CallError::Disconnected))),
            "{invalid}: {response:?}"
        );
        assert!(!rpc.is_connected());
    }
}

#[tokio::test]
async fn notification_handler_failure_releases_pending_requests() {
    let (local, peer) = duplex(4096);
    let (reader, writer) = split(local);
    let mut host = BufReader::new(peer);
    let rpc = HostRpc::new(reader, writer, |_| panic!("fixture notification handler"));
    let peer = async {
        next_request(&mut host).await;
        let notification = json!({"jsonrpc":"2.0","method":"event","params":{}});
        host.write_all(format!("{notification}\n").as_bytes())
            .await
            .unwrap();
    };
    let (_, response) = tokio::join!(peer, timeout(BUDGET, rpc.call("write", &Value::Null)));
    assert!(matches!(response, Ok(Err(CallError::Disconnected))));
    assert!(!rpc.is_connected());
}

#[tokio::test]
async fn cancelled_call_ignores_its_late_response() {
    let (rpc, mut host) = client();
    let request = tokio::select! {
        frame = next_request(&mut host) => frame,
        _ = rpc.call("cancelled", &Value::Null) => panic!("no reply yet"),
    };
    assert!(lock(&rpc.pending).is_empty());
    let peer = async {
        let current = next_request(&mut host).await;
        for (id, result) in [(&request["id"], "late"), (&current["id"], "current")] {
            let line = json!({ "id": id, "result": result });
            host.write_all(format!("{line}\n").as_bytes())
                .await
                .unwrap();
        }
    };
    let (_, answer) = tokio::join!(peer, timeout(BUDGET, rpc.call("new", &Value::Null)));
    assert_eq!(answer.unwrap().unwrap(), "current");
}

#[tokio::test]
async fn delivers_notifications_errors_and_out_of_order_replies() {
    let (local, remote) = duplex(4096);
    let (read, write) = split(local);
    let mut host = BufReader::new(remote);
    let (tx, mut rx) = mpsc::unbounded_channel();
    let rpc = HostRpc::new(read, write, move |event| tx.send(event).unwrap());
    let peer = async {
        let first = next_request(&mut host).await;
        let second = next_request(&mut host).await;
        let event = json!({"jsonrpc":"2.0","method":"event","params":{"event":"delta"}});
        host.write_all(format!("{event}\n").as_bytes())
            .await
            .unwrap();
        for req in [second, first] {
            let response = if req["method"] == "read" {
                json!({"id":req["id"],"result":req["params"]})
            } else {
                json!({"id":req["id"],"error":{"code":-32603,"message":"conflict","data":42}})
            };
            host.write_all(format!("{response}\n").as_bytes())
                .await
                .unwrap();
        }
    };
    let payload = json!({"text":"回合\n".repeat(50_000)});
    let (_, read_result, write_result) = tokio::join!(
        peer,
        timeout(BUDGET, rpc.call("read", &payload)),
        timeout(BUDGET, rpc.call("write", &Value::Null))
    );
    assert_eq!(rx.try_recv().unwrap().params["event"], "delta");
    assert_eq!(read_result.unwrap().unwrap(), payload);
    let Err(CallError::Remote(err)) = write_result.unwrap() else {
        panic!("missing RPC error")
    };
    assert_eq!(err.message, "conflict");
    assert_eq!(err.data, Some(json!(42)));
}
