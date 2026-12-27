use super::*;
use crate::test_helpers::TestWorkspace;

const STATE: &str = r#"{"sessions":[{"id":"one","name":"Old","createdAt":1,"updatedAt":7}],
  "sessionMessages":{"one":[{"id":"img","role":"user","content":"photo","timestamp":2,
  "images":[{"path":"old.jpg"}],"promptContent":"caption"}]}}"#;

#[test]
fn migrations_recognize_existing_columns_with_different_identifier_case() {
    let ws = TestWorkspace::new("db-case");
    let (_, db) = project_db_path(&ws.workspace_arg()).unwrap();
    let conn = Connection::open(db).unwrap();
    conn.execute_batch(
        "CREATE TABLE sessions(id TEXT PRIMARY KEY,name TEXT,provider TEXT,model TEXT,
            created_at INTEGER,UPDATED_AT INTEGER,ARCHIVED_AT INTEGER,
            HISTORY_REVISION TEXT NOT NULL DEFAULT '',ACTIVE_CHARACTER_ID TEXT);
         INSERT INTO sessions VALUES('s','test','provider','model',1,2,3,'revision','character');
         PRAGMA user_version = 1;",
    )
    .unwrap();
    let rows: Vec<serde_json::Value> = serde_json::from_str(
        &load_archived_sessions(ws.workspace_arg())
            .unwrap()
            .sessions_json,
    )
    .unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["archivedAt"], 3);
    assert_eq!(rows[0]["updatedAt"], 2);
    assert_eq!(rows[0]["archivedRevision"], "revision");
    assert_eq!(rows[0]["activeCharacterId"], "character");
}

