use super::*;
use serde_json::{json, Value};

const SESSION: &str = "chat";

fn message(id: &str) -> Value {
    json!({"id": id, "role": "user", "workMode":"agent", "content": "重复内容", "timestamp": 11})
}

fn save(ws: &str, messages: &[Value], expected: Option<&str>) -> Result<String, String> {
    save_desktop_session(
        ws.into(),
        SESSION.into(),
        json!({"id": SESSION, "name":"Chat", "createdAt":10}).to_string(),
        serde_json::to_string(messages).unwrap(),
        expected.map(str::to_owned),
    )
}

fn check_archive(ws: &str, messages: &[Value], revision: &str) {
    let snapshot = load_session_snapshot(ws.into(), SESSION.into()).unwrap();
    assert_eq!(snapshot.revision.as_deref(), Some(revision));
    let actual: Vec<Value> = serde_json::from_str(&snapshot.messages_json).unwrap();
    assert_eq!(actual, messages);
}

fn observe(ws: &str) -> Connection {
    let conn = open_session_db(ws).unwrap();
    conn.execute_batch(
        "CREATE TABLE writes(kind TEXT, id TEXT);
         CREATE TRIGGER observe_insert AFTER INSERT ON messages BEGIN
           INSERT INTO writes VALUES('insert',NEW.id);
         END;
         CREATE TRIGGER observe_delete AFTER DELETE ON messages BEGIN
           INSERT INTO writes VALUES('delete',OLD.id);
         END;
         CREATE TRIGGER observe_update AFTER UPDATE ON messages BEGIN
           INSERT INTO writes VALUES('update',NEW.id);
         END;",
    )
    .unwrap();
    conn
}

fn changes(conn: &Connection) -> Vec<String> {
    let result = conn
        .prepare("SELECT kind || ':' || id FROM writes ORDER BY rowid")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    conn.execute("DELETE FROM writes", []).unwrap();
    result
}

#[test]
fn repeated_text_appends_only_the_new_id_and_does_not_rewrite_ui_only_fields() {
    let workspace = TestWorkspace::new("desktop-append");
    let ws = workspace.workspace_arg();
    let mut transcript = vec![
        message("u1"),
        json!({"id":"a","role":"assistant","content":"好","timestamp":12,
        "toolInvocations":[{"id":"call","output":"完成"}],"reasoningContent":"分析","modelTier":"fast"}),
    ];
    let first = save(&ws, &transcript, None).unwrap();
    let conn = observe(&ws);
    transcript[1]["agentStep"] = json!("thinking");
    transcript.push(message("u2"));
    let next = save(&ws, &transcript, Some(&first)).unwrap();
    assert_ne!(first, next);
    assert_eq!(changes(&conn), ["insert:u2"]);
    transcript[1].as_object_mut().unwrap().remove("agentStep");
    check_archive(&ws, &transcript, &next);
    assert_eq!(
        save(&ws, &transcript, Some(&first)).unwrap_err(),
        SESSION_HISTORY_CONFLICT
    );
    let same = save(&ws, &transcript, Some(&next)).unwrap();
    assert_ne!(
        same, next,
        "A repeated nonempty save must still invalidate earlier writers"
    );
    check_archive(&ws, &transcript, &same);
}

