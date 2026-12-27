use super::super::*;
use crate::test_helpers::TestWorkspace;
use serde_json::json;

fn backup_values(conn: &Connection) -> Vec<String> {
    let mut stmt = conn
        .prepare("SELECT value FROM project_state WHERE key GLOB 'legacy.message_checkpoints.*' ORDER BY value")
        .unwrap();
    stmt.query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap()
}

#[test]
fn one_bad_anchor_does_not_discard_valid_or_unrecognized_data() {
    let ws = TestWorkspace::new("partial-legacy-anchors");
    let (conn, workspace, _) = open_project_db(&ws.workspace_arg()).unwrap();
    save_session(ws.workspace_arg(), r#"{"id":"one","createdAt":4}"#.into()).unwrap();
    let add_message = |id: &str, index: i64| {
        conn.execute(
            "INSERT INTO messages(id, session_id, message_index, role, content, timestamp)
            VALUES (?1, 'one', ?2, 'user', 'text', 3)",
            params![id, index],
        )
        .unwrap();
    };
    add_message("eligible", 0);
    add_message("existing", 1);
    add_message("invalid", 2);
    save_checkpoint_record(
        ws.workspace_arg(),
        "one".into(),
        "existing".into(),
        "latest".into(),
        "Current".into(),
        4,
    )
    .unwrap();
    let raw = json!({"eligible":"c".repeat(40), "existing":"d".repeat(40),
        "invalid":false, "reused":"e".repeat(40)})
    .to_string();
    save_project_meta(
        ws.workspace_arg(),
        "message_checkpoints".into(),
        raw.clone(),
    )
    .unwrap();
    super::prepare(&conn, &workspace).unwrap();
    add_message("reused", 3);
    super::prepare(&conn, &workspace).unwrap();
    let records = load_checkpoint_records(ws.workspace_arg(), None).unwrap();
    assert_eq!(records.len(), 2);
    assert_eq!(records[0].sha, "latest");
    assert_eq!(records[1].message_id, "eligible");
    assert_eq!(backup_values(&conn), vec![raw]);
    assert!(!load_all_project_meta(ws.workspace_arg())
        .unwrap()
        .meta_json
        .contains("message_checkpoints"));
}

#[test]
fn malformed_anchors_are_retired_once_without_reactivating_a_deleted_snapshot() {
    let ws = TestWorkspace::new("malformed-legacy-anchors");
    let (conn, workspace, _) = open_project_db(&ws.workspace_arg()).unwrap();
    save_project_state(
        ws.workspace_arg(),
        r#"{"sessions":[{"id":"deleted"}]}"#.into(),
        None,
    )
    .unwrap();
    for raw in ["(invalid", "[0]", "(invalid"] {
        save_project_meta(ws.workspace_arg(), "message_checkpoints".into(), raw.into()).unwrap();
        super::prepare(&conn, &workspace).unwrap();
        assert!(!load_all_project_meta(ws.workspace_arg())
            .unwrap()
            .meta_json
            .contains("message_checkpoints"));
    }
    assert_eq!(backup_values(&conn), vec!["(invalid", "[0]"]);
    assert_eq!(
        load_sessions(ws.workspace_arg()).unwrap().sessions_json,
        "[]"
    );
}

#[test]
fn clean_and_config_only_reads_never_compete_with_a_writer() {
    let ws = TestWorkspace::new("empty-legacy-project");
    let (reader, workspace, _) = open_project_db(&ws.workspace_arg()).unwrap();
    let (writer, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    reader.busy_timeout(std::time::Duration::ZERO).unwrap();
    let path = ws.file_path(LEGACY_PROJECT_FILE);
    fs::write(&path, r#"{"name":"Keep me"}"#).unwrap();
    for empty in [false, true] {
        if empty {
            write_project_state_value(&writer, "{}").unwrap();
        }
        writer.execute_batch("BEGIN IMMEDIATE").unwrap();
        super::prepare(&reader, &workspace).unwrap();
        writer.execute_batch("ROLLBACK").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), r#"{"name":"Keep me"}"#);
    }
}
