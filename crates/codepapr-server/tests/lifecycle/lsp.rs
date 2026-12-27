use super::*;

// Swift has no managed pack. Keep system binaries out of PATH and exercise
// the built-in parser. macOS resolves sourcekit separately via xcrun.
fn fallback_server(ws: &TestWorkspace) -> Command {
    let mut command = server();
    command
        .env("CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD", "1")
        .env("CODEPAPR_TEST_HOME", &ws.path)
        .env("HOME", &ws.path)
        .env("USERPROFILE", &ws.path)
        .env("PATH", &ws.path);
    command
}

fn file(ws: &TestWorkspace) -> Value {
    json!({
        "workspacePath": ws.workspace_arg(), "languageId": "swift",
        "relativePath": "test.swift", "content": "func Demo() {}", "version": 1,
        "diagWaitMs": 0
    })
}

async fn opened(rpc: &host_rpc::HostRpc, params: &Value) -> u64 {
    let result = rpc.call("lsp/startServer", params).await.unwrap();
    assert_eq!(result["toolSource"], "builtin-fallback");
    result["openDocuments"].as_u64().unwrap()
}

#[tokio::test]
async fn scoped_requests_never_close_the_editor_or_invent_missing_diagnostics() {
    let ws = TestWorkspace::new("scoped-stdio");
    let mut child = fallback_server(&ws).arg("--stdio").spawn().unwrap();
    let rpc = host_rpc::HostRpc::new(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
        |_| {},
    );
    let editor = file(&ws);
    rpc.call("lsp/openDocument", &editor).await.unwrap();
    let params = json!({
        "workspacePath": ws.workspace_arg(),
        "document": { "languageId": "swift", "path": "test.swift", "content": "func OnDisk() {}" },
        "method": "textDocument/documentSymbol", "params": {}
    });
    let result = rpc.call("lsp/requestDocument", &params).await;
    let diagnostics = rpc.call("lsp/workspaceDiagnostics", &params).await;
    let summary = rpc
        .call(
            "lsp/workspaceDiagnostics",
            &json!({"workspacePath":ws.workspace_arg()}),
        )
        .await;
    let count = opened(&rpc, &editor).await;
    drop(rpc);
    expect_exit(&mut child).await;
    assert!(result.unwrap()["message"]["result"].is_array());
    assert!(diagnostics.unwrap_err().to_string().contains("诊断"));
    assert_eq!(summary.unwrap()["totalIssues"], 0);
    assert_eq!(count, 1);
}

#[tokio::test]
async fn fallback_is_released_on_family_disable_and_stop_all() {
    let ws = TestWorkspace::new("fallback-stdio");
    let mut child = fallback_server(&ws).arg("--stdio").spawn().unwrap();
    let rpc = host_rpc::HostRpc::new(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
        |_| {},
    );
    let params = file(&ws);
    rpc.call("lsp/openDocument", &params).await.unwrap();
    assert_eq!(opened(&rpc, &params).await, 1);
    for families in [json!(["swift"]), json!([])] {
        rpc.call("lsp/setDisabledFamilies", &json!({"families":families}))
            .await
            .unwrap();
    }
    assert_eq!(opened(&rpc, &params).await, 0);
    rpc.call("lsp/openDocument", &params).await.unwrap();
    rpc.call("lsp/stopAll", &json!({})).await.unwrap();
    assert_eq!(opened(&rpc, &params).await, 0);

    let source = ws.file_path("project");
    let moved = ws.file_path("moved");
    std::fs::create_dir(&source).unwrap();
    let mut project = params;
    project["workspacePath"] = json!(source);
    rpc.call("lsp/openDocument", &project).await.unwrap();
    std::fs::rename(&source, &moved).unwrap();
    assert!(rpc.call("lsp/closeDocument", &project).await.is_err());
    std::fs::create_dir(&source).unwrap();
    assert_eq!(opened(&rpc, &project).await, 0);
    drop(rpc);
    expect_exit(&mut child).await;
}

#[tokio::test]
async fn daemon_connections_never_share_language_documents_or_stop_each_other() {
    let ws = TestWorkspace::new("fallback-daemon");
    let port_file = ws.file_path("server.port");
    let mut child = fallback_server(&ws)
        .args(["--port", "0", "--auth-stdin", "--port-file"])
        .arg(&port_file)
        .spawn()
        .unwrap();
    let token = host_auth::random_token();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(token.as_bytes())
        .await
        .unwrap();
    let port = wait_for_port(&mut child, &port_file).await;
    let a = client(port, &token).await;
    let b = client(port, &token).await;
    let params = file(&ws);
    a.call("lsp/openDocument", &params).await.unwrap();
    assert_eq!(opened(&a, &params).await, 1);
    assert_eq!(opened(&b, &params).await, 0);
    b.call("lsp/openDocument", &params).await.unwrap();
    b.call("lsp/stopServer", &params).await.unwrap();
    assert_eq!(opened(&a, &params).await, 1);
    b.call("lsp/stopAll", &json!({})).await.unwrap();
    b.call("lsp/setDisabledFamilies", &json!({"families":["swift"]}))
        .await
        .unwrap();
    assert!(b.call("lsp/startServer", &params).await.is_err());
    assert_eq!(opened(&a, &params).await, 1);
    drop(a);
    let c = client(port, &token).await;
    assert_eq!(opened(&c, &params).await, 0);
    child.kill().await.unwrap();
}
