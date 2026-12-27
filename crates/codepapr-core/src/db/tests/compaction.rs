use super::*;

pub(super) fn compaction_commit_json(
    id: &str,
    session_id: &str,
    source: i64,
    target: i64,
) -> String {
    serde_json::json!({
            "id": id,
            "sessionId": session_id,
            "trigger": "token-limit",
            "sourceGeneration": source,
            "targetGeneration": target,
            "checkpointMessageId": "cp-1",
            "parentCheckpointMessageId": null,
            "sourceStartMessageId": "u1",
            "sourceEndMessageId": "a1",
            "retainedTailStartMessageId": "u2",
            "sourceMessageCount": 2,
            "retainedMessageCount": 1,
            "estimatedTokensBefore": 100,
            "estimatedTokensAfter": 40,
            "sourceTokens": 80,
            "checkpointTokens": 20,
            "summaryMode": "local-fallback",
            "summaryProvider": null,
            "summaryModel": "local-checkpoint",
            "createdAt": 1i64,
            "nodes": [{ "position": 0, "messageId": "cp-1", "nodeKind": "checkpoint" }],
            "renderParamsJson": "{\"pruneParams\":{\"enabled\":false,\"protectRecentRounds\":0,\"minPrunableChars\":0,\"protectedTools\":[],\"placeholder\":\"\"},\"renderVersion\":1}",
        })
        .to_string()
}

#[test]
fn commit_context_compaction_rejects_stale_source_generation() {
    let workspace = TestWorkspace::new("compaction-occ");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();

    commit_context_compaction(ws.clone(), compaction_commit_json("c1", "s1", 0, 1))
        .expect("first commit");

    let err = commit_context_compaction(ws.clone(), compaction_commit_json("c2", "s1", 0, 1))
        .expect_err("stale source must be rejected");
    assert!(
        err.contains("source_generation"),
        "error should mention source_generation, got: {err}"
    );

    let surface = load_context_surface(ws.clone(), "s1".to_string(), None)
        .expect("load")
        .expect("surface");
    assert_eq!(surface.generation, 1);
    assert_eq!(surface.compaction_id.as_deref(), Some("c1"));
}

#[test]
fn commit_context_compaction_is_idempotent_for_completed_id() {
    let workspace = TestWorkspace::new("compaction-idempotent");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();

    commit_context_compaction(ws.clone(), compaction_commit_json("c1", "s1", 0, 1))
        .expect("first commit");
    let again = commit_context_compaction(ws.clone(), compaction_commit_json("c1", "s1", 0, 1))
        .expect("retry of completed id");
    assert_eq!(again["compactionId"], "c1");
    assert_eq!(again["generation"], 1);
}

#[test]
fn commit_context_compaction_records_degraded_reason_as_failure_code() {
    // F：压缩成功提交但摘要走了降级路径时，failure_code 必须留下原因，
    // 否则审计端只能看到 summary_mode=local-fallback 而不知道为什么。
    let workspace = TestWorkspace::new("compaction-degraded");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();

    let json = serde_json::Value::Object({
        let mut base: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(&compaction_commit_json("c1", "s1", 0, 1)).expect("base json");
        base.insert(
            "degradedReason".to_string(),
            serde_json::json!("pinned_validation_failed"),
        );
        base
    });
    commit_context_compaction(ws.clone(), json.to_string()).expect("commit degraded");

    let rows = load_context_compactions(ws.clone(), "s1".to_string(), None).expect("load rows");
    let row = rows.iter().find(|r| r.id == "c1").expect("row");
    assert_eq!(row.status, "completed");
    assert_eq!(
        row.failure_code.as_deref(),
        Some("pinned_validation_failed")
    );

    // 未降级时不写 failure_code
    commit_context_compaction(ws.clone(), compaction_commit_json("c2", "s2", 0, 1))
        .expect("commit clean");
    let rows = load_context_compactions(ws, "s2".to_string(), None).expect("load rows");
    let clean = rows.iter().find(|r| r.id == "c2").expect("row");
    assert_eq!(clean.status, "completed");
    assert!(clean.failure_code.is_none());
}

#[test]
fn mark_context_compaction_failed_does_not_flip_completed() {
    let workspace = TestWorkspace::new("compaction-fail-guard");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();

    commit_context_compaction(ws.clone(), compaction_commit_json("c1", "s1", 0, 1))
        .expect("commit");

    let failure = serde_json::json!({
        "id": "c1",
        "sessionId": "s1",
        "trigger": "token-limit",
        "sourceGeneration": 0,
        "summaryMode": "local-fallback",
        "createdAt": 1i64,
        "failureCode": "commit_failed",
        "failureMessage": "ipc lost",
    })
    .to_string();
    mark_context_compaction_failed(ws.clone(), failure).expect("mark failed is a no-op");

    let rows = load_context_compactions(ws, "s1".to_string(), None).expect("load rows");
    let row = rows.iter().find(|r| r.id == "c1").expect("row");
    assert_eq!(row.status, "completed");
    assert!(row.failure_code.is_none());
}

#[test]
fn orphan_checkpoint_cleanup_removes_failed_compaction_messages() {
    let workspace = TestWorkspace::new("orphan-checkpoint");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();
    save_session(
        ws.clone(),
        r#"{"id":"s-orphan","name":"O","provider":"deepseek","model":"m","createdAt":1}"#
            .to_string(),
    )
    .expect("session");
    save_message_batch(
            ws.clone(),
            "s-orphan".to_string(),
            r#"[{"id":"cp-orphan","role":"assistant","content":"摘要","timestamp":1,"contextCheckpoint":{"summary":"x"}}]"#
                .to_string(),
        )
        .expect("checkpoint message");
    {
        let (conn, ..) = open_project_db(&ws).unwrap();
        conn.execute(
            "INSERT INTO context_compactions
                   (id, session_id, status, trigger, source_generation, checkpoint_message_id,
                    source_message_count, retained_message_count, summary_mode, created_at)
                 VALUES ('c-fail', 's-orphan', 'failed', 'token-limit', 0, 'cp-orphan',
                         1, 0, 'local-fallback', 1)",
            [],
        )
        .unwrap();
        startup::cleanup_orphan_checkpoint_messages(&conn).expect("cleanup");
    }
    let loaded = load_session_messages(ws, "s-orphan".to_string()).expect("load");
    let parsed: Vec<serde_json::Value> =
        serde_json::from_str(&loaded.messages_json).expect("parse");
    assert!(
        parsed.iter().all(|m| m["id"] != "cp-orphan"),
        "orphan checkpoint message must be removed"
    );
}
