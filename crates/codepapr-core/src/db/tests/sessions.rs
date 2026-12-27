use super::compaction::compaction_commit_json;
use super::*;

#[test]
fn archive_session_hides_from_active_list_and_keeps_messages() {
    let workspace = TestWorkspace::new("archive-session");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();

    save_session(
        ws.clone(),
        r#"{"id":"s-live","name":"活跃","provider":"deepseek","model":"m","createdAt":1}"#
            .to_string(),
    )
    .expect("save live");
    save_session(
        ws.clone(),
        r#"{"id":"s-arch","name":"待归档","provider":"deepseek","model":"m","createdAt":2}"#
            .to_string(),
    )
    .expect("save arch");
    save_message_batch(
        ws.clone(),
        "s-arch".to_string(),
        r#"[{"id":"m-keep","role":"user","content":"keep me","timestamp":1}]"#.to_string(),
    )
    .expect("save messages");

    archive_session(ws.clone(), "s-arch".to_string()).expect("archive");

    let active = load_sessions(ws.clone()).expect("load active");
    let active_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&active.sessions_json).expect("parse active");
    assert_eq!(active_parsed.len(), 1);
    assert_eq!(active_parsed[0]["id"], "s-live");

    let archived = load_archived_sessions(ws.clone()).expect("load archived");
    let archived_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&archived.sessions_json).expect("parse archived");
    assert_eq!(archived_parsed.len(), 1);
    assert_eq!(archived_parsed[0]["id"], "s-arch");
    assert!(archived_parsed[0]["archivedAt"].as_i64().unwrap() > 0);

    save_session(
            ws.clone(),
            r#"{"id":"s-arch","name":"待归档","provider":"deepseek","model":"m","createdAt":2,"updatedAt":9}"#
                .to_string(),
        )
        .expect("resave archived must not clear archived_at");
    let still_archived = load_archived_sessions(ws.clone()).expect("reload archived");
    let still_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&still_archived.sessions_json).expect("parse still");
    assert_eq!(still_parsed.len(), 1);
    assert_eq!(still_parsed[0]["id"], "s-arch");
    let active_after_save = load_sessions(ws.clone()).expect("active after save");
    let active_after_save_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&active_after_save.sessions_json).expect("parse active after save");
    assert_eq!(active_after_save_parsed.len(), 1);

    let messages = load_session_messages(ws.clone(), "s-arch".to_string()).expect("messages");
    let msg_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&messages.messages_json).expect("parse messages");
    assert_eq!(msg_parsed.len(), 1);
    assert_eq!(msg_parsed[0]["content"], "keep me");

    restore_session(ws.clone(), "s-arch".to_string()).expect("restore");
    let restored = load_sessions(ws.clone()).expect("load restored");
    let restored_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&restored.sessions_json).expect("parse restored");
    assert_eq!(restored_parsed.len(), 2);
    let empty_archived = load_archived_sessions(ws.clone()).expect("archived after restore");
    let empty_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&empty_archived.sessions_json).expect("parse empty");
    assert!(empty_parsed.is_empty());

    archive_session(ws.clone(), "s-arch".to_string()).expect("re-archive");
    delete_session(ws.clone(), "s-arch".to_string()).expect("purge archived");
    let after_delete = load_archived_sessions(ws.clone()).expect("archived after delete");
    let after_delete_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&after_delete.sessions_json).expect("parse after delete");
    assert!(after_delete_parsed.is_empty());
    let gone = load_session_messages(ws, "s-arch".to_string()).expect("purged messages");
    let gone_parsed: Vec<serde_json::Value> =
        serde_json::from_str(&gone.messages_json).expect("parse gone");
    assert!(gone_parsed.is_empty());
}

