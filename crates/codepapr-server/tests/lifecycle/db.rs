use super::*;

#[tokio::test]
async fn a_metadata_retry_preserves_other_writers_and_distinguishes_a_missing_key() {
    let ws = TestWorkspace::new("metadata-retry");
    let (mut child, original) = stdio_server();
    let (mut other, concurrent) = stdio_server();
    let params = json!({"workspacePath": ws.workspace_arg(), "key":"session_conversation_stats"});
    let retry = |expected: Value, value: &str| {
        let mut p = params.clone();
        p["retry"] = json!({"expected": expected, "value": value});
        p
    };
    let checked = "db/retryProjectMeta";
    let create = retry(Value::Null, r#"{"s":1,"t":2}"#);
    original.call(checked, &create).await.unwrap();
    // Repeating an already committed write after a lost reply must be harmless.
    original.call(checked, &create).await.unwrap();
    original
        .call(checked, &retry(json!(r#"{"t":2,"s":1}"#), r#"{"s":2}"#))
        .await
        .unwrap();
    let mut ordinary = params.clone();
    ordinary["value"] = json!(r#"{"s":4}"#);
    concurrent
        .call("db/saveProjectMeta", &ordinary)
        .await
        .unwrap();
    for attempt in [create, retry(json!(r#"{"s":2}"#), r#"{"s":3}"#)] {
        let err = original.call(checked, &attempt).await.unwrap_err();
        assert!(err.to_string().contains("project-meta-conflict"));
    }
    assert_eq!(
        original.call("db/loadProjectMeta", &params).await.unwrap(),
        ordinary["value"]
    );
    let mut invalid = retry(Value::Null, "[]");
    invalid["key"] = json!("pending_restore_undos");
    assert!(original.call(checked, &invalid).await.is_err());
    let mut absent = retry(Value::Null, "true");
    absent["key"] = json!("skill_enabled_by_id");
    absent["retry"].as_object_mut().unwrap().remove("expected");
    assert!(original.call(checked, &absent).await.is_err());
    drop(original);
    drop(concurrent);
    expect_exit(&mut child).await;
    expect_exit(&mut other).await;
}

#[tokio::test]
async fn a_busy_sqlite_writer_does_not_block_host_control_messages() {
    let ws = TestWorkspace::new("stdio-busy-db");
    let (mut child, rpc) = stdio_server(); // One Tokio worker, real stdio.
    let params = json!({"workspacePath": ws.workspace_arg(), "key":"probe", "value":"committed"});
    rpc.call("db/loadSessions", &params).await.unwrap();
    let lock = rusqlite::Connection::open(ws.file_path(".CodePapr/project.sqlite")).unwrap();
    lock.execute_batch("BEGIN IMMEDIATE").unwrap();

    {
        let write = rpc.call("db/saveProjectMeta", &params);
        tokio::pin!(write);
        tokio::select! {
            result = &mut write => panic!("Write finished with another writer active: {result:?}"),
            _ = tokio::time::sleep(Duration::from_millis(100)) => {}
        }
        // A synchronous SQLite write on the RPC worker blocks ping until the
        // five-second busy timeout elapses. Leave generous headroom for slow CI.
        let ping = timeout(Duration::from_secs(2), rpc.call("ping", &json!({})))
            .await
            .expect("host stopped processing messages behind SQLite")
            .unwrap();
        assert_eq!(ping, "pong");
        lock.execute_batch("ROLLBACK").unwrap();
        assert_eq!(write.await.unwrap(), json!({"ok":true}));
    }
    assert_eq!(
        rpc.call("db/loadProjectMeta", &params).await.unwrap(),
        "committed"
    );
    drop(rpc);
    expect_exit(&mut child).await;
}
