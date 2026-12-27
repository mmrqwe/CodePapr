//! Real host and Node pipes, with a scripted tool request in place of a model.
use super::*;
use std::fs;
use tokio::time::sleep;

const INITIAL: &str = "draft 原文";

fn staged(ws: &TestWorkspace) -> bool {
    fs::read_dir(&ws.path)
        .unwrap()
        .flatten()
        .any(|entry| entry.file_name().to_string_lossy().starts_with(".cp-"))
}

async fn request_write(
    ws: &TestWorkspace,
    rpc: &host_rpc::HostRpc,
    name: &str,
) -> (Value, fs::File) {
    fs::write(ws.file_path("draft.txt"), INITIAL).unwrap();
    fs::create_dir_all(ws.file_path(".CodePapr")).unwrap();
    let lock = fs::File::create(ws.file_path(".CodePapr/file-write.lock")).unwrap();
    lock.lock().unwrap();
    fs::write(
        ws.file_path("agent-runtime.mjs"),
        r#"
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.payload?.testFrame) console.log(JSON.stringify(frame.payload.testFrame));
});
setTimeout(() => process.exit(0), 12000).unref();
"#,
    )
    .unwrap();
    let patch = json!({"relativePath":"draft.txt","search":"draft","replace":"model"});
    let args = match name {
        "write" => json!({"relativePath":"draft.txt","content":"model"}),
        "patch" => json!({"patches":[patch]}),
        _ => patch,
    };
    let start = json!({"resourceDir":ws.workspace_arg()});
    let runtime = rpc.call("agent/start", &start).await.unwrap();
    let request = json!({"type":"tool-request","requestId":"turn","toolRequestId":"turn:1",
        "toolName":name,"arguments":args});
    send(ws, rpc, &runtime, request).await;
    timeout(EXIT_BUDGET, async {
        while !staged(ws) {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("host never staged the tool write");
    (runtime, lock)
}

async fn send(ws: &TestWorkspace, rpc: &host_rpc::HostRpc, runtime: &Value, frame: Value) {
    let input = if frame["type"] == "tool-request" {
        json!({"type":"chat","payload":{"requestId":"turn","workspacePath":ws.workspace_arg(),"testFrame":frame}})
    } else {
        json!({"type":"init","payload":{"workspacePath":ws.workspace_arg(),"testFrame":frame}})
    };
    let params = json!({"runtimeId":runtime["runtimeId"],"line":input.to_string()});
    rpc.call("agent/send", &params).await.unwrap();
}

fn assert_clean(ws: &TestWorkspace) {
    assert_eq!(
        fs::read_to_string(ws.file_path("draft.txt")).unwrap(),
        INITIAL
    );
    assert!(!staged(ws), "cancelled tool left a staged file behind");
}

#[tokio::test]
async fn tcp_stop_prevents_a_late_publication() {
    let ws = TestWorkspace::new("tcp-stop-write");
    let (mut child, parent, port, token) = private_host(&ws).await;
    let rpc = client(port, &token).await;
    let (runtime, lock) = request_write(&ws, &rpc, "write").await;
    timeout(EXIT_BUDGET, rpc.call("agent/stop", &runtime))
        .await
        .unwrap()
        .unwrap();
    drop(lock);
    sleep(Duration::from_millis(100)).await;
    assert_clean(&ws);
    drop(parent);
    expect_exit(&mut child).await;
}

#[tokio::test]
async fn stdio_exit_cleans_up_the_pending_edit() {
    let ws = TestWorkspace::new("stdio-stop-edit");
    let (mut child, rpc) = stdio_server();
    let (_, lock) = request_write(&ws, &rpc, "edit").await;
    drop(rpc);
    expect_exit(&mut child).await;
    drop(lock);
    assert_clean(&ws);
}

#[tokio::test]
async fn cancelling_a_patch_stops_the_lock_wait_without_closing_the_host() {
    let ws = TestWorkspace::new("stdio-cancel-patch");
    let (mut child, rpc) = stdio_server();
    let (runtime, lock) = request_write(&ws, &rpc, "patch").await;
    send(
        &ws,
        &rpc,
        &runtime,
        json!({"type":"cancel-tool-request","toolRequestId":"turn:1"}),
    )
    .await;
    timeout(Duration::from_secs(2), async {
        while staged(&ws) {
            sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("cancelled patch kept waiting for publication");
    drop(lock);
    assert_clean(&ws);
    assert_eq!(rpc.call("ping", &json!({})).await.unwrap(), "pong");
    drop(rpc);
    expect_exit(&mut child).await;
}