#[test]
fn session_snapshot_rejects_stale_replacements_and_preserves_metadata() {
    let workspace = TestWorkspace::new("session-snapshot-conflict");
    let ws = workspace.workspace_arg();
    let id = "shared".to_owned();
    let original = serde_json::json!({"id": id, "name": "Original", "provider": "p", "model": "m", "createdAt": 17});
    let candidate = serde_json::json!({"id": id, "name": "CLI name", "provider": "new", "model": "new", "createdAt": 25});
    let base = serde_json::json!([{"id":"base","role":"user","content":"base","timestamp":17}]);
    let absent = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert!(absent.revision.is_none());
    assert_eq!(absent.messages_json, "[]");
    save_session_snapshot(
        ws.clone(),
        id.clone(),
        original.to_string(),
        base.to_string(),
        None,
    )
    .unwrap();

    let saved = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    let mut renamed = original;
    renamed["name"] = serde_json::json!("Desktop rename");
    save_session(ws.clone(), renamed.to_string()).unwrap();
    let winner = serde_json::json!([base[0], {"id":"winner","role":"assistant","content":"winner","timestamp":20}]);
    save_session_snapshot(
        ws.clone(),
        id.clone(),
        candidate.to_string(),
        winner.to_string(),
        saved.revision.clone(),
    )
    .unwrap();
    assert_eq!(
        save_session_snapshot(
            ws.clone(),
            id.clone(),
            candidate.to_string(),
            base.to_string(),
            saved.revision
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );
    assert_eq!(
        save_session_snapshot(
            ws.clone(),
            id.clone(),
            candidate.to_string(),
            base.to_string(),
            None
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );

    let current = load_session_snapshot(ws.clone(), id).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&current.messages_json).unwrap(),
        winner
    );
    let sessions =
        serde_json::from_str::<serde_json::Value>(&load_sessions(ws).unwrap().sessions_json)
            .unwrap();
    assert_eq!(sessions[0]["name"], "Desktop rename");
    assert_eq!(sessions[0]["provider"], "p");
    assert_eq!(sessions[0]["createdAt"], 17);
}

