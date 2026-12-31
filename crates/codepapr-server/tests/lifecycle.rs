//! Exercise real pipes and process shutdown, without loading any model or user settings.
use codepapr_core::{host_auth, host_rpc, test_helpers::TestWorkspace};
use serde_json::{json, Value};
use std::{process::Stdio, time::Duration};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::timeout,
};

#[cfg(feature = "full")]
#[path = "lifecycle/agent_context.rs"]
mod agent_context;
#[path = "lifecycle/db.rs"]
mod db;
#[path = "lifecycle/files.rs"]
mod files;
#[cfg(all(feature = "full", not(target_os = "macos")))]
#[path = "lifecycle/lsp.rs"]
mod lsp;
#[path = "lifecycle/mcp.rs"]
mod mcp;
#[path = "lifecycle/restore_history.rs"]
mod restore_history;
#[path = "lifecycle/settings.rs"]
mod settings;
#[path = "lifecycle/shell.rs"]
mod shell;
#[path = "lifecycle/snapshot.rs"]
mod snapshot;
#[path = "lifecycle/tasks.rs"]
mod tasks;
#[path = "lifecycle/watcher.rs"]
mod watcher;
#[cfg(feature = "full")]
#[path = "lifecycle/writer_cancel.rs"]
mod writer_cancel;

const EXIT_BUDGET: Duration = Duration::from_secs(4);

fn server() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_codepapr-server"));
    command
        .env("TOKIO_WORKER_THREADS", "1")
        .env("NO_PROXY", "127.0.0.1,localhost")
        .env("no_proxy", "127.0.0.1,localhost")
        .env_remove("CODEPAPR_AGENT_SIDECAR_SCRIPT")
        .kill_on_drop(true)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped());
    command
}

async fn expect_exit(child: &mut Child) {
    let status = timeout(EXIT_BUDGET, child.wait())
        .await
        .expect("server did not exit after stdin closed")
        .unwrap();
    assert!(status.success(), "unexpected server exit {status}");
}

fn stdio_server() -> (Child, host_rpc::HostRpc) {
    let mut child = server().arg("--stdio").spawn().unwrap();
    let rpc = host_rpc::HostRpc::new(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
        |_| {},
    );
    (child, rpc)
}

#[tokio::test]
async fn host_advertises_only_compiled_capabilities() {
    let (mut child, rpc) = stdio_server();
    let response = rpc.call("initialize", &json!({})).await.unwrap();
    let caps = &response["capabilities"];
    for name in ["fs", "git", "shell", "db", "snapshot", "mcp", "web"] {
        assert_eq!(caps[name], true, "{name}");
    }
    assert_eq!(caps["lsp"], cfg!(feature = "full"));
    assert_eq!(caps["agent"], cfg!(feature = "full"));
    assert_eq!(caps["harness"], u8::from(cfg!(feature = "full")));
    drop(rpc);
    expect_exit(&mut child).await;
}

#[cfg(not(feature = "full"))]
#[tokio::test]
async fn lite_omits_native_language_and_sidecar_methods_but_can_edit_source() {
    let ws = TestWorkspace::new("lite-edit");
    let (mut child, rpc) = stdio_server();
    for method in [
        "agent/start",
        "lsp/listComponents",
        "lsp/startServer",
        "symbols/resolve",
        "symbols/checkSyntax",
    ] {
        let err = rpc.call(method, &json!({})).await.unwrap_err();
        assert!(
            matches!(&err, host_rpc::CallError::Remote(e) if e.code == -32601),
            "{method}: {err}"
        );
    }
    let params = json!({
        "workspacePath": ws.workspace_arg(),
        "path": "example.cs",
        "content": "class Example {}",
        "expectedOriginal": {"content": null}
    });
    rpc.call("fs/writeTextFile", &params).await.unwrap();
    let file = rpc.call("fs/readTextFile", &params).await.unwrap();
    assert_eq!(file["content"], params["content"]);
    drop(rpc);
    expect_exit(&mut child).await;
}

#[cfg(feature = "full")]
#[tokio::test]
async fn delayed_stop_after_reconnect_cannot_kill_the_new_agent() {
    let ws = TestWorkspace::new("agent-restart");
    std::fs::write(
        ws.file_path("agent-runtime.mjs"),
        "setTimeout(()=>{}, 12000);",
    )
    .unwrap();
    let params = json!({"resourceDir": ws.workspace_arg()});
    let (mut first, old) = stdio_server();
    let previous = timeout(EXIT_BUDGET, old.call("agent/start", &params))
        .await
        .unwrap()
        .unwrap();
    drop(old);
    expect_exit(&mut first).await;

    let (mut second, new) = stdio_server();
    timeout(EXIT_BUDGET, async {
        let active = new.call("agent/start", &params).await.unwrap();
        let stale_stop = new.call("agent/stop", &previous).await;
        let current = new.call("agent/start", &params).await.unwrap();
        assert_eq!(active, current, "delayed stop killed the new agent");
        assert!(stale_stop.is_err());
        assert_ne!(previous, active);
    })
    .await
    .expect("restarted host stopped responding");
    drop(new);
    expect_exit(&mut second).await;
}

