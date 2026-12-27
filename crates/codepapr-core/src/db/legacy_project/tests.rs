use super::super::*;
use crate::test_helpers::TestWorkspace;
use serde_json::{json, Value};

fn snapshot() -> String {
    json!({
        "activeSessionId":"one",
        "sessions":[
            {"id":"one","name":"旧会话","createdAt":1,"activeCharacterId":"helper"},
            {"id":"two","name":"Second","createdAt":2}
        ],
        "sessionMessages":{
            "one":[{"id":"m1","role":"user","timestamp":3,"content":"Hello"}],
            "two":[{"id":"m2","role":"user","timestamp":4,"content":"保留"}]
        },
        "messageCheckpoints":{"m1":"a".repeat(40), "m2":"b".repeat(40)},
        "sessionCumulativeStats":{"one":{"totalInput":7,"rounds":2}}
    })
    .to_string()
}

fn sessions(ws: &TestWorkspace) -> Result<Vec<Value>, String> {
    Ok(serde_json::from_str(&load_sessions(ws.workspace_arg())?.sessions_json).unwrap())
}

#[test]
fn cli_first_read_or_create_cannot_hide_a_legacy_snapshot() {
    for existing_file in [false, true] {
        for read_first in [false, true] {
            let ws = TestWorkspace::new("legacy-before-cli");
            let path = ws.workspace_arg();
            if existing_file {
                load_project_state(path.clone()).unwrap();
                fs::write(ws.file_path(LEGACY_STATE_FILE), snapshot()).unwrap();
            } else {
                save_project_state(path.clone(), snapshot(), None).unwrap();
            }
            if read_first {
                let old = load_session_snapshot(path.clone(), "two".into()).unwrap();
                assert!(old.revision.is_some());
                assert!(old.messages_json.contains("保留"));
            }
            save_session_snapshot(
                path.clone(),
                "new".into(),
                r#"{"id":"new","name":"CLI","createdAt":10}"#.into(),
                r#"[{"id":"m3","role":"user","content":"new","timestamp":11}]"#.into(),
                None,
            )
            .unwrap();
            assert_eq!(sessions(&ws).unwrap().len(), 3);
            assert_eq!(
                load_checkpoint_records(path.clone(), None).unwrap().len(),
                2
            );
            let previous = load_session_snapshot(path, "one".into()).unwrap();
            assert!(previous.messages_json.contains("Hello"));
        }
    }
}

#[test]
fn legacy_archive_is_preserved_on_new_and_already_upgraded_databases() {
    for old_columns in [true, false] {
        let ws = TestWorkspace::new("legacy-archive");
        let path = ws.workspace_arg();
        let mut source: Value = serde_json::from_str(&snapshot()).unwrap();
        source["sessions"][0]["archivedAt"] = json!(42);
        if old_columns {
            let (_, db) = project_db_path(&path).unwrap();
            Connection::open(db)
                .unwrap()
                .execute_batch(
                    "CREATE TABLE sessions(id TEXT PRIMARY KEY,name TEXT,provider TEXT,
                       model TEXT,created_at INTEGER NOT NULL);",
                )
                .unwrap();
            fs::write(ws.file_path(LEGACY_STATE_FILE), source.to_string()).unwrap();
        } else {
            save_project_state(path.clone(), source.to_string(), None).unwrap();
        }
        let archived: Vec<Value> =
            serde_json::from_str(&load_archived_sessions(path.clone()).unwrap().sessions_json)
                .unwrap();
        assert_eq!(archived.len(), 1);
        assert_eq!(archived[0]["archivedAt"], 42);
        assert_eq!(archived[0]["activeCharacterId"], "helper");
        assert_eq!(sessions(&ws).unwrap().len(), 1);
        assert!(load_session_snapshot(path.clone(), "one".into()).is_err());
        restore_session(path.clone(), "one".into()).unwrap();
        let restored = load_session_snapshot(path, "one".into()).unwrap();
        assert!(restored.messages_json.contains("Hello"));
    }
}