#[test]
fn cli_session_context_keeps_archive_and_compares_projection_changes() {
    use serde_json::{json, Value};

    let workspace = TestWorkspace::new("cli-session-context-archive");
    let ws = workspace.workspace_arg();
    let id = "shared".to_owned();
    let metadata = json!({"id": id, "name": "Desktop", "createdAt": 17}).to_string();
    let archive = json!([
        {"id":"old", "role":"user", "content":"archived", "timestamp":17},
        {"id":"cp-1", "role":"assistant", "content":"summary", "hidden":true, "synthetic":true,
         "contextCheckpoint":{"renderedContent":"summary"}, "timestamp":18},
        {"id":"recent", "role":"user", "content":"tail", "timestamp":19, "projectMemoryScope":"roleplay"},
        {"id":"hidden", "role":"user", "content":"hidden", "hidden":true, "timestamp":20},
        {"id":"late", "role":"assistant", "content":"after last projected row", "timestamp":21},
    ]);
    let history_revision = save_desktop_session(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        archive.to_string(),
        None,
    )
    .unwrap();
    set_session_character(ws.clone(), id.clone(), 17, Some("fixture-role".into())).unwrap();
    let baseline = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert!(baseline.context_message_ids.is_none());
    assert_eq!(baseline.context_revision.len(), 64);
    assert!(save_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        json!([archive[2]]).to_string(),
        baseline.revision.clone()
    )
    .unwrap_err()
    .contains("preserve existing"));

    let mut request: Value =
        serde_json::from_str(&compaction_commit_json("desktop-fold", &id, 0, 1)).unwrap();
    request["expectedHistoryRevision"] = json!(history_revision);
    request["nodes"] = json!([
        { "position":0, "messageId":"cp-1", "nodeKind":"checkpoint" },
        { "position":1, "messageId":"recent", "nodeKind":"conversation" },
    ]);
    commit_context_compaction(ws.clone(), request.to_string()).unwrap();
    let restored = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert_eq!(restored.revision, baseline.revision);
    assert_ne!(restored.context_revision, baseline.context_revision);
    assert_eq!(
        restored.context_message_ids,
        Some(vec!["cp-1".into(), "recent".into(), "late".into()])
    );
    assert_eq!(
        serde_json::from_str::<Value>(&restored.messages_json).unwrap(),
        archive
    );
    assert_eq!(
        save_cli_session_snapshot(
            ws.clone(),
            id.clone(),
            metadata.clone(),
            archive.to_string(),
            baseline.revision,
            baseline.context_revision,
            None
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    assert!(save_cli_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        json!([archive[2]]).to_string(),
        restored.revision.clone(),
        restored.context_revision.clone(),
        None
    )
    .unwrap_err()
    .contains("preserve existing"));

    let mut next = archive.as_array().unwrap().clone();
    next.insert(2, json!({"id":"cp-cli", "role":"assistant", "content":"second summary", "hidden":true, "synthetic":true,
            "contextCheckpoint":{"renderedContent":"second summary", "compactionId":"cli-fold"}, "timestamp":22}));
    next.extend([
            json!({"id":"invoke", "role":"assistant", "content":"", "timestamp":23,
                "toolCalls":[{"id":"t1", "name":"fixture", "arguments":{}}], "metadata":{"fixture":true}}),
            json!({"id":"result", "role":"tool", "content":"done", "timestamp":24,
                "toolResult":{"toolCallId":"t1","success":true,"result":"done"}}),
        ]);
    let next_json = json!(next);
    let ids = ["cp-cli", "recent", "late", "invoke", "result"]
        .map(str::to_owned)
        .to_vec();
    assert!(save_cli_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        next_json.to_string(),
        restored.revision.clone(),
        restored.context_revision.clone(),
        Some(vec!["wrong-session-message".into()])
    )
    .is_err());
    assert_eq!(
        load_session_snapshot(ws.clone(), id.clone())
            .unwrap()
            .revision,
        restored.revision
    );
    save_cli_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata,
        next_json.to_string(),
        restored.revision,
        restored.context_revision,
        Some(ids.clone()),
    )
    .unwrap();

    let reopened = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert_eq!(reopened.context_message_ids, Some(ids));
    assert_eq!(
        serde_json::from_str::<Value>(&reopened.messages_json).unwrap(),
        next_json
    );
    let surface = load_context_surface(ws.clone(), id, None).unwrap().unwrap();
    assert_eq!(surface.generation, 2);
    assert_eq!(surface.compaction_id.as_deref(), Some("cli-fold"));
    let sessions: Value = serde_json::from_str(&load_sessions(ws).unwrap().sessions_json).unwrap();
    assert_eq!(sessions[0]["activeCharacterId"], "fixture-role");
}

#[test]
fn cli_session_context_keeps_order_and_parent_when_latest_surface_is_incomplete() {
    use serde_json::json;

    let workspace = TestWorkspace::new("cli-session-context-parent");
    let ws = workspace.workspace_arg();
    let id = "ordered".to_owned();
    let archive = json!([
        {"id":"omitted", "role":"user", "content":"excluded", "timestamp":1},
        {"id":"a", "role":"user", "content":"a", "timestamp":2},
        {"id":"b", "role":"assistant", "content":"b", "timestamp":3},
        {"id":"uncommitted", "role":"assistant", "content":"orphan", "timestamp":4,
         "contextCheckpoint":{"renderedContent":"uncommitted"}},
        {"id":"late", "role":"user", "content":"late", "timestamp":5},
        {"id":"synthetic", "role":"user", "content":"synthetic", "synthetic":true, "timestamp":6},
    ]);
    let revision = save_desktop_session(
        ws.clone(),
        id.clone(),
        json!({"id":id}).to_string(),
        archive.to_string(),
        None,
    )
    .unwrap();
    let nodes = json!([
        {"position":0,"nodeKind":"conversation","messageId":"b"},
        {"position":1,"nodeKind":"conversation","messageId":"a"},
    ]);
    save_context_surface(
        ws.clone(),
        id.clone(),
        0,
        None,
        None,
        "{}".into(),
        nodes.to_string(),
        Some(revision.clone()),
    )
    .unwrap();
    let first = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert_eq!(
        first.context_message_ids,
        Some(["b", "a", "late"].map(str::to_owned).to_vec())
    );
    let missing = json!([{"position":0,"nodeKind":"checkpoint","messageId":"missing"}]);
    save_context_surface(
        ws.clone(),
        id.clone(),
        1,
        Some(0),
        None,
        "{}".into(),
        missing.to_string(),
        Some(revision),
    )
    .unwrap();
    let next = load_session_snapshot(ws, id).unwrap();
    assert_eq!(next.context_message_ids, first.context_message_ids);
    assert_ne!(next.context_revision, first.context_revision);
}

