use super::*;
use crate::test_helpers::TestWorkspace;
use serde_json::{json, Value};

const A: &str = "private-a";
const B: &str = "keep-b";
const SECRET: &str = "sensitive-body-target-3138";
const TASK: &str = "sensitive-task-target-8904";
const UNDO: &str = "sensitive-undo-target-9822";
const HISTORY: &str = "pending_restore_undos";
const TASKS: &str = "session_todo_lists";

fn metadata(id: &str) -> Value {
    json!({"id":id,"name":id,"createdAt":7})
}

fn messages(id: &str, content: &str) -> Value {
    json!([{"id":format!("message-{id}"),"timestamp":1,"content":content,"role":"user"}])
}

fn mirror() -> Value {
    json!({
        "version":1, "sessions":[metadata(A),metadata(B)], "activeSessionId":A,
        "sessionMessages":{A:messages(A,SECRET),B:messages(B,"other")},
        "sessionTodoLists":{A:{"tasks":[TASK]},B:{"tasks":["keep-task"]}},
        "sessionConversationStats":{A:{"rounds":1},B:{"rounds":2}},
        "sessionCumulativeStats":{A:{"input":9},B:{"input":8}},
        "messageCheckpoints":{"message-private-a":"remove-sha","message-keep-b":"keep-sha"},
        "futureField":{"untouched":true}
    })
}

fn stack() -> String {
    json!([
        {"sessionId":A,"truncatedMessages":[{"content":UNDO}]},
        {"sessionId":B,"truncatedMessages":[{"content":"keep-tail"}]}
    ])
    .to_string()
}

fn seed() -> (TestWorkspace, String, String) {
    let ws = TestWorkspace::new("session-privacy");
    let path = ws.workspace_arg();
    let save = |id: &str, content: &str| {
        save_desktop_session(
            path.clone(),
            id.into(),
            metadata(id).to_string(),
            messages(id, content).to_string(),
            None,
        )
        .unwrap()
    };
    let a = save(A, SECRET);
    let b = save(B, "other");
    save_project_state(path.clone(), mirror().to_string(), None).unwrap();
    for (key, data) in [
        ("active_session_id", json!(A)),
        (TASKS, mirror()["sessionTodoLists"].clone()),
        (
            "session_conversation_stats",
            mirror()["sessionConversationStats"].clone(),
        ),
        (
            "session_active_characters",
            json!({A:"character-a",B:"character-b"}),
        ),
        ("untouched-plugin", json!({A:"plugin data"})),
    ] {
        save_project_meta(path.clone(), key.into(), data.to_string()).unwrap();
    }
    save_project_meta(path, HISTORY.into(), stack()).unwrap();
    (ws, a, b)
}

fn history_revision() -> String {
    use sha2::{Digest, Sha256};
    format!("{:x}", Sha256::digest(stack().as_bytes()))
}

fn guard(revision: String) -> DesktopDeleteGuard {
    DesktopDeleteGuard {
        created_at: 7,
        archived: false,
        expected_revision: Some(revision),
        expected_restore_revision: history_revision(),
    }
}

fn state(path: &str) -> Value {
    let stored = load_project_state(path.into()).unwrap().state_json.unwrap();
    serde_json::from_str(&stored).unwrap()
}

fn meta(path: &str, key: &str) -> Value {
    let raw = load_project_meta(path.into(), key.into()).unwrap().unwrap();
    serde_json::from_str(&raw).unwrap()
}

#[test]
fn metadata_retry_after_a_delete_only_updates_surviving_sessions() {
    let (ws, revision, _) = seed();
    let path = ws.workspace_arg();
    let previous = meta(&path, TASKS);
    let mut proposed = previous.clone();
    proposed[B] = json!({"tasks":["new-task"]});
    delete_desktop_session(path.clone(), A.into(), guard(revision)).unwrap();
    retry_project_meta(
        path.clone(),
        TASKS.into(),
        proposed.to_string(),
        Some(previous.to_string()),
    )
    .unwrap();
    let saved = meta(&path, TASKS);
    assert!(saved.get(A).is_none());
    assert_eq!(saved[B], proposed[B]);
}

