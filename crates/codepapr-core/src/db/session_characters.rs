use std::fs;
use std::io::Read;
use std::path::Path;

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;

pub(super) const MIGRATION_VERSION: i64 = 11;
const LEGACY_MAP_KEY: &str = "session_active_characters";
const BINDING_CONFLICT: &str = "session-character-conflict";

pub(super) fn migrate(conn: &Connection, workspace: &Path) -> Result<(), String> {
    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|err| format!("Could not start session character migration: {err}"))?;
    let version: i64 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|err| format!("Could not read workspace schema version: {err}"))?;
    if version >= MIGRATION_VERSION {
        return Ok(());
    }
    let has_column: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('sessions') WHERE name = 'active_character_id')",
        [],
        |row| row.get(0),
    ).map_err(|err| format!("Could not inspect session character column: {err}"))?;
    if !has_column {
        tx.execute_batch("ALTER TABLE sessions ADD COLUMN active_character_id TEXT;")
            .map_err(|err| format!("Could not add the session character column: {err}"))?;
        backfill(&tx, workspace)?;
    }
    tx.pragma_update(None, "user_version", MIGRATION_VERSION)
        .map_err(|err| format!("Could not set the session character schema version: {err}"))?;
    tx.commit()
        .map_err(|err| format!("Could not commit session character migration: {err}"))
}

fn backfill(conn: &Connection, workspace: &Path) -> Result<(), String> {
    let map = conn
        .query_row(
            "SELECT value FROM project_meta WHERE key = ?1",
            [LEGACY_MAP_KEY],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|err| format!("Could not read legacy session bindings: {err}"))?;
    if let Some(map) = map {
        // Existence of the map is authoritative. Missing, explicit null, and
        // malformed entries cannot revive a binding from the older snapshot.
        if let Ok(Value::Object(entries)) = serde_json::from_str::<Value>(&map) {
            for (session_id, value) in entries {
                if let Some(character_id) = value.as_str().and_then(normalize_id) {
                    conn.execute(
                        "UPDATE sessions SET active_character_id = ?1 WHERE id = ?2",
                        params![character_id, session_id],
                    )
                    .map_err(|err| format!("Could not backfill a session character: {err}"))?;
                }
            }
        }
        return Ok(());
    }

    let snapshot =
        super::read_project_state_value(conn)?.or_else(|| read_legacy_state_file(workspace));
    let Some(snapshot) = snapshot else {
        return Ok(());
    };
    let Ok(state) = serde_json::from_str::<Value>(&snapshot) else {
        return Ok(());
    };
    let Some(sessions) = state.get("sessions").and_then(Value::as_array) else {
        return Ok(());
    };
    for session in sessions {
        let Some(session_id) = session.get("id").and_then(Value::as_str) else {
            continue;
        };
        let Some(character_id) = session
            .get("activeCharacterId")
            .and_then(Value::as_str)
            .and_then(normalize_id)
        else {
            continue;
        };
        let created_at = session
            .get("createdAt")
            .and_then(Value::as_i64)
            .unwrap_or(0);
        conn.execute(
            "UPDATE sessions SET active_character_id = ?1 WHERE id = ?2 AND created_at = ?3",
            params![character_id, session_id, created_at],
        )
        .map_err(|err| format!("Could not restore a legacy session character: {err}"))?;
    }
    Ok(())
}

fn read_legacy_state_file(workspace: &Path) -> Option<String> {
    let path = workspace.join(super::LEGACY_STATE_FILE);
    let metadata = fs::symlink_metadata(&path).ok()?;
    if !metadata.is_file() || metadata.len() > super::MAX_PROJECT_STATE_JSON_BYTES as u64 {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    if !crate::shared::path_is_same_or_child(&resolved, workspace) {
        return None;
    }
    let mut content = String::new();
    fs::File::open(resolved)
        .ok()?
        .take((super::MAX_PROJECT_STATE_JSON_BYTES + 1) as u64)
        .read_to_string(&mut content)
        .ok()?;
    (content.len() <= super::MAX_PROJECT_STATE_JSON_BYTES).then_some(content)
}

fn normalize_id(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()).then_some(value)
}