#[test]
fn cli_archive_reindexes_both_directions_without_rewriting_prior_extras() {
    use serde_json::{json, Value};

    let workspace = TestWorkspace::new("cli-archive-reindex");
    let ws = workspace.workspace_arg();
    let id = "ordered".to_owned();
    let metadata = json!({"id": id}).to_string();
    let archive = json!([
        {"id":"session-bootstrap", "role":"assistant", "content":"obsolete prefix", "timestamp":1},
        {"id":"a", "role":"user", "content":"a", "timestamp":2},
        {"id":"b", "role":"assistant", "content":"b", "timestamp":3},
        {"id":"c", "role":"user", "content":"c", "timestamp":4},
    ]);
    save_desktop_session(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        archive.to_string(),
        None,
    )
    .unwrap();
    let (conn, ..) = open_project_db(&ws).unwrap();
    conn.execute(
        "UPDATE messages SET extras = ?1 WHERE id = 'a'",
        [r#"{"futureStorageField":42}"#],
    )
    .unwrap();
    drop(conn);
    let before = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    let mut next: Vec<Value> = serde_json::from_str(&before.messages_json).unwrap();
    next.remove(0);
    next.splice(1..1, [
            json!({"id":"c1", "role":"assistant", "content":"c1", "timestamp":5, "contextCheckpoint":{"renderedContent":"c1"}}),
            json!({"id":"c2", "role":"assistant", "content":"c2", "timestamp":6, "contextCheckpoint":{"renderedContent":"c2"}}),
        ]);
    save_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata,
        json!(next).to_string(),
        before.revision,
    )
    .unwrap();
    let after = load_session_snapshot(ws, id).unwrap();
    assert_eq!(
        serde_json::from_str::<Vec<Value>>(&after.messages_json).unwrap(),
        next
    );
}