fn secrets_in_db(ws: &TestWorkspace) -> bool {
    [".CodePapr/project.sqlite", ".CodePapr/project.sqlite-wal"]
        .iter()
        .any(|file| {
            let bytes = std::fs::read(ws.file_path(file)).unwrap_or_default();
            [SECRET, TASK, UNDO]
                .iter()
                .any(|text| bytes.windows(text.len()).any(|b| b == text.as_bytes()))
        })
}

fn check(path: &str, deleted: bool) {
    let copy = state(path);
    assert!(!copy.to_string().contains(SECRET));
    assert!(!copy.to_string().contains(TASK));
    assert_eq!(copy["sessionMessages"][B], messages(B, "other"));
    assert_eq!(copy["sessionTodoLists"][B], mirror()["sessionTodoLists"][B]);
    assert_eq!(copy["futureField"], mirror()["futureField"]);
    assert_eq!(
        copy["messageCheckpoints"],
        json!({"message-keep-b":"keep-sha"})
    );
    assert_eq!(
        copy["sessions"].as_array().unwrap().len(),
        if deleted { 1 } else { 2 }
    );
    assert_eq!(
        copy["activeSessionId"],
        if deleted { Value::Null } else { json!(A) }
    );
    assert!(meta(path, TASKS).get(A).is_none());
    assert_eq!(meta(path, TASKS)[B], mirror()["sessionTodoLists"][B]);
    assert!(meta(path, "session_conversation_stats").get(A).is_none());
    assert_eq!(meta(path, "untouched-plugin")[A], "plugin data");
    assert_eq!(
        meta(path, HISTORY),
        json!([{"sessionId":B,"truncatedMessages":[{"content":"keep-tail"}]}])
    );
    assert_eq!(
        meta(path, "session_active_characters").get(A).is_none(),
        deleted
    );
    assert_eq!(
        load_session_snapshot(path.into(), A.into())
            .unwrap()
            .revision
            .is_none(),
        deleted
    );
}

#[test]
fn archived_delete_survives_another_session_conflict_and_a_late_compatibility_save() {
    let (ws, _, revision) = seed();
    let path = ws.workspace_arg();
    let save_b = || {
        save_desktop_session(
            path.clone(),
            B.into(),
            metadata(B).to_string(),
            messages(B, "newer version").to_string(),
            Some(revision.clone()),
        )
    };
    let winner = save_b().unwrap();
    assert_eq!(save_b().unwrap_err(), SESSION_HISTORY_CONFLICT);
    archive_session(path.clone(), A.into()).unwrap();
    let rows: Vec<Value> =
        serde_json::from_str(&load_archived_sessions(path.clone()).unwrap().sessions_json).unwrap();
    let mut request = guard(rows[0]["archivedRevision"].as_str().unwrap().into());
    request.archived = true;
    let revision = delete_desktop_session(path.clone(), A.into(), request).unwrap();
    assert!(!revision.is_empty());
    check(&path, true);
    assert!(!secrets_in_db(&ws));
    save_project_state(path.clone(), mirror().to_string(), None).unwrap();
    save_project_meta(
        path.clone(),
        TASKS.into(),
        mirror()["sessionTodoLists"].to_string(),
    )
    .unwrap();
    check(&path, true);
    assert!(!secrets_in_db(&ws));
    let other = load_session_snapshot(path, B.into()).unwrap();
    assert_eq!(other.revision, Some(winner));
    assert!(other.messages_json.contains("newer version"));
}

