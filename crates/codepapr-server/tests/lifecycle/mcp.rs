use super::*;
use std::fs;

// Echo the server label in tools/list, record every request, and exit on EOF.
// A "pending" server deliberately waits forever for its list response.
fn fixture(ws: &TestWorkspace, label: &str) -> Value {
    let script = ws.file_path("fixture.cjs");
    fs::write(&script, r#"
const fs = require('fs');
const [log, label] = process.argv.slice(2);
const record = text => fs.appendFileSync(log, text + '\n');
const io = require('readline').createInterface({input: process.stdin});
io.on('close', () => record('closed'));
io.on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (id == null) return;
  record(method);
  let result = {};
  if (method === 'initialize') result = {
    protocolVersion: params.protocolVersion, capabilities: {tools: {}},
    serverInfo: {name: label, version: '1'}
  };
  if (method === 'tools/list') {
    if (label === 'pending') return;
    result = {tools: ['list_' + label, 'hidden'].map(name => ({name, inputSchema:{type:'object'}}))};
  }
  console.log(JSON.stringify({jsonrpc:'2.0', id, result}));
});
setTimeout(() => process.exit(2), 12000).unref();
"#).unwrap();
    json!({"enabled":true,"exposeTools":true,"servers":[{
        "id":"same", "name":label, "enabled":true, "category":"custom", "transport":"stdio",
        "command":"node", "args":[script, ws.file_path(label), label], "url":"",
        "env":{}, "headers":{}, "allowedTools":[], "deniedTools":["hidden"],
        "permissionMode":"read-write", "requireConfirmation":true, "timeoutSeconds":10
    }]})
}