#[test]
fn desktop_session_rejects_stale_writes_and_only_clears_with_current_revision() {
    let workspace = TestWorkspace::new("desktop-session-conflict");
    let ws = workspace.workspace_arg();
    let id = "shared".to_owned();
    let metadata = serde_json::json!({"id": id, "name": "Desktop", "createdAt": 17}).to_string();
    let cli_history = serde_json::json!([
        {"id":"cli", "role":"user", "content":"saved by CLI", "timestamp":18}
    ])
    .to_string();
    let desktop_history = serde_json::json!([
        {"id":"desktop", "role":"user", "content":"stale edit", "timestamp":19}
    ])
    .to_string();

    let empty_revision =
        save_desktop_session(ws.clone(), id.clone(), metadata.clone(), "[]".into(), None).unwrap();
    let empty = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert_eq!(empty.revision.as_deref(), Some(empty_revision.as_str()));
    assert_eq!(empty.messages_json, "[]");
    assert_eq!(
        save_desktop_session(ws.clone(), id.clone(), metadata.clone(), "[]".into(), None)
            .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );
    save_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        cli_history.clone(),
        Some(empty_revision.clone()),
    )
    .unwrap();
    for stale in [desktop_history, "[]".into()] {
        assert_eq!(
            save_desktop_session(
                ws.clone(),
                id.clone(),
                metadata.clone(),
                stale,
                Some(empty_revision.clone())
            )
            .unwrap_err(),
            SESSION_HISTORY_CONFLICT,
        );
    }
    let winner = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&winner.messages_json).unwrap(),
        serde_json::from_str::<serde_json::Value>(&cli_history).unwrap()
    );

    let cleared = save_desktop_session(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        "[]".into(),
        winner.revision,
    )
    .unwrap();
    assert_ne!(
        cleared, empty_revision,
        "an empty history must not reuse its earlier revision"
    );
    let current = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    assert_eq!(current.revision.as_deref(), Some(cleared.as_str()));
    assert_eq!(current.messages_json, "[]");
    assert_eq!(
        save_desktop_session(
            ws.clone(),
            id.clone(),
            metadata.clone(),
            cli_history,
            Some(empty_revision)
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );

    let mismatched = serde_json::json!({"id": id, "name": "Other", "createdAt": 999}).to_string();
    assert_eq!(
        update_session(ws.clone(), mismatched).unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    archive_session(ws.clone(), id.clone()).unwrap();
    assert_eq!(
        update_session(ws.clone(), metadata.clone()).unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    assert_eq!(
        save_desktop_session(
            ws.clone(),
            id.clone(),
            metadata.clone(),
            "[]".into(),
            Some(cleared.clone())
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );
    restore_session(ws.clone(), id.clone()).unwrap();
    let restored = load_session_snapshot(ws.clone(), id.clone())
        .unwrap()
        .revision
        .unwrap();
    assert_ne!(restored, cleared);
    delete_session(ws.clone(), id.clone()).unwrap();
    assert_eq!(
        update_session(ws.clone(), metadata.clone()).unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    assert_eq!(
        save_desktop_session(
            ws.clone(),
            id.clone(),
            metadata.clone(),
            "[]".into(),
            Some(restored.clone())
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );
    assert!(load_session_snapshot(ws.clone(), id.clone())
        .unwrap()
        .revision
        .is_none());
    let recreated = save_desktop_session(ws, id, metadata, "[]".into(), None).unwrap();
    assert_ne!(recreated, restored);
}

#[test]
fn desktop_session_context_writes_require_current_history_revision() {
    let workspace = TestWorkspace::new("desktop-session-context-conflict");
    let ws = workspace.workspace_arg();
    let id = "s1".to_owned();
    let metadata = serde_json::json!({"id": id, "createdAt": 10}).to_string();
    let baseline =
        save_desktop_session(ws.clone(), id.clone(), metadata.clone(), "[]".into(), None).unwrap();
    save_context_surface(
        ws.clone(),
        id.clone(),
        0,
        None,
        None,
        "{}".into(),
        "[]".into(),
        Some(baseline.clone()),
    )
    .unwrap();

    let messages = r#"[{"id":"cp-1","role":"assistant","content":"checkpoint","timestamp":10}]"#;
    let current = save_desktop_session(
        ws.clone(),
        id.clone(),
        metadata,
        messages.into(),
        Some(baseline.clone()),
    )
    .unwrap();
    assert_eq!(
        save_context_surface(
            ws.clone(),
            id.clone(),
            0,
            None,
            None,
            "{\"stale\":true}".into(),
            "[]".into(),
            Some(baseline.clone())
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );
    let mut request: serde_json::Value =
        serde_json::from_str(&compaction_commit_json("c1", &id, 0, 1)).unwrap();
    request["expectedHistoryRevision"] = serde_json::json!(baseline);
    assert_eq!(
        commit_context_compaction(ws.clone(), request.to_string()).unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    let surface = load_context_surface(ws.clone(), id.clone(), None)
        .unwrap()
        .unwrap();
    assert_eq!(surface.generation, 0);
    assert_eq!(surface.render_params_json, "{}");

    request["expectedHistoryRevision"] = serde_json::json!(current);
    save_desktop_session(
        ws.clone(),
        "other".into(),
        r#"{"id":"other","createdAt":11}"#.into(),
        r#"[{"id":"foreign-cp","role":"assistant","content":"another checkpoint","timestamp":11}]"#
            .into(),
        None,
    )
    .unwrap();
    request["checkpointMessageId"] = serde_json::json!("foreign-cp");
    assert_eq!(
        commit_context_compaction(ws.clone(), request.to_string()).unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    request["checkpointMessageId"] = serde_json::json!("cp-1");
    commit_context_compaction(ws.clone(), request.to_string()).unwrap();
    assert_eq!(
        load_context_surface(ws, id, None)
            .unwrap()
            .unwrap()
            .generation,
        1
    );
}

#[test]
fn session_snapshot_fails_closed_on_corruption_archive_and_deletion() {
    let workspace = TestWorkspace::new("session-snapshot-fail-closed");
    let ws = workspace.workspace_arg();
    let id = "guarded".to_owned();
    let metadata = serde_json::json!({"id": id, "createdAt": 15}).to_string();
    let messages =
        serde_json::json!([{"id":"existing","role":"user","content":"saved","timestamp":15}])
            .to_string();
    save_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        messages.clone(),
        None,
    )
    .unwrap();
    let (conn, ..) = open_project_db(&ws).unwrap();
    conn.execute("UPDATE messages SET extras = '{' WHERE id = 'existing'", [])
        .unwrap();
    assert!(load_session_snapshot(ws.clone(), id.clone())
        .unwrap_err()
        .contains("decode session history"));
    let corrupt_revision = read_session_history_version(&conn, &id)
        .unwrap()
        .unwrap()
        .revision;
    let error = save_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        messages.clone(),
        Some(corrupt_revision),
    )
    .unwrap_err();
    assert!(error.contains("decode session history"));
    let extras: String = conn
        .query_row(
            "SELECT extras FROM messages WHERE id = 'existing'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(extras, "{");
    conn.execute(
        "UPDATE messages SET extras = NULL WHERE id = 'existing'",
        [],
    )
    .unwrap();

    let baseline = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    archive_session(ws.clone(), id.clone()).unwrap();
    assert!(load_session_snapshot(ws.clone(), id.clone())
        .unwrap_err()
        .contains("archived"));
    assert_eq!(
        save_session_snapshot(
            ws.clone(),
            id.clone(),
            metadata.clone(),
            messages.clone(),
            baseline.revision.clone()
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    delete_session(ws.clone(), id.clone()).unwrap();
    assert_eq!(
        save_session_snapshot(
            ws.clone(),
            id.clone(),
            metadata,
            messages,
            baseline.revision
        )
        .unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    assert!(load_session_snapshot(ws, id).unwrap().revision.is_none());
}

#[test]
fn session_snapshot_does_not_create_metadata_when_a_message_cannot_be_saved() {
    let workspace = TestWorkspace::new("session-snapshot-rollback");
    let ws = workspace.workspace_arg();
    let messages = serde_json::json!([{"id":"collision","role":"user","content":"already saved","timestamp":10}]).to_string();
    let original = serde_json::json!({"id":"original"}).to_string();
    save_session_snapshot(
        ws.clone(),
        "original".into(),
        original,
        messages.clone(),
        None,
    )
    .unwrap();

    let new = serde_json::json!({"id":"new"}).to_string();
    assert!(save_session_snapshot(ws.clone(), "new".into(), new, messages, None).is_err());
    assert!(load_session_snapshot(ws, "new".into())
        .unwrap()
        .revision
        .is_none());
}

#[test]
fn save_message_batch_rejects_duplicate_id_from_another_session() {
    let workspace = TestWorkspace::new("save-message-dup-id");
    let ws = workspace.workspace_arg();
    save_session(
        ws.clone(),
        r#"{"id":"s-a","name":"A","provider":"deepseek","model":"m","createdAt":1}"#.to_string(),
    )
    .expect("s-a");
    save_session(
        ws.clone(),
        r#"{"id":"s-b","name":"B","provider":"deepseek","model":"m","createdAt":2}"#.to_string(),
    )
    .expect("s-b");
    save_message_batch(
        ws.clone(),
        "s-a".to_string(),
        r#"[{"id":"shared-id","role":"user","content":"a","timestamp":1}]"#.to_string(),
    )
    .expect("s-a messages");
    let err = save_message_batch(
        ws,
        "s-b".to_string(),
        r#"[{"id":"shared-id","role":"user","content":"b","timestamp":1}]"#.to_string(),
    )
    .expect_err("duplicate id must fail");
    assert!(err.contains("主键冲突"), "got: {err}");
}

#[test]
fn save_message_batch_persists_display_metadata_in_extras() {
    let workspace = TestWorkspace::new("save-message-model-meta");
    let ws = workspace.workspace_arg();
    save_session(
        ws.clone(),
        r#"{"id":"s-meta","name":"M","provider":"deepseek","model":"m","createdAt":1}"#.to_string(),
    )
    .expect("session");
    save_message_batch(
            ws.clone(),
            "s-meta".to_string(),
            r#"[
                {"id":"a1","role":"assistant","content":"ok","timestamp":1,"modelTier":"primary","modelName":"deepseek-v4-pro","projectMemoryScope":"roleplay"},
                {"id":"u2","role":"user","content":"project","timestamp":2,"projectMemoryScope":"project"},
                {"id":"u3","role":"user","content":"legacy","timestamp":3},
                {"id":"u4","role":"user","content":"malformed","timestamp":4,"projectMemoryScope":"unknown"}
              ]"#
                .to_string(),
        )
        .expect("save");
    let loaded = load_session_messages(ws, "s-meta".to_string()).expect("load");
    let parsed: Vec<serde_json::Value> =
        serde_json::from_str(&loaded.messages_json).expect("parse");
    assert_eq!(parsed[0]["modelTier"], "primary");
    assert_eq!(parsed[0]["modelName"], "deepseek-v4-pro");
    assert_eq!(parsed[0]["projectMemoryScope"], "roleplay");
    assert_eq!(parsed[1]["projectMemoryScope"], "project");
    assert!(parsed[2].get("projectMemoryScope").is_none());
    assert!(parsed[3].get("projectMemoryScope").is_none());
}

#[test]
fn save_message_batch_persists_attached_files_in_extras() {
    let workspace = TestWorkspace::new("save-message-attached-files");
    let ws = workspace.workspace_arg();
    save_session(
        ws.clone(),
        r#"{"id":"s-files","name":"F","provider":"deepseek","model":"m","createdAt":1}"#
            .to_string(),
    )
    .expect("session");
    save_message_batch(
            ws.clone(),
            "s-files".to_string(),
            r#"[{"id":"u1","role":"user","content":"see this","timestamp":1,"attachedFiles":[{"name":"a.ts","size":12}]}]"#
                .to_string(),
        )
        .expect("save");
    let loaded = load_session_messages(ws, "s-files".to_string()).expect("load");
    let parsed: Vec<serde_json::Value> =
        serde_json::from_str(&loaded.messages_json).expect("parse");
    assert_eq!(parsed[0]["attachedFiles"][0]["name"], "a.ts");
    assert_eq!(parsed[0]["attachedFiles"][0]["size"], 12);
}

#[test]
fn save_message_batch_persists_image_disk_references_in_extras() {
    let workspace = TestWorkspace::new("save-message-image-refs");
    let ws = workspace.workspace_arg();
    save_session(
        ws.clone(),
        r#"{"id":"s-img","name":"I","provider":"deepseek","model":"m","createdAt":1}"#.to_string(),
    )
    .expect("session");
    // images 携带的是落盘引用（data 为空、path 指向 .CodePapr/chat-images/），
    // 必须经 extras 持久化，重启后前端才能按路径回填预览。
    save_message_batch(
            ws.clone(),
            "s-img".to_string(),
            r#"[{"id":"u1","role":"user","content":"with image","timestamp":1,"images":[{"mediaType":"image/png","data":"","path":".CodePapr/chat-images/abc.png"}]}]"#
                .to_string(),
        )
        .expect("save");
    let loaded = load_session_messages(ws, "s-img".to_string()).expect("load");
    let parsed: Vec<serde_json::Value> =
        serde_json::from_str(&loaded.messages_json).expect("parse");
    assert_eq!(
        parsed[0]["images"][0]["path"],
        ".CodePapr/chat-images/abc.png"
    );
    assert_eq!(parsed[0]["images"][0]["mediaType"], "image/png");
    assert_eq!(parsed[0]["images"][0]["data"], "");
}