#[test]
fn reversible_reset_and_explicit_clear_have_different_retention() {
    let (ws, revision, _) = seed();
    let path = ws.workspace_arg();
    let save = |revision, stack| {
        save_desktop_session_with_restore(
            path.clone(),
            A.into(),
            metadata(A).to_string(),
            "[]".into(),
            Some(revision),
            Some(RestoreHistoryUpdate {
                expected_revision: history_revision(),
                value: stack,
            }),
        )
    };
    let reset = save(revision, stack()).unwrap();
    assert!(meta(&path, HISTORY).to_string().contains(UNDO));
    let other = json!([{"sessionId":B,"truncatedMessages":[{"content":"keep-tail"}]}]);
    let cleared = save(reset, other.to_string()).unwrap();
    check(&path, false);
    assert!(!secrets_in_db(&ws));
    save_project_state(path.clone(), mirror().to_string(), None).unwrap();
    check(&path, false);
    let fresh = json!([{"id":"fresh","role":"user","content":"fresh content","timestamp":2}]);
    save_desktop_session(
        path.clone(),
        A.into(),
        metadata(A).to_string(),
        fresh.to_string(),
        Some(cleared),
    )
    .unwrap();
    let mut new = mirror();
    new["sessionMessages"][A] = fresh;
    new["sessionTodoLists"][A] = json!({"tasks":["new task"]});
    save_project_state(path.clone(), new.to_string(), None).unwrap();
    assert!(state(&path).to_string().contains("fresh content"));
    let _ = save_project_state(path.clone(), mirror().to_string(), None);
    assert!(!state(&path).to_string().contains(SECRET));
}

#[test]
fn a_failed_mirror_update_rolls_back_the_core_delete_and_can_retry() {
    let (ws, revision, _) = seed();
    let path = ws.workspace_arg();
    let (conn, ..) = open_project_db(&path).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER busy_copy BEFORE UPDATE ON project_state WHEN OLD.key='project.state'
        BEGIN SELECT RAISE(ABORT,'fixture write failure'); END",
    )
    .unwrap();
    let error =
        delete_desktop_session(path.clone(), A.into(), guard(revision.clone())).unwrap_err();
    assert!(error.contains("fixture write failure"), "{error}");
    assert_eq!(
        load_session_snapshot(path.clone(), A.into())
            .unwrap()
            .revision,
        Some(revision.clone())
    );
    assert!(state(&path).to_string().contains(SECRET));
    assert!(meta(&path, TASKS).to_string().contains(TASK));
    assert!(meta(&path, HISTORY).to_string().contains(UNDO));
    conn.execute_batch("DROP TRIGGER busy_copy").unwrap();
    delete_desktop_session(path.clone(), A.into(), guard(revision)).unwrap();
    check(&path, true);
}

#[test]
fn legacy_delete_retries_physical_cleanup_after_a_reader_releases_the_wal() {
    let (ws, _, _) = seed();
    let path = ws.workspace_arg();
    let (conn, ..) = open_project_db(&path).unwrap();
    conn.execute_batch("BEGIN").unwrap();
    assert!(read_project_state_value(&conn)
        .unwrap()
        .unwrap()
        .contains(SECRET));
    delete_session(path.clone(), A.into()).unwrap();
    check(&path, true);
    assert!(secrets_in_db(&ws));
    conn.execute_batch("ROLLBACK").unwrap();
    assert!(load_sessions(path.clone())
        .unwrap()
        .sessions_json
        .contains(B));
    assert!(!secrets_in_db(&ws));
    check(&path, true);
}

#[test]
fn restoring_a_permanently_deleted_row_returns_a_distinct_error() {
    let (ws, _, _) = seed();
    let path = ws.workspace_arg();
    archive_session(path.clone(), A.into()).unwrap();
    delete_session(path.clone(), A.into()).unwrap();
    assert_eq!(
        restore_session(path.clone(), A.into()).unwrap_err(),
        "session-not-found"
    );
    assert_eq!(
        update_session(path.clone(), metadata(A).to_string()).unwrap_err(),
        SESSION_HISTORY_CONFLICT,
    );
    assert!(load_session_snapshot(path.clone(), A.into())
        .unwrap()
        .revision
        .is_none());
    assert!(load_session_snapshot(path, B.into())
        .unwrap()
        .revision
        .is_some());
}