pub fn set_session_character(
    workspace_path: String,
    session_id: String,
    expected_created_at: i64,
    character_id: Option<String>,
) -> Result<(), String> {
    let character_id = character_id
        .as_deref()
        .map(|id| normalize_id(id).ok_or("Character ID must not be empty"))
        .transpose()?;
    let (conn, ..) = super::open_project_db(&workspace_path)?;
    let updated = conn.execute(
        "UPDATE sessions SET active_character_id = ?1 WHERE id = ?2 AND created_at = ?3 AND archived_at IS NULL",
        params![character_id, session_id, expected_created_at],
    ).map_err(|err| format!("Could not update session character: {err}"))?;
    if updated != 1 {
        return Err(BINDING_CONFLICT.into());
    }
    Ok(())
}

pub fn clear_session_character_bindings(
    workspace_path: String,
    character_id: String,
) -> Result<(), String> {
    let character_id = normalize_id(&character_id).ok_or("Character ID must not be empty")?;
    let (conn, ..) = super::open_project_db(&workspace_path)?;
    conn.execute(
        "UPDATE sessions SET active_character_id = NULL WHERE active_character_id = ?1",
        [character_id],
    )
    .map_err(|err| format!("Could not clear deleted character bindings: {err}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db;
    use crate::test_helpers::TestWorkspace;
    use serde_json::json;
    use std::collections::HashMap;

    fn v10_database(workspace: &TestWorkspace) -> Connection {
        let (_, path) = db::project_db_path(&workspace.workspace_arg()).unwrap();
        let conn = Connection::open(path).unwrap();
        db::init_project_schema(&conn).unwrap();
        conn.pragma_update(None, "user_version", 9_i64).unwrap();
        db::migrate_project_db_v10(&conn).unwrap();
        for id in ["bound", "explicit-null", "missing", "malformed", "archived"] {
            db::write_session_metadata(&conn, id, &json!({ "id": id, "createdAt": 12 })).unwrap();
        }
        conn.execute(
            "UPDATE sessions SET archived_at = 13 WHERE id = 'archived'",
            [],
        )
        .unwrap();
        conn
    }

    fn bindings(workspace: &TestWorkspace, archived: bool) -> HashMap<String, Option<String>> {
        let sessions = if archived {
            db::load_archived_sessions(workspace.workspace_arg())
        } else {
            db::load_sessions(workspace.workspace_arg())
        }
        .unwrap();
        let sessions: Vec<Value> = serde_json::from_str(&sessions.sessions_json).unwrap();
        sessions
            .into_iter()
            .map(|session| {
                (
                    session["id"].as_str().unwrap().to_owned(),
                    serde_json::from_value(session.get("activeCharacterId").unwrap().clone())
                        .unwrap(),
                )
            })
            .collect()
    }

    #[test]
    fn v11_prefers_present_session_map_over_legacy_bindings() {
        let workspace = TestWorkspace::new("v11-session-character-map");
        let conn = v10_database(&workspace);
        let historic = ["bound", "explicit-null", "missing", "malformed", "archived"].map(
            |id| json!({ "id": id, "createdAt": 12, "activeCharacterId": "old-snapshot-role" }),
        );
        db::write_project_state_value(&conn, &json!({ "sessions": historic }).to_string()).unwrap();
        let map = r#"{"bound":"current-role","explicit-null":null,"malformed":false,"archived":"archive-role"}"#;
        conn.execute(
            "INSERT INTO project_meta (key, value, updated_at) VALUES (?1, ?2, 1)",
            params![LEGACY_MAP_KEY, map],
        )
        .unwrap();
        drop(conn);

        assert_eq!(
            bindings(&workspace, false),
            HashMap::from([
                ("bound".into(), Some("current-role".into())),
                ("explicit-null".into(), None),
                ("missing".into(), None),
                ("malformed".into(), None),
            ])
        );
        assert_eq!(
            bindings(&workspace, true)["archived"].as_deref(),
            Some("archive-role")
        );
        let (conn, ..) = db::open_project_db(&workspace.workspace_arg()).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, MIGRATION_VERSION);
    }

    #[test]
    fn v11_falls_back_to_legacy_state_only_when_map_is_absent() {
        for (file_only, map, expected) in [
            (false, None, Some("legacy-role")),
            (true, None, Some("legacy-role")),
            (false, Some("invalid JSON"), None),
        ] {
            let workspace = TestWorkspace::new("v11-session-character-legacy");
            let conn = v10_database(&workspace);
            let legacy = json!({ "sessions": [
                { "id": "bound", "createdAt": 12, "activeCharacterId": "legacy-role" },
                { "id": "missing", "createdAt": 9, "activeCharacterId": "obsolete-role" },
            ] })
            .to_string();
            if file_only {
                fs::write(workspace.file_path(".CodePapr/state.json"), legacy).unwrap();
            } else {
                db::write_project_state_value(&conn, &legacy).unwrap();
            }
            if let Some(map) = map {
                conn.execute(
                    "INSERT INTO project_meta (key, value, updated_at) VALUES (?1, ?2, 1)",
                    params![LEGACY_MAP_KEY, map],
                )
                .unwrap();
            }
            drop(conn);
            let sessions = bindings(&workspace, false);
            assert_eq!(sessions["bound"].as_deref(), expected);
            assert_eq!(sessions["missing"], None);
        }
    }

    #[test]
    fn session_character_survives_metadata_and_history_saves_and_clears_only_matches() {
        use db::{
            archive_session, delete_session, load_session_snapshot, save_desktop_session,
            save_session, update_session,
        };

        let workspace = TestWorkspace::new("session-character-cas");
        let ws = workspace.workspace_arg();
        let metadata = |id, created_at| {
            json!({ "id": id, "createdAt": created_at, "activeCharacterId": "stale-autosave" })
                .to_string()
        };
        let initial = save_desktop_session(
            ws.clone(),
            "first".into(),
            metadata("first", 14),
            "[]".into(),
            None,
        )
        .unwrap();
        assert_eq!(bindings(&workspace, false)["first"], None);
        set_session_character(ws.clone(), "first".into(), 14, Some("selected-role".into()))
            .unwrap();
        assert_eq!(
            load_session_snapshot(ws.clone(), "first".into())
                .unwrap()
                .revision
                .as_deref(),
            Some(initial.as_str())
        );
        update_session(ws.clone(), metadata("first", 14)).unwrap();
        save_desktop_session(
            ws.clone(),
            "first".into(),
            metadata("first", 14),
            r#"[{"id":"m1","role":"user","content":"fixture","timestamp":15}]"#.into(),
            Some(initial),
        )
        .unwrap();
        assert_eq!(
            bindings(&workspace, false)["first"].as_deref(),
            Some("selected-role")
        );

        save_session(ws.clone(), metadata("second", 15)).unwrap();
        save_session(ws.clone(), metadata("unrelated", 16)).unwrap();
        set_session_character(
            ws.clone(),
            "second".into(),
            15,
            Some("selected-role".into()),
        )
        .unwrap();
        set_session_character(
            ws.clone(),
            "unrelated".into(),
            16,
            Some("other-role".into()),
        )
        .unwrap();
        archive_session(ws.clone(), "first".into()).unwrap();
        assert_eq!(
            set_session_character(ws.clone(), "first".into(), 14, None).unwrap_err(),
            BINDING_CONFLICT
        );
        assert_eq!(
            bindings(&workspace, true)["first"].as_deref(),
            Some("selected-role")
        );
        clear_session_character_bindings(ws.clone(), "selected-role".into()).unwrap();
        assert_eq!(bindings(&workspace, true)["first"], None);
        assert_eq!(bindings(&workspace, false)["second"], None);
        assert_eq!(
            bindings(&workspace, false)["unrelated"].as_deref(),
            Some("other-role")
        );

        delete_session(ws.clone(), "first".into()).unwrap();
        save_session(ws.clone(), metadata("first", 17)).unwrap();
        assert_eq!(
            set_session_character(ws.clone(), "first".into(), 14, Some("old-role".into()))
                .unwrap_err(),
            BINDING_CONFLICT
        );
        set_session_character(ws.clone(), "first".into(), 17, Some("new-role".into())).unwrap();
        set_session_character(ws, "first".into(), 17, None).unwrap();
        assert_eq!(bindings(&workspace, false)["first"], None);
    }
}