#[test]
fn a_direct_create_with_a_legacy_id_conflicts_and_preserves_history() {
    let ws = TestWorkspace::new("legacy-conflict");
    let path = ws.workspace_arg();
    save_project_state(path.clone(), snapshot(), None).unwrap();
    let err = save_desktop_session(
        path.clone(),
        "one".into(),
        r#"{"id":"one","name":"Replacement","createdAt":10}"#.into(),
        "[]".into(),
        None,
    )
    .unwrap_err();
    assert_eq!(err, SESSION_HISTORY_CONFLICT);
    assert!(load_session_snapshot(path, "one".into())
        .unwrap()
        .messages_json
        .contains("Hello"));
}

#[test]
fn malformed_archive_time_keeps_the_source_and_rolls_back_earlier_chats() {
    let ws = TestWorkspace::new("legacy-archive-invalid");
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    let mut source: Value = serde_json::from_str(&snapshot()).unwrap();
    source["sessions"][1]["archivedAt"] = json!("unknown");
    let path = ws.file_path(LEGACY_STATE_FILE);
    fs::write(&path, source.to_string()).unwrap();
    let error = sessions(&ws).unwrap_err();
    assert!(error.contains("归档时间"), "{error}");
    assert!(query_sessions(&conn, false).unwrap().is_empty());
    assert_eq!(fs::read_to_string(&path).unwrap(), source.to_string());
    source["sessions"][1]["archivedAt"] = Value::Null;
    fs::write(&path, source.to_string()).unwrap();
    assert_eq!(sessions(&ws).unwrap().len(), 2);
    assert!(!path.exists());
}

#[test]
fn an_explicit_legacy_upsert_keeps_other_chats_and_their_messages() {
    for name in ["one", "new"] {
        let ws = TestWorkspace::new("legacy-upsert");
        let path = ws.workspace_arg();
        save_project_state(path.clone(), snapshot(), None).unwrap();
        save_session(
            path.clone(),
            json!({"id":name,"name":"New title","createdAt":1}).to_string(),
        )
        .unwrap();
        let rows = sessions(&ws).unwrap();
        assert_eq!(rows.len(), if name == "one" { 2 } else { 3 });
        assert!(rows
            .iter()
            .any(|row| row["id"] == name && row["name"] == "New title"));
        assert!(load_session_snapshot(path.clone(), "one".into())
            .unwrap()
            .messages_json
            .contains("Hello"));
        assert!(load_session_snapshot(path, "two".into())
            .unwrap()
            .messages_json
            .contains("保留"));
    }
}

#[test]
fn checkpoint_reader_can_be_the_first_client_of_an_old_project() {
    let ws = TestWorkspace::new("legacy-anchors-first");
    let path = ws.workspace_arg();
    save_project_state(path.clone(), snapshot(), None).unwrap();
    let records = load_checkpoint_records(path.clone(), Some("one".into())).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].message_id, "m1");
    assert_eq!(load_checkpoint_records(path, None).unwrap().len(), 2);
}

#[test]
fn simultaneous_first_readers_and_new_cli_writers_import_each_snapshot_only_once() {
    let ws = TestWorkspace::new("legacy-first-open");
    let path = ws.workspace_arg();
    save_project_state(path.clone(), snapshot(), None).unwrap();
    let ready = std::sync::Barrier::new(6);
    std::thread::scope(|scope| {
        for index in 0..6 {
            let (ready, path) = (&ready, path.clone());
            scope.spawn(move || {
                ready.wait();
                if index % 2 == 0 {
                    let id = format!("new-{index}");
                    save_session_snapshot(
                        path,
                        id.clone(),
                        json!({"id":id, "createdAt":20+index}).to_string(),
                        json!([{
                            "id":format!("cli-message-{index}"), "role":"user",
                            "content":"new", "timestamp":30+index
                        }])
                        .to_string(),
                        None,
                    )
                    .unwrap();
                } else {
                    let records = load_checkpoint_records(path, None).unwrap();
                    assert_eq!(records.len(), 2);
                }
            });
        }
    });
    assert_eq!(sessions(&ws).unwrap().len(), 5);
    assert_eq!(load_checkpoint_records(path, None).unwrap().len(), 2);
}