#[test]
fn delayed_legacy_file_import_cannot_restore_a_deleted_session() {
    for read_snapshot_first in [false, true] {
        let ws = TestWorkspace::new("delayed-session-import");
        let path = ws.workspace_arg();
        save_desktop_session(
            path.clone(),
            A.into(),
            metadata(A).to_string(),
            messages(A, SECRET).to_string(),
            None,
        )
        .unwrap();
        // This schema was initialized before the old file was detected.
        std::fs::write(ws.file_path(LEGACY_STATE_FILE), mirror().to_string()).unwrap();
        delete_session(path.clone(), A.into()).unwrap();
        if read_snapshot_first {
            assert!(!state(&path).to_string().contains(SECRET));
        }
        let rows = load_sessions(path.clone()).unwrap().sessions_json;
        assert!(!rows.contains(A), "{rows}");
        assert!(rows.contains(B));
        assert_eq!(state(&path)["sessionMessages"][B], messages(B, "other"));
        assert!(!secrets_in_db(&ws));
        assert!(!ws.file_path(LEGACY_STATE_FILE).exists());
    }
}

#[test]
fn legacy_empty_message_updates_clean_the_mirror_without_dropping_unrelated_metadata() {
    for legacy_batch in [true, false] {
        let (ws, revision, _) = seed();
        let path = ws.workspace_arg();
        save_project_meta(
            path.clone(),
            "session_cumulative_stats".into(),
            "legacy-stats".into(),
        )
        .unwrap();
        if legacy_batch {
            save_message_batch(path.clone(), A.into(), "[]".into()).unwrap();
        } else {
            save_desktop_session(
                path.clone(),
                A.into(),
                metadata(A).to_string(),
                "[]".into(),
                Some(revision),
            )
            .unwrap();
        }
        save_project_meta(path.clone(), HISTORY.into(), stack()).unwrap();
        check(&path, false);
        assert_eq!(
            load_project_meta(path.clone(), "session_cumulative_stats".into())
                .unwrap()
                .as_deref(),
            Some("legacy-stats")
        );
        assert!(!secrets_in_db(&ws));
        let unrelated =
            r#"{ "sessionMessages": {"legacy-only":[{"content":"not normalized yet"}]} }"#;
        let result = save_project_state(path, unrelated.into(), None).unwrap();
        assert_eq!(result.state_json.as_deref(), Some(unrelated));
    }
}

#[test]
fn a_deliberately_recreated_session_can_save_its_new_history() {
    let (ws, _, _) = seed();
    let path = ws.workspace_arg();
    delete_session(path.clone(), A.into()).unwrap();
    let mut fresh = mirror();
    fresh["sessions"][0]["createdAt"] = json!(42);
    fresh["sessionMessages"][A] = messages(A, "new owner");
    fresh["sessionTodoLists"][A] = json!({"tasks":["new task"]});
    let empty = save_desktop_session(
        path.clone(),
        A.into(),
        fresh["sessions"][0].to_string(),
        "[]".into(),
        None,
    )
    .unwrap();
    let late = save_project_state(path.clone(), mirror().to_string(), None);
    assert!(matches!(late, Err(e) if e == SESSION_HISTORY_CONFLICT));
    save_desktop_session(
        path.clone(),
        A.into(),
        fresh["sessions"][0].to_string(),
        fresh["sessionMessages"][A].to_string(),
        Some(empty),
    )
    .unwrap();
    save_project_state(path.clone(), fresh.to_string(), None).unwrap();
    assert_eq!(
        state(&path)["sessionMessages"][A],
        fresh["sessionMessages"][A]
    );
    let late = save_project_state(path, mirror().to_string(), None);
    assert!(matches!(late, Err(e) if e == SESSION_HISTORY_CONFLICT));
    assert!(!secrets_in_db(&ws));
}

#[test]
fn a_late_undo_cannot_add_a_deleted_conversation_to_an_unchanged_empty_stack() {
    let ws = TestWorkspace::new("stale-undo-save");
    let path = ws.workspace_arg();
    save_desktop_session(
        path.clone(),
        A.into(),
        metadata(A).to_string(),
        messages(A, SECRET).to_string(),
        None,
    )
    .unwrap();
    delete_session(path.clone(), A.into()).unwrap();
    let error = RestoreHistoryUpdate {
        expected_revision: String::new(),
        value: stack(),
    }
    .save(path.clone())
    .unwrap_err();
    assert_eq!(error, "restore-history-conflict");
    assert!(load_project_meta(path, HISTORY.into()).unwrap().is_none());
    assert!(!secrets_in_db(&ws));
}