#[test]
fn archive_is_idempotent_but_reports_missing_sessions() {
    let ws = TestWorkspace::new("archive-missing");
    let path = ws.workspace_arg();
    save_session(path.clone(), r#"{"id":"s","createdAt":1}"#.into()).unwrap();
    archive_session(path.clone(), "s".into()).unwrap();
    let first = load_archived_sessions(path.clone()).unwrap().sessions_json;
    archive_session(path.clone(), "s".into()).unwrap();
    assert_eq!(
        first,
        load_archived_sessions(path.clone()).unwrap().sessions_json
    );
    delete_session(path.clone(), "s".into()).unwrap();
    assert_eq!(
        archive_session(path, "s".into()).unwrap_err(),
        "session-not-found"
    );
}

#[test]
fn failed_column_decodes_are_not_returned_as_partial_results() {
    let ws = TestWorkspace::new("unreadable-row");
    let path = ws.workspace_arg();
    save_session(path.clone(), r#"{"id":"s","createdAt":1}"#.into()).unwrap();
    let (conn, ..) = open_project_db(&path).unwrap();
    conn.execute_batch(
        "INSERT INTO messages(id,session_id,message_index,role,content,timestamp,tool_invocations)
         VALUES('m1','s',0,'user','one',1,'[]'),('m2','s',1,'assistant','two',2,CAST(X'ff' AS TEXT));
         INSERT INTO checkpoint_timeline(session_id,message_id,sha,label,file_count,created_at)
         VALUES('s','m1','a','earlier',1,1),('s','m2','b','broken','unknown',2);",
    ).unwrap();
    assert!(load_checkpoint_records(path.clone(), None).is_err());
    assert!(load_checkpoint_records(path.clone(), Some("s".into())).is_err());
    assert!(aggregate_tool_usage(path.clone()).is_err());
    conn.execute_batch(
        "UPDATE messages SET tool_invocations='[]';
         UPDATE checkpoint_timeline SET file_count=2 WHERE message_id='m2';",
    )
    .unwrap();
    assert_eq!(
        load_checkpoint_records(path.clone(), None).unwrap().len(),
        2
    );
    assert!(aggregate_tool_usage(path.clone()).is_ok());
    let (app, _) = open_papr_app_db(&path, "keys-test").unwrap();
    app.execute_batch(
        "INSERT INTO app_storage VALUES('good','ok',1),(CAST(X'ff' AS TEXT),'bad',2);",
    )
    .unwrap();
    assert!(papr_storage_keys(&path, "keys-test").is_err());
}

fn workspace() -> TestWorkspace {
    let workspace = TestWorkspace::new("legacy-project");
    fs::create_dir_all(workspace.file_path(PROJECT_STORAGE_DIR)).unwrap();
    workspace
}

#[test]
fn project_json_alone_migrates_on_first_open() {
    let ws = workspace();
    fs::write(ws.file_path(LEGACY_PROJECT_FILE), STATE).unwrap();
    let result = load_project_state(ws.workspace_arg()).unwrap();
    assert_eq!(result.state_json.as_deref(), Some(STATE));
    let snapshot = load_session_snapshot(ws.workspace_arg(), "one".into()).unwrap();
    assert!(snapshot.revision.is_some());
    assert!(!ws.file_path(LEGACY_PROJECT_FILE).exists());
}

#[test]
fn migrated_history_keeps_last_update_and_message_fields() {
    let ws = workspace();
    fs::write(ws.file_path(LEGACY_STATE_FILE), STATE).unwrap();
    let snapshot = load_session_snapshot(ws.workspace_arg(), "one".into()).unwrap();
    let messages: serde_json::Value = serde_json::from_str(&snapshot.messages_json).unwrap();
    assert_eq!(messages[0]["images"][0]["path"], "old.jpg");
    assert_eq!(messages[0]["promptContent"], "caption");
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    assert_eq!(query_sessions(&conn, false).unwrap()[0]["updatedAt"], 7);
}

#[test]
fn reads_and_writes_cannot_erase_unimported_files() {
    let ws = workspace();
    let state = ws.file_path(LEGACY_STATE_FILE);
    let project = ws.file_path(LEGACY_PROJECT_FILE);
    let other = r#"{"projectName":"older but still important"}"#;
    fs::write(&state, STATE).unwrap();
    fs::write(&project, other).unwrap();
    load_project_state(ws.workspace_arg()).unwrap();
    assert!(!state.exists());
    assert_eq!(fs::read_to_string(&project).unwrap(), other);
    fs::write(&state, "unrelated restored copy").unwrap();
    load_project_state(ws.workspace_arg()).unwrap();
    save_project_state(ws.workspace_arg(), "{}".into(), None).unwrap();
    assert_eq!(
        fs::read_to_string(&state).unwrap(),
        "unrelated restored copy"
    );
    assert_eq!(fs::read_to_string(&project).unwrap(), other);
}

#[test]
fn malformed_or_oversized_source_survives_save_and_can_be_repaired() {
    let ws = workspace();
    let state = ws.file_path(LEGACY_STATE_FILE);
    fs::write(&state, "{").unwrap();
    assert!(save_project_state(ws.workspace_arg(), "{}".into(), None).is_err());
    assert_eq!(fs::read_to_string(&state).unwrap(), "{");
    let size = MAX_LEGACY_STATE_FILE_BYTES as u64 + 1;
    fs::File::create(&state).unwrap().set_len(size).unwrap();
    assert!(load_project_state(ws.workspace_arg()).is_err());
    assert_eq!(fs::metadata(&state).unwrap().len(), size);
    fs::write(&state, STATE).unwrap();
    let snapshot = load_session_snapshot(ws.workspace_arg(), "one".into()).unwrap();
    assert!(snapshot.revision.is_some());
}

#[test]
fn duplicate_message_fails_migration_without_discarding_original() {
    let ws = workspace();
    let state = ws.file_path(LEGACY_STATE_FILE);
    let bad = r#"{"sessions":[{"id":"one"}],"sessionMessages":{"one":[{"id":"m"},{"id":"m"}]}}"#;
    fs::write(&state, bad).unwrap();
    assert!(open_project_db(&ws.workspace_arg()).is_err());
    assert_eq!(fs::read_to_string(&state).unwrap(), bad);
    fs::write(&state, STATE).unwrap();
    assert!(open_project_db(&ws.workspace_arg()).is_ok());
}

#[test]
fn invalid_app_directory_does_not_discard_storage_on_upgrade() {
    let ws = workspace();
    let app = ws.file_path(".CodePapr/apps/example");
    fs::create_dir_all(app.parent().unwrap()).unwrap();
    fs::write(&app, "conflict").unwrap();
    let conn = Connection::open(project_db_path(&ws.workspace_arg()).unwrap().1).unwrap();
    conn.execute_batch(
        "CREATE TABLE app_storage (app_id TEXT, key TEXT, value TEXT, updated_at INTEGER);
         INSERT INTO app_storage VALUES ('example', 'note', 'restorable', 4);",
    )
    .unwrap();
    assert!(open_project_db(&ws.workspace_arg()).is_err());
    let read = |conn: &Connection| {
        conn.query_row("SELECT value FROM app_storage", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap()
    };
    assert_eq!(read(&conn), "restorable");
    fs::remove_file(&app).unwrap();
    fs::create_dir(&app).unwrap();
    open_project_db(&ws.workspace_arg()).unwrap();
    assert_eq!(read(&open_papr_app_db_at(&app).unwrap().0), "restorable");
}

#[test]
fn invalid_legacy_batch_does_not_replace_the_existing_history() {
    let ws = workspace();
    fs::write(ws.file_path(LEGACY_STATE_FILE), STATE).unwrap();
    let id = "one".to_owned();
    let load = || {
        load_session_snapshot(ws.workspace_arg(), id.clone())
            .unwrap()
            .messages_json
    };
    let before = load();
    for bad in [
        r#"[{"content":"missing id"}]"#,
        r#"[{"id":"m","toolInvocations":{}}]"#,
    ] {
        assert!(save_message_batch(ws.workspace_arg(), id.clone(), bad.to_owned()).is_err());
        assert_eq!(load(), before);
    }
}

#[test]
fn bad_rows_must_not_make_session_and_metadata_lists_look_empty() {
    let ws = workspace();
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    conn.execute_batch(
        "INSERT INTO sessions (id, name, provider, model, created_at) VALUES ('one', x'FF', 'p', 'm', 2);
         INSERT INTO project_meta (key, value, updated_at) VALUES ('active_session_id', x'FF', 2);",
    ).unwrap();
    assert!(load_sessions(ws.workspace_arg()).is_err());
    assert!(load_all_project_meta(ws.workspace_arg()).is_err());
    conn.execute_batch("UPDATE sessions SET name='ok'; UPDATE project_meta SET value='one';")
        .unwrap();
    assert!(load_sessions(ws.workspace_arg()).is_ok());
    assert!(load_all_project_meta(ws.workspace_arg()).is_ok());
}

#[test]
fn a_corrupt_message_is_not_silently_omitted_from_an_export() {
    let ws = workspace();
    fs::write(ws.file_path(LEGACY_STATE_FILE), STATE).unwrap();
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    for sql in [
        "UPDATE messages SET extras='{'",
        "UPDATE messages SET extras=NULL, content=x'FF'",
    ] {
        conn.execute_batch(sql).unwrap();
        assert!(load_all_session_messages(ws.workspace_arg()).is_err());
        assert!(load_session_messages(ws.workspace_arg(), "one".into()).is_err());
    }
    conn.execute_batch("UPDATE messages SET content='recovered'")
        .unwrap();
    let all = load_all_session_messages(ws.workspace_arg()).unwrap();
    assert!(all.messages_by_session_json.contains("recovered"));
}

fn legacy_ledger(ws: &TestWorkspace) -> (Connection, PathBuf) {
    let (root, path) = project_db_path(&ws.workspace_arg()).unwrap();
    let conn = Connection::open(path).unwrap();
    connection::enable_wal(&conn).unwrap();
    init_project_schema(&conn).unwrap();
    conn.execute_batch(
        "CREATE TABLE memory_entries (
           category TEXT, content TEXT, status TEXT, confidence TEXT, created_at INTEGER
         );
         INSERT INTO memory_entries VALUES
           ('fact', 'Keep for recovery', 'active', 'confirmed', 1),
           ('fact', 'Do not recover', 'forgotten', 'confirmed', 2),
           ('fact', 'Unconfirmed', 'active', 'reported', 3);
         PRAGMA user_version = 8;",
    )
    .unwrap();
    (conn, root)
}

#[test]
fn v9_handwritten_file_never_discards_or_reimports_unpublished_entries() {
    let ws = workspace();
    let (conn, _) = legacy_ledger(&ws);
    let memory = ws.file_path(".CodePapr/MEMORY.md");
    fs::write(&memory, "Edited before upgrade").unwrap();
    let ready = std::sync::Barrier::new(4);
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                ready.wait();
                let (db, ..) = open_project_db(&ws.workspace_arg()).unwrap();
                let version: i64 = db
                    .pragma_query_value(None, "user_version", |row| row.get(0))
                    .unwrap();
                assert_eq!(version, PROJECT_SCHEMA_VERSION);
            });
        }
    });
    assert_eq!(
        fs::read_to_string(&memory).unwrap(),
        "Edited before upgrade"
    );
    let value: String = conn
        .query_row(
            "SELECT group_concat(content) FROM memory_entries",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(value, "Keep for recovery");
    fs::remove_file(&memory).unwrap();
    assert_eq!(
        crate::workspace_fs::read::read_memory_file_impl(&ws.workspace_arg(), false, false)
            .unwrap(),
        None
    );
    open_project_db(&ws.workspace_arg()).unwrap();
    assert!(!memory.exists());
}

