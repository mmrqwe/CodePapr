use codepapr_core::host_rpc::{connect, HostRpc, JsonRpcNotification};
use codepapr_core::test_helpers::TestWorkspace;
use serde_json::json;
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::timeout;

use super::run_tcp_server;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt};

async fn wait_port(path: &std::path::Path) -> u16 {
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        if let Ok(text) = std::fs::read_to_string(path) {
            if let Ok(port) = text.trim().parse::<u16>() {
                if port > 0 {
                    return port;
                }
            }
        }
        if std::time::Instant::now() > deadline {
            panic!("timed out waiting for {}", path.display());
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

#[tokio::test]
async fn tcp_requires_auth_then_answers_ping() {
    let dir = std::env::temp_dir().join(format!("codepapr-auth-test-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    let port_file = dir.join("server.port");
    let token = codepapr_core::host_auth::random_token();
    let port_file_arg = port_file.display().to_string();
    let server_token = token.clone();
    tokio::spawn(async move {
        let _ = run_tcp_server(
            0,
            None,
            Some(port_file_arg),
            server_token,
            std::future::pending(),
        )
        .await;
    });
    let port = wait_port(&port_file).await;

    let mut bad = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let rejected = codepapr_core::host_auth::client_handshake(&mut bad, &"x".repeat(64)).await;
    assert!(rejected.is_err(), "wrong token must fail: {rejected:?}");

    let mut good = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    codepapr_core::host_auth::client_handshake(&mut good, &token)
        .await
        .expect("matching token");
    good.write_all(b"{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"ping\",\"params\":{}}\n")
        .await
        .unwrap();
    let mut reader = tokio::io::BufReader::new(good);
    let mut line = String::new();
    reader.read_line(&mut line).await.unwrap();
    assert!(line.contains("pong"), "ping after auth: {line}");

    let _ = std::fs::remove_dir_all(&dir);
}

type Client = (HostRpc, mpsc::UnboundedReceiver<JsonRpcNotification>);

async fn tcp_clients() -> (Client, Client, tokio::task::JoinHandle<()>) {
    let ws = TestWorkspace::new("tcp-clients");
    let port_file = ws.file_path("server.port");
    let token = codepapr_core::host_auth::random_token();
    let server = tokio::spawn({
        let port_path = port_file.display().to_string();
        let token = token.clone();
        async move {
            run_tcp_server(0, None, Some(port_path), token, std::future::pending())
                .await
                .unwrap()
        }
    });
    let addr = format!("127.0.0.1:{}", wait_port(&port_file).await);
    let client = || async {
        let (reader, writer) = connect(&addr, &token).await.unwrap().into_split();
        let (tx, rx) = mpsc::unbounded_channel();
        let rpc = HostRpc::new(reader, writer, move |notification| {
            let _ = tx.send(notification);
        });
        (rpc, rx)
    };
    (client().await, client().await, server)
}

#[tokio::test]
async fn mcp_confirmation_is_private_to_the_calling_connection() {
    let ((a, mut a_events), (b, mut b_events), server) = tcp_clients().await;
    let settings = json!({"enabled":true, "exposeTools":true, "servers":[{
        "id":"fixture", "name":"Fixture", "enabled":true, "category":"custom",
        "transport":"stdio", "command":"", "args":[], "url":"", "env":{}, "headers":{},
        "allowedTools":["write"], "deniedTools":[], "permissionMode":"read-only",
        "requireConfirmation":true
    }]});
    let params = json!({"settings":settings, "serverId":"fixture", "toolName":"write",
        "arguments":{"value":"only-a"}});
    let call = a.call("mcp/callTool", &params);
    tokio::pin!(call);
    let prompt = tokio::select! {
        event = timeout(Duration::from_secs(3), a_events.recv()) => event.unwrap().unwrap(),
        result = &mut call => panic!("expected a prompt before {result:?}"),
    };
    assert_eq!(prompt.params["event"], "mcp-confirm-request");
    assert_eq!(prompt.params["payload"]["arguments"]["value"], "only-a");
    let reply = json!({"requestId":prompt.params["payload"]["requestId"], "approved":false});
    // Use a round trip as a barrier for any earlier notifications on B.
    let other = b.call("mcp/confirmResponse", &reply).await;
    assert!(
        b_events.try_recv().is_err(),
        "sent the confirmation to a different client"
    );
    assert!(other.is_err(), "accepted an answer from a different client");
    a.call("mcp/confirmResponse", &reply).await.unwrap();
    let error = timeout(Duration::from_secs(2), call)
        .await
        .unwrap()
        .unwrap_err();
    assert!(error.to_string().contains("denied by user"), "{error}");
    server.abort();
}

#[cfg(feature = "full")]
#[tokio::test]
async fn a_broken_output_pipe_cannot_hide_a_live_worker_from_stop() {
    let ws = TestWorkspace::new("bad-output");
    // Invalid UTF-8 closes the line reader even if Node keeps the pipe open.
    std::fs::write(
        ws.file_path("agent-runtime.mjs"),
        "process.stdout.write(Buffer.from([255, 10])); setTimeout(()=>process.exit(0), 12000);",
    )
    .unwrap();
    let ((rpc, mut events), _, server) = tcp_clients().await;
    let result = rpc
        .call("agent/start", &json!({"resourceDir":ws.workspace_arg()}))
        .await
        .unwrap();
    let event = timeout(Duration::from_secs(4), events.recv())
        .await
        .expect("lost worker")
        .unwrap();
    assert_eq!(event.params["event"], "agent-runtime://exit");
    assert_eq!(event.params["payload"]["runtimeId"], result["runtimeId"]);
    server.abort();
}

#[cfg(feature = "full")]
#[tokio::test]
async fn tcp_clients_keep_their_own_agent_and_frame_stream() {
    let ws = TestWorkspace::new("tcp-agent");
    std::fs::write(
        ws.file_path("agent-runtime.mjs"),
        "process.stdin.pipe(process.stdout);\n",
    )
    .unwrap();
    let ((a, mut a_events), (b, mut b_events), server) = tcp_clients().await;
    let params = json!({"resourceDir":ws.workspace_arg()});
    async fn start(rpc: &HostRpc, params: &serde_json::Value) -> serde_json::Value {
        rpc.call("agent/start", params).await.unwrap()["runtimeId"].clone()
    }
    let id_a = start(&a, &params).await;
    let id_b = start(&b, &params).await;
    assert_eq!(id_a, start(&a, &params).await, "reuse on one connection");
    let isolated = id_a != id_b;
    if !isolated {
        a.call("agent/stop", &json!({"runtimeId": id_a}))
            .await
            .unwrap();
        panic!("two connections got the same runtime");
    }
    let send = |id: &serde_json::Value, text: &str| json!({"runtimeId":id,"line":json!({"echo":text}).to_string()});
    a.call("agent/send", &send(&id_a, "a")).await.unwrap();
    let frame = timeout(Duration::from_secs(5), a_events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(frame.params["payload"]["message"]["echo"], "a");
    assert!(b.call("agent/send", &send(&id_a, "wrong")).await.is_err());
    assert!(b
        .call("agent/stop", &json!({"runtimeId":id_a}))
        .await
        .is_err());
    drop(a);
    b.call("agent/send", &send(&id_b, "b")).await.unwrap();
    let frame = timeout(Duration::from_secs(5), b_events.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(frame.params["payload"]["message"]["echo"], "b");
    b.call("agent/stop", &json!({"runtimeId":id_b}))
        .await
        .unwrap();
    drop(b);
    server.abort();
}
