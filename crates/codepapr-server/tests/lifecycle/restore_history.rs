use super::*;

// Same UTF-8 fixture as the UI. This is the hash of the stored JSON bytes,
// including property order. The host never normalizes the payload.
const STACK: &str = r#"[{"sessionId":"a","truncatedMessages":[{"id":"u","content":"复原✓"}]}]"#;
const EXPECTED: &str = "4ce27419875176c877ee25d2482bb353b589dd526c9ffe03c636b13a583764bb";
const SAVE: &str = "db/saveDesktopSessionWithRestore";

#[tokio::test]
async fn reset_is_atomic_across_processes_and_survives_restart() {
    let ws = TestWorkspace::new("db-restore-multi");
    let request = json!({
        "workspacePath": ws.workspace_arg(), "sessionId": "a",
        "sessionJson": r#"{"id":"a","name":"test","createdAt":1}"#,
        "messagesJson": r#"[{"id":"u","role":"user","content":"复原✓","timestamp":1}]"#,
        "expectedRevision": null,
    });
    let meta = json!({"workspacePath": ws.workspace_arg(), "key":"pending_restore_undos"});
    let (mut host, first) = stdio_server();
    let initial = first.call("db/saveDesktopSession", &request).await.unwrap();

    let mut reset = request.clone();
    reset["expectedRevision"] = initial["revision"].clone();
    reset["messagesJson"] = json!("[]");
    assert!(first.call(SAVE, &reset).await.is_err());
    reset["restoreHistory"] = json!({"expectedRevision":"", "value": false});
    assert!(first.call(SAVE, &reset).await.is_err());
    reset["restoreHistory"] = json!({"expectedRevision":"", "value": STACK});
    let cleared = first.call(SAVE, &reset).await.unwrap();
    drop(first);
    expect_exit(&mut host).await;

    let (mut next, second) = stdio_server();
    let snapshot = second
        .call("db/loadSessionSnapshot", &request)
        .await
        .unwrap();
    assert_eq!(snapshot["messagesJson"], "[]");
    assert_eq!(snapshot["revision"], cleared["revision"]);
    assert_eq!(
        second.call("db/loadProjectMeta", &meta).await.unwrap(),
        STACK
    );

    let (mut other, third) = stdio_server();
    let stale = json!({"workspacePath": ws.workspace_arg(), "restoreHistory": {"expectedRevision":"", "value":"[]"}});
    let error = third
        .call("db/saveRestoreHistory", &stale)
        .await
        .unwrap_err();
    assert!(error.to_string().contains("restore-history-conflict"));

    let mut undo = request.clone();
    undo["expectedRevision"] = snapshot["revision"].clone();
    undo["restoreHistory"] = json!({"expectedRevision":EXPECTED, "value":"[]"});
    second.call(SAVE, &undo).await.unwrap();
    assert!(third.call(SAVE, &undo).await.is_err());
    let restored = third
        .call("db/loadSessionSnapshot", &request)
        .await
        .unwrap();
    assert!(restored["messagesJson"].as_str().unwrap().contains("复原✓"));
    assert_eq!(third.call("db/loadProjectMeta", &meta).await.unwrap(), "[]");
    drop(second);
    drop(third);
    expect_exit(&mut next).await;
    expect_exit(&mut other).await;
}

#[tokio::test]
async fn desktop_deletion_does_not_erase_cli_appends_or_reopened_archives() {
    let ws = TestWorkspace::new("db-delete-stale-view");
    let (mut host_a, desktop) = stdio_server();
    let (mut host_b, cli) = stdio_server();
    let mut request = json!({
        "workspacePath": ws.workspace_arg(), "sessionId": "a",
        "sessionJson": r#"{"id":"a","name":"new","createdAt":9}"#,
        "messagesJson": "[]", "expectedRevision": null,
    });
    let initial = desktop
        .call("db/saveDesktopSession", &request)
        .await
        .unwrap();
    request["expectedRevision"] = initial["revision"].clone();
    request["messagesJson"] =
        json!(r#"[{"id":"u","role":"user","content":"新增任务","timestamp":3}]"#);
    cli.call("db/saveSessionSnapshot", &request).await.unwrap();
    let mut deletion = json!({
        "workspacePath":ws.workspace_arg(), "sessionId":"a",
        "guard":{"archived":false,"createdAt":9,"expectedRevision":initial["revision"],"expectedRestoreRevision":""}
    });
    let method = "db/deleteDesktopSession";
    let error = desktop.call(method, &deletion).await.unwrap_err();
    assert!(error.to_string().contains("session-history-conflict"));
    let after = cli.call("db/loadSessionSnapshot", &request).await.unwrap();
    assert!(after["messagesJson"].as_str().unwrap().contains("新增任务"));

    desktop.call("db/archiveSession", &request).await.unwrap();
    let rows = desktop
        .call("db/loadArchivedSessions", &request)
        .await
        .unwrap();
    let archived: Vec<serde_json::Value> =
        serde_json::from_str(rows["sessionsJson"].as_str().unwrap()).unwrap();
    deletion["guard"]["archived"] = json!(true);
    deletion["guard"]["expectedRevision"] = archived[0]["archivedRevision"].clone();
    cli.call("db/restoreSession", &request).await.unwrap();
    assert!(desktop.call(method, &deletion).await.is_err());
    let restored = cli.call("db/loadSessionSnapshot", &request).await.unwrap();
    assert!(restored["messagesJson"]
        .as_str()
        .unwrap()
        .contains("新增任务"));
    deletion["guard"]["archived"] = json!(false);
    deletion["guard"]["expectedRevision"] = restored["revision"].clone();
    let accepted = desktop.call(method, &deletion).await.unwrap();
    assert_eq!(accepted["restoreRevision"], "");
    let gone = cli.call("db/loadSessionSnapshot", &request).await.unwrap();
    assert!(gone["revision"].is_null());
    drop(desktop);
    drop(cli);
    expect_exit(&mut host_a).await;
    expect_exit(&mut host_b).await;
}