#[test]
fn checkpoint_insertion_branch_and_undo_preserve_order_and_release_the_discarded_suffix() {
    let workspace = TestWorkspace::new("desktop-branch");
    let ws = workspace.workspace_arg();
    let mut transcript = vec![message("u1"), message("u2"), message("u3")];
    let mut revision = save(&ws, &transcript, None).unwrap();
    let conn = observe(&ws);
    transcript.insert(
        2,
        json!({"id":"checkpoint","timestamp":11,"role":"assistant","content":"",
        "hidden":true,"synthetic":true,"contextCheckpoint":{"summary":"摘要","generation":1}}),
    );
    revision = save(&ws, &transcript, Some(&revision)).unwrap();
    assert_eq!(
        changes(&conn),
        ["delete:u3", "insert:checkpoint", "insert:u3"]
    );
    check_archive(&ws, &transcript, &revision);
    transcript.swap(2, 3);
    revision = save(&ws, &transcript, Some(&revision)).unwrap();
    check_archive(&ws, &transcript, &revision);
    changes(&conn);
    transcript.truncate(3);
    revision = save(&ws, &transcript, Some(&revision)).unwrap();
    assert_eq!(changes(&conn), ["delete:checkpoint"]);
    transcript[2] = message("branch");
    revision = save(&ws, &transcript, Some(&revision)).unwrap();
    assert_eq!(changes(&conn), ["delete:u3", "insert:branch"]);
    check_archive(&ws, &transcript, &revision);
    let empty = save(&ws, &[], Some(&revision)).unwrap();
    check_archive(&ws, &[], &empty);
    assert_eq!(save(&ws, &[], Some(&empty)).unwrap(), empty);
}

#[test]
fn every_persisted_field_can_change_with_the_same_id() {
    let workspace = TestWorkspace::new("desktop-replace");
    let ws = workspace.workspace_arg();
    let mut transcript = vec![message("u1"), message("u2")];
    let mut revision = save(&ws, &transcript, None).unwrap();
    let conn = observe(&ws);
    for (key, value) in [
        ("timestamp", json!(99)),
        ("promptContent", json!("附加")),
        ("workMode", json!("ask")),
        ("role", json!("assistant")),
        ("content", json!("答案")),
        ("toolInvocations", json!([{"id":"t","output":"✓"}])),
        ("reasoningContent", json!("推理")),
        ("images", json!([{"path":"a.png","data":""}])),
    ] {
        transcript[1][key] = value;
        revision = save(&ws, &transcript, Some(&revision)).unwrap();
        assert_eq!(changes(&conn), ["delete:u2", "insert:u2"], "{key}");
        check_archive(&ws, &transcript, &revision);
    }
    transcript[1] = message("u2");
    revision = save(&ws, &transcript, Some(&revision)).unwrap();
    check_archive(&ws, &transcript, &revision);
}

#[test]
fn duplicate_id_rolls_back_suffix_and_sparse_indices_are_repaired() {
    let workspace = TestWorkspace::new("desktop-indices");
    let ws = workspace.workspace_arg();
    let transcript = vec![message("a"), message("b"), message("c")];
    let first = save(&ws, &transcript, None).unwrap();
    let conn = observe(&ws);
    assert!(save(
        &ws,
        &[message("a"), message("d"), message("a")],
        Some(&first)
    )
    .is_err());
    check_archive(&ws, &transcript, &first);
    assert!(changes(&conn).is_empty());
    for (id, position) in [("c", 9), ("a", -1)] {
        conn.execute(
            "UPDATE messages SET message_index = ?1 WHERE id = ?2",
            params![position, id],
        )
        .unwrap();
        let old = read_session_history_version(&conn, SESSION)
            .unwrap()
            .unwrap()
            .revision;
        let new = save(&ws, &transcript, Some(&old)).unwrap();
        check_archive(&ws, &transcript, &new);
        let indices: String = conn
            .query_row(
                "SELECT group_concat(message_index) FROM
            (SELECT message_index FROM messages ORDER BY message_index)",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(indices, "0,1,2");
    }
}

#[test]
fn corrupt_suffix_still_blocks_truncation_or_replacement() {
    let workspace = TestWorkspace::new("desktop-corrupt");
    let ws = workspace.workspace_arg();
    let transcript = vec![message("a"), message("b"), message("c")];
    save(&ws, &transcript, None).unwrap();
    let conn = observe(&ws);
    conn.execute("UPDATE messages SET extras = '{' WHERE id='c'", [])
        .unwrap();
    let rev = read_session_history_version(&conn, SESSION)
        .unwrap()
        .unwrap()
        .revision;
    changes(&conn);
    for proposed in [&transcript[..1], &transcript[..], &[]] {
        assert!(save(&ws, proposed, Some(&rev))
            .unwrap_err()
            .contains("decode session history"));
        assert!(changes(&conn).is_empty());
    }
}
