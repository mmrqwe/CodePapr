use super::*;

async fn started(ws: &TestWorkspace) {
    timeout(EXIT_BUDGET, async {
        while !ws.file_path("started").exists() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("test command did not start");
}

#[tokio::test]
async fn stdio_shutdown_releases_a_full_interactive_pipe() {
    let ws = TestWorkspace::new("stalled-input");
    std::fs::write(
        ws.file_path("idle.cjs"),
        "require('fs').writeFileSync('started','yes');setTimeout(()=>{}, 12000)",
    )
    .unwrap();
    let (mut host, rpc) = stdio_server();
    let (shell, comment) = if cfg!(windows) {
        ("cmd.exe", "rem ")
    } else {
        ("sh", "# ")
    };
    let session = rpc
        .call(
            "shell/openSession",
            &json!({"workspacePath": ws.workspace_arg(), "shell": shell}),
        )
        .await
        .unwrap();
    let input = |line: &str| json!({"sessionId": session["sessionId"], "input": line});
    rpc.call("shell/sendInput", &input("node idle.cjs"))
        .await
        .unwrap();
    started(&ws).await;
    // The foreground program holds the pipe open but never reads it.
    let blocked = input(&format!("{comment}{}", "x".repeat(256 * 1024)));
    let result = timeout(
        Duration::from_millis(400),
        rpc.call("shell/sendInput", &blocked),
    )
    .await;
    assert!(result.is_err(), "test input did not block: {result:?}");
    drop(rpc);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn closing_stdin_still_drains_a_piped_foreground_request() {
    let ws = TestWorkspace::new("piped-input");
    let mut host = server().arg("--stdio").spawn().unwrap();
    let request = json!({"id": 1, "method": "shell/execute", "params": {
        "workspacePath": ws.workspace_arg(), "command": "node", "args": ["-e", "console.log(12345)"]
    }});
    let mut input = host.stdin.take().unwrap();
    input
        .write_all(format!("{request}\n").as_bytes())
        .await
        .unwrap();
    drop(input);
    let mut output = BufReader::new(host.stdout.take().unwrap()).lines();
    let line = timeout(EXIT_BUDGET, output.next_line())
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let response: Value = serde_json::from_str(&line).unwrap();
    assert_eq!(
        response["result"]["stdout"].as_str().map(str::trim),
        Some("12345"),
        "{response}"
    );
    expect_exit(&mut host).await;
}

fn long_command(ws: &TestWorkspace) -> Value {
    json!({"workspacePath": ws.workspace_arg(), "command": "node", "cancelToken": "task-1",
           "args": ["-e", "const fs=require('fs');fs.writeFileSync('started','yes');setTimeout(()=>fs.writeFileSync('late','bad'),1500)"]})
}

#[tokio::test]
async fn tcp_foreground_cancellation_is_private_to_the_connection() {
    let ws = TestWorkspace::new("cancel-private");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let first = client(port, &token).await;
    let second = client(port, &token).await;
    let cmd = long_command(&ws);
    let running = first.call("shell/execute", &cmd);
    tokio::pin!(running);
    tokio::select! {
        result = &mut running => panic!("command exited too early: {result:?}"),
        _ = started(&ws) => {}
    }
    let cancel = json!({"token": "task-1"});
    assert_eq!(second.call("shell/cancel", &cancel).await.unwrap(), false);
    assert_eq!(first.call("shell/cancel", &cancel).await.unwrap(), true);
    let result = timeout(EXIT_BUDGET, running)
        .await
        .expect("command not cancelled")
        .unwrap();
    assert_eq!(result["timedOut"], true, "{result}");
    drop(parent);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn disconnected_tcp_client_does_not_leave_a_foreground_command_running() {
    let ws = TestWorkspace::new("tcp-close");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let rpc = client(port, &token).await;
    let cmd = long_command(&ws);
    tokio::select! {
        result = rpc.call("shell/execute", &cmd) => panic!("command exited too early: {result:?}"),
        _ = started(&ws) => {}
    }
    drop(rpc);
    tokio::time::sleep(Duration::from_millis(2000)).await;
    let other = client(port, &token).await;
    assert_eq!(other.call("ping", &json!({})).await.unwrap(), "pong");
    drop(parent);
    expect_exit(&mut host).await;
    assert!(
        !ws.file_path("late").exists(),
        "abandoned command still wrote to disk"
    );
}