async fn private_host(ws: &TestWorkspace) -> (Child, tokio::process::ChildStdin, u16, String) {
    let port_file = ws.file_path("server.port");
    let mut child = server()
        .args([
            "--port",
            "0",
            "--auth-stdin",
            "--exit-on-stdin-close",
            "--port-file",
        ])
        .arg(&port_file)
        .spawn()
        .unwrap();
    let token = host_auth::random_token();
    let mut parent = child.stdin.take().unwrap();
    parent
        .write_all(format!("{token}\n").as_bytes())
        .await
        .unwrap();
    let port = wait_for_port(&mut child, &port_file).await;
    (child, parent, port, token)
}

async fn wait_for_port(child: &mut Child, port_file: &std::path::Path) -> u16 {
    timeout(EXIT_BUDGET, async {
        loop {
            assert!(
                child.try_wait().unwrap().is_none(),
                "host exited before parent"
            );
            if let Some(port) = std::fs::read_to_string(port_file)
                .ok()
                .and_then(|s| s.trim().parse::<u16>().ok())
            {
                break port;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("test host did not report a port")
}

async fn client(port: u16, token: &str) -> host_rpc::HostRpc {
    let (read, write) = host_rpc::connect(&format!("127.0.0.1:{port}"), token)
        .await
        .unwrap()
        .into_split();
    host_rpc::HostRpc::new(read, write, |_| {})
}

#[tokio::test]
async fn private_host_exits_when_parent_pipe_closes_even_with_a_client() {
    let ws = TestWorkspace::new("private-host");
    let (mut child, parent, port, token) = private_host(&ws).await;
    let rpc = client(port, &token).await;
    assert_eq!(
        timeout(EXIT_BUDGET, rpc.call("ping", &json!({})))
            .await
            .unwrap()
            .unwrap(),
        "pong"
    );
    // A foreground command uses spawn_blocking. Dropping only its JoinHandle
    // would leave the subprocess alive and keep the Tokio runtime open.
    let command = json!({
        "workspacePath": ws.workspace_arg(), "command":"node",
        "args":["-e", "require('fs').writeFileSync('started', 'ok'); setTimeout(()=>{},12000)"]
    });
    let running = rpc.call("shell/execute", &command);
    tokio::pin!(running);
    tokio::select! {
        result = &mut running => panic!("command exited too early: {result:?}"),
        _ = async {
            timeout(EXIT_BUDGET, async {
                while !ws.file_path("started").exists() {
                    tokio::time::sleep(Duration::from_millis(25)).await;
                }
            }).await.expect("foreground command did not start");
        } => {}
    }
    drop(parent);
    expect_exit(&mut child).await;
}

#[cfg(feature = "full")]
#[tokio::test]
async fn stdio_eof_releases_an_agent_stuck_writing_to_a_stalled_sidecar() {
    let ws = TestWorkspace::new("stalled-sidecar");
    // Never read stdin. The timer also cleans up the fixture if a regression
    // leaves a child behind on a platform without a kill-on-close job.
    std::fs::write(
        ws.file_path("agent-runtime.mjs"),
        "setTimeout(()=>process.exit(0), 12000);",
    )
    .unwrap();
    let mut child = server().arg("--stdio").spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap()).lines();
    let start = json!({"jsonrpc":"2.0","id":1,"method":"agent/start","params":{"resourceDir":ws.workspace_arg()}});
    input
        .write_all(format!("{start}\n").as_bytes())
        .await
        .unwrap();
    let response = timeout(EXIT_BUDGET, output.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let reply: Value = serde_json::from_str(&response).unwrap();
    let id = reply["result"]["runtimeId"].as_str().expect("agent start");
    let send = json!({"jsonrpc":"2.0","id":2,"method":"agent/send",
        "params":{"runtimeId":id,"line":"x".repeat(1024 * 1024)}});
    timeout(EXIT_BUDGET, input.write_all(format!("{send}\n").as_bytes()))
        .await
        .unwrap()
        .unwrap();
    tokio::time::sleep(Duration::from_millis(250)).await;
    drop(input);
    expect_exit(&mut child).await;
}