async fn wait_for(ws: &TestWorkspace, label: &str, marker: &str) {
    timeout(EXIT_BUDGET, async {
        while !fs::read_to_string(ws.file_path(label))
            .unwrap_or_default()
            .contains(marker)
        {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("fixture {label} did not report {marker}"));
}

#[tokio::test]
async fn draft_does_not_replace_the_live_connection_or_cancel_its_confirmation() {
    let ws = TestWorkspace::new("mcp-draft");
    let live = fixture(&ws, "live");
    let draft = fixture(&ws, "draft");
    let mut host = server().arg("--stdio").spawn().unwrap();
    let (send, mut prompts) = tokio::sync::mpsc::unbounded_channel();
    let rpc = host_rpc::HostRpc::new(
        host.stdout.take().unwrap(),
        host.stdin.take().unwrap(),
        move |frame| {
            if frame.params["event"] == "mcp-confirm-request" {
                let _ = send.send(frame.params["payload"].clone());
            }
        },
    );
    let listing = rpc
        .call("mcp/listTools", &json!({"settings":live}))
        .await
        .unwrap();
    assert_eq!(listing["tools"][0]["toolName"], "list_live", "{listing}");
    let params = json!({"serverId":"same","toolName":"list_live","arguments":{}});
    let mut pending = Box::pin(rpc.call("mcp/callTool", &params));
    let prompt = tokio::select! {
        result = &mut pending => panic!("expected confirmation, got {result:?}"),
        request = timeout(EXIT_BUDGET, prompts.recv()) => request.unwrap().unwrap(),
    };
    let preview = rpc
        .call(
            "mcp/previewDraft",
            &json!({"settings":draft, "serverId":"same"}),
        )
        .await
        .unwrap();
    assert_eq!(preview["tools"].as_array().unwrap().len(), 1, "{preview}");
    assert_eq!(preview["tools"][0]["toolName"], "list_draft");
    let status = rpc
        .call("mcp/listStatus", &json!({"settings":live}))
        .await
        .unwrap();
    assert_eq!(
        status[0]["connected"], true,
        "preview evicted the live server"
    );
    let status = rpc
        .call("mcp/listStatus", &json!({"settings":draft}))
        .await
        .unwrap();
    assert_eq!(
        status[0]["connected"], false,
        "preview left a cached connection"
    );
    wait_for(&ws, "draft", "closed").await;
    assert_eq!(
        fs::read_to_string(ws.file_path("draft")).unwrap(),
        "initialize\ntools/list\nclosed\n"
    );
    rpc.call(
        "mcp/confirmResponse",
        &json!({"requestId":prompt["requestId"],"approved":false}),
    )
    .await
    .unwrap();
    assert!(pending.await.unwrap_err().to_string().contains("denied"));
    drop(rpc);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn closing_a_draft_connection_cancels_pending_discovery() {
    let ws = TestWorkspace::new("mcp-close");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let rpc = client(port, &token).await;
    let mut draft = fixture(&ws, "pending");
    // An explicit preview may run before the user enables MCP globally.
    draft["enabled"] = json!(false);
    draft["exposeTools"] = json!(false);
    let params = json!({"settings": draft, "serverId":"same"});
    tokio::select! {
        reply = rpc.call("mcp/previewDraft", &params) => panic!("expected pending tools/list, got {reply:?}"),
        _ = wait_for(&ws, "pending", "tools/list") => {}
    }
    drop(rpc);
    wait_for(&ws, "pending", "closed").await;
    drop(parent);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn same_id_connections_are_independent_and_close_on_disconnect() {
    let ws = TestWorkspace::new("mcp-owners");
    let left = fixture(&ws, "left");
    let right = fixture(&ws, "right");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let a = client(port, &token).await;
    let b = client(port, &token).await;
    for (rpc, settings, name) in [(&a, &left, "list_left"), (&b, &right, "list_right")] {
        let listing = rpc.call("mcp/listTools", settings).await.unwrap();
        assert_eq!(listing["tools"][0]["toolName"], name, "{listing}");
    }
    for (rpc, own, other) in [(&a, &left, &right), (&b, &right, &left)] {
        let status = rpc.call("mcp/listStatus", own).await.unwrap();
        assert_eq!(status[0]["connected"], true);
        let status = rpc.call("mcp/listStatus", other).await.unwrap();
        assert_eq!(status[0]["connected"], false);
    }
    drop(b);
    wait_for(&ws, "right", "closed").await;
    assert!(!fs::read_to_string(ws.file_path("left"))
        .unwrap()
        .contains("closed"));
    let status = a.call("mcp/listStatus", &left).await.unwrap();
    assert_eq!(status[0]["connected"], true);
    drop(parent);
    expect_exit(&mut host).await;
    wait_for(&ws, "left", "closed").await;
}

#[tokio::test]
async fn disconnect_while_waiting_for_sse_headers_releases_the_socket() {
    use tokio::io::AsyncReadExt;
    let ws = TestWorkspace::new("mcp-socket");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mut settings = fixture(&ws, "sse");
    let endpoint = &mut settings["servers"][0];
    endpoint["transport"] = json!("sse");
    endpoint["url"] = json!(format!("http://{}/fixture", listener.local_addr().unwrap()));
    let rpc = client(port, &token).await;
    let mut socket = tokio::select! {
        reply = rpc.call("mcp/listTools", &settings) => panic!("expected pending discovery, got {reply:?}"),
        accepted = timeout(EXIT_BUDGET, listener.accept()) => accepted.unwrap().unwrap().0,
    };
    let mut request = [0u8; 3];
    timeout(EXIT_BUDGET, socket.read_exact(&mut request))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(&request, b"GET");
    drop(rpc);
    let read = timeout(EXIT_BUDGET, socket.read_to_end(&mut Vec::new()))
        .await
        .expect("abandoned MCP request kept socket open");
    if let Err(error) = read {
        assert_eq!(error.kind(), std::io::ErrorKind::ConnectionReset);
    }
    drop(parent);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn cancelling_an_mcp_prompt_only_notifies_the_connection_that_owns_it() {
    let ws = TestWorkspace::new("mcp-prompts");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let connect = || async {
        let (read, write) = host_rpc::connect(&format!("127.0.0.1:{port}"), &token)
            .await
            .unwrap()
            .into_split();
        let (send, events) = tokio::sync::mpsc::unbounded_channel();
        let rpc = host_rpc::HostRpc::new(read, write, move |frame| {
            let _ = send.send(frame.params);
        });
        (rpc, events)
    };
    let (a, mut a_events) = connect().await;
    let (b, mut b_events) = connect().await;
    let settings = fixture(&ws, "live");
    let params =
        json!({"settings":settings, "serverId":"same","toolName":"list_live","arguments":{}});
    let mut first = Box::pin(a.call("mcp/callTool", &params));
    let a_prompt = tokio::select! {
        result = &mut first => panic!("no first prompt: {result:?}"),
        request = timeout(EXIT_BUDGET, a_events.recv()) => request.unwrap().unwrap(),
    };
    let mut second = Box::pin(b.call("mcp/callTool", &params));
    let b_prompt = tokio::select! {
        result = &mut second => panic!("no second prompt: {result:?}"),
        request = timeout(EXIT_BUDGET, b_events.recv()) => request.unwrap().unwrap(),
    };
    let a_id = &a_prompt["payload"]["requestId"];
    let b_id = &b_prompt["payload"]["requestId"];
    assert_ne!(a_id, b_id);
    let reply = json!({"requestId":a_id,"approved":false});
    assert!(b.call("mcp/confirmResponse", &reply).await.is_err());
    let empty = json!({"settings":{"enabled":true, "exposeTools":true, "servers":[]}});
    b.call("mcp/updateSettings", &empty).await.unwrap();
    assert!(timeout(EXIT_BUDGET, second).await.unwrap().is_err());
    a.call("mcp/confirmResponse", &reply)
        .await
        .expect("other client cancelled our confirmation");
    assert!(first.await.unwrap_err().to_string().contains("denied"));
    let cancel = timeout(EXIT_BUDGET, b_events.recv())
        .await
        .expect("stale confirmation left open")
        .unwrap();
    assert_eq!(
        cancel,
        json!({"event":"mcp-confirm-cancel","payload":{"requestId":b_id}})
    );
    assert!(a_events.try_recv().is_err());
    assert!(b_events.try_recv().is_err());
    drop(parent);
    expect_exit(&mut host).await;
}