#[test]
fn v9_keeps_the_legacy_fact_when_another_window_publishes_first() {
    let ws = workspace();
    let (conn, root) = legacy_ledger(&ws);
    let lock =
        crate::workspace_fs::write::lock_memory_directory(&root, &root.join(PROJECT_STORAGE_DIR))
            .unwrap();
    let memory = ws.file_path(".CodePapr/MEMORY.md");
    let migration = Connection::open(ws.file_path(".CodePapr/project.sqlite")).unwrap();
    conn.busy_timeout(Duration::ZERO).unwrap();
    std::thread::scope(|scope| {
        let job = scope.spawn(move || migrate_project_db_v9(&migration, &root));
        // Wait for the migration's immediate transaction. It cannot publish
        // while the other writer still owns the regular memory file lock.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match conn.execute_batch("BEGIN IMMEDIATE; ROLLBACK;") {
                Ok(()) => {}
                Err(err) if err.sqlite_error_code() == Some(rusqlite::ErrorCode::DatabaseBusy) => {
                    break
                }
                Err(err) => panic!("{err}"),
            }
            assert!(Instant::now() < deadline);
            std::thread::sleep(Duration::from_millis(1));
        }
        fs::write(&memory, "Written in a second window").unwrap();
        drop(lock);
        job.join().unwrap().unwrap();
    });
    assert_eq!(
        fs::read_to_string(&memory).unwrap(),
        "Written in a second window"
    );
    assert_eq!(
        schema::read_confirmed_legacy_memory(&conn).unwrap(),
        [("fact".into(), "Keep for recovery".into())]
    );
}