#[test]
fn late_file_import_is_atomic_and_retryable_after_a_second_session_failure() {
    let ws = TestWorkspace::new("legacy-after-upgrade");
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    let path = ws.file_path(LEGACY_STATE_FILE);
    fs::write(&path, snapshot()).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER fail_second BEFORE INSERT ON messages
        WHEN NEW.session_id='two' BEGIN SELECT RAISE(ABORT,'second failed'); END;",
    )
    .unwrap();
    let error = sessions(&ws).unwrap_err();
    assert!(error.contains("second failed"), "{error}");
    assert!(query_sessions(&conn, false).unwrap().is_empty());
    assert!(read_project_state_value(&conn).unwrap().is_none());
    assert_eq!(fs::read_to_string(&path).unwrap(), snapshot());
    conn.execute_batch("DROP TRIGGER fail_second").unwrap();
    let list = sessions(&ws).unwrap();
    assert_eq!(list.len(), 2);
    assert!(!path.exists());
    let first = list.iter().find(|s| s["id"] == "one").unwrap();
    assert_eq!(first["activeCharacterId"], "helper");
    assert!(load_session_snapshot(ws.workspace_arg(), "two".into())
        .unwrap()
        .messages_json
        .contains("保留"));
    assert_eq!(sessions(&ws).unwrap().len(), 2);
}

#[test]
fn an_existing_sqlite_snapshot_can_be_promoted_once_without_recovering_deleted_sessions() {
    let ws = TestWorkspace::new("legacy-snapshot-only");
    save_project_state(ws.workspace_arg(), snapshot(), None).unwrap();
    assert_eq!(sessions(&ws).unwrap().len(), 2);
    delete_session(ws.workspace_arg(), "two".into()).unwrap();
    assert_eq!(sessions(&ws).unwrap().len(), 1);
    delete_session(ws.workspace_arg(), "one".into()).unwrap();
    assert!(sessions(&ws).unwrap().is_empty());
}

#[test]
fn archives_and_normalized_metadata_always_take_precedence_over_an_old_snapshot() {
    let ws = TestWorkspace::new("archive-only");
    save_session(ws.workspace_arg(), r#"{"id":"keep","createdAt":4}"#.into()).unwrap();
    archive_session(ws.workspace_arg(), "keep".into()).unwrap();
    save_project_state(ws.workspace_arg(), snapshot(), None).unwrap();
    assert!(sessions(&ws).unwrap().is_empty());
    save_project_meta(
        ws.workspace_arg(),
        "active_session_id".into(),
        "null".into(),
    )
    .unwrap();
    delete_session(ws.workspace_arg(), "keep".into()).unwrap();
    assert!(sessions(&ws).unwrap().is_empty());
}

#[test]
fn imported_checkpoints_belong_to_their_messages_and_never_replace_new_anchors() {
    let ws = TestWorkspace::new("legacy-checkpoints");
    fs::create_dir_all(ws.file_path(PROJECT_STORAGE_DIR)).unwrap();
    fs::write(ws.file_path(LEGACY_PROJECT_FILE), snapshot()).unwrap();
    assert_eq!(sessions(&ws).unwrap().len(), 2);
    let all = || load_checkpoint_records(ws.workspace_arg(), None).unwrap();
    let anchors = all();
    assert_eq!(anchors.len(), 2);
    assert!(anchors
        .iter()
        .any(|a| a.message_id == "m2" && a.session_id == "two" && a.sha == "b".repeat(40)));
    delete_checkpoint_by_message(ws.workspace_arg(), "m1".into()).unwrap();
    save_checkpoint_record(
        ws.workspace_arg(),
        "one".into(),
        "m1".into(),
        "fresh".into(),
        "latest".into(),
        1,
    )
    .unwrap();
    sessions(&ws).unwrap();
    assert_eq!(all().len(), 2);
    assert!(all()
        .iter()
        .any(|a| a.message_id == "m1" && a.sha == "fresh"));
}