#[test]
fn purge_reports_unreleased_wal_and_succeeds_after_reader_closes() {
    let ws = workspace();
    let (conn, _, db) = open_project_db(&ws.workspace_arg()).unwrap();
    conn.busy_timeout(Duration::ZERO).unwrap();
    let prior = r#"{"note":"marker-for-old-window-only"}"#;
    write_project_state_value(&conn, prior).unwrap();
    let reader = Connection::open(&db).unwrap();
    reader.execute_batch("BEGIN").unwrap();
    assert_eq!(
        read_project_state_value(&reader).unwrap().as_deref(),
        Some(prior)
    );
    write_project_state_value(&conn, "{}").unwrap();
    let result = purge_project_state_deleted_content(&conn);
    let has_marker = |bytes: Vec<u8>| {
        bytes
            .windows(prior.len())
            .any(|part| part == prior.as_bytes())
    };
    let wal = ws.file_path(".CodePapr/project.sqlite-wal");
    assert!(has_marker(fs::read(&wal).unwrap()));
    assert!(result.unwrap_err().starts_with("project-purge-pending:"));
    assert_eq!(
        read_project_state_value(&conn).unwrap().as_deref(),
        Some("{}")
    );
    drop(reader);
    purge_project_state_deleted_content(&conn).unwrap();
    assert!(!has_marker(fs::read(&db).unwrap()));
    assert!(!has_marker(fs::read(&wal).unwrap_or_default()));
}

#[test]
fn newer_project_schema_rejects_old_writes_before_maintenance() {
    let ws = workspace();
    let (_, path) = project_db_path(&ws.workspace_arg()).unwrap();
    let conn = Connection::open(path).unwrap();
    init_project_schema(&conn).unwrap();
    conn.pragma_update(None, "user_version", PROJECT_SCHEMA_VERSION + 1)
        .unwrap();
    conn.execute_batch(
        "INSERT INTO context_compactions
            (id, session_id, status, trigger, source_generation, summary_mode, created_at)
         VALUES ('newer', 'one', 'started', 'newer', 0, 'future', 1);",
    )
    .unwrap();
    let original = r#"{"newerField":"keep"}"#;
    write_project_state_value(&conn, original).unwrap();
    assert!(save_project_state(ws.workspace_arg(), "{}".to_string(), None).is_err());
    let state: String = conn
        .query_row("SELECT status FROM context_compactions", [], |r| r.get(0))
        .unwrap();
    assert_eq!(state, "started");
    assert_eq!(
        read_project_state_value(&conn).unwrap().as_deref(),
        Some(original)
    );
}

#[test]
fn moved_project_keeps_session_revisions_and_relative_image_references() {
    use crate::workspace_fs::chat_images::{load_chat_images_impl, save_chat_image_impl};

    let ws = TestWorkspace::new("project-move");
    let old = ws.file_path("prior");
    let new = ws.file_path("Moved 项目");
    fs::create_dir(&old).unwrap();
    let old_path = old.to_str().unwrap().to_string();
    let image =
        save_chat_image_impl(old_path.clone(), "image/png".into(), "Zml4dHVyZQ==".into()).unwrap();
    let messages = serde_json::json!([{
        "id": "image", "role": "user", "content": "saved", "timestamp": 1,
        "images": [{"path": image.path, "mediaType": "image/png", "data": ""}],
    }]);
    let revision = save_desktop_session(
        old_path.clone(),
        "one".into(),
        r#"{"id":"one"}"#.into(),
        messages.to_string(),
        None,
    )
    .unwrap();
    fs::rename(&old, &new).unwrap();
    assert!(load_session_snapshot(old_path, "one".into()).is_err());
    assert!(!old.exists());
    let mut paths = vec![new];
    let alternate = ws.file_path("moved 项目");
    if alternate.exists() {
        paths.push(alternate);
    }
    for moved in paths {
        let root = moved.to_str().unwrap().to_string();
        let latest = load_session_snapshot(root.clone(), "one".into()).unwrap();
        assert_eq!(latest.revision.as_deref(), Some(revision.as_str()));
        let history: serde_json::Value = serde_json::from_str(&latest.messages_json).unwrap();
        let reference = history[0]["images"][0]["path"].as_str().unwrap();
        let loaded = load_chat_images_impl(root, vec![reference.into()]).unwrap();
        assert_eq!(loaded.images[0].data, "Zml4dHVyZQ==");
    }
}
