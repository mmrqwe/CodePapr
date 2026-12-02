use rusqlite::{params, Connection, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{decode_message_row, open_project_db, unix_millis};

const KEY_PREFIX: &str = "memory-curator-retry:";
const MAX_RETRIES: usize = 3;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceRange {
    session_id: String,
    start_message_id: String,
    end_message_id: String,
    trigger: Trigger,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum Trigger {
    Turn,
    Compact,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum RetryRequest {
    Load,
    Defer { source: SourceRange },
    Complete { ids: Vec<String> },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RetryMaterial {
    id: String,
    trigger: Trigger,
    messages: Vec<Value>,
}

pub fn process(workspace: &str, request: RetryRequest) -> Result<Vec<RetryMaterial>, String> {
    let (mut connection, ..) = open_project_db(workspace)?;
    match request {
        RetryRequest::Load => load(&mut connection),
        RetryRequest::Defer { source } => {
            for id in [
                &source.session_id,
                &source.start_message_id,
                &source.end_message_id,
            ] {
                if id.is_empty() || id.len() > 256 || id.chars().any(char::is_control) {
                    return Err("Invalid project memory retry source".into());
                }
            }
            let value = serde_json::to_string(&source).map_err(|err| err.to_string())?;
            let key = format!("{KEY_PREFIX}{:x}", Sha256::digest(value.as_bytes()));
            let tx = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            tx.execute(
                "INSERT OR REPLACE INTO project_state (key, value, updated_at) VALUES (?1, ?2, ?3)",
                params![key, value, unix_millis()?],
            )
            .map_err(db_error)?;
            tx.execute(
                "DELETE FROM project_state WHERE key IN (
                    SELECT key FROM project_state WHERE key GLOB 'memory-curator-retry:*'
                    ORDER BY rowid DESC LIMIT -1 OFFSET ?1
                )",
                [MAX_RETRIES],
            )
            .map_err(db_error)?;
            tx.commit().map_err(db_error)?;
            Ok(Vec::new())
        }
        RetryRequest::Complete { ids } => {
            if ids.len() > MAX_RETRIES || ids.iter().any(|id| !valid_retry_id(id)) {
                return Err("Invalid completed project memory retry IDs".into());
            }
            let tx = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(db_error)?;
            for id in ids {
                tx.execute(
                    "DELETE FROM project_state WHERE key = ?1",
                    [format!("{KEY_PREFIX}{id}")],
                )
                .map_err(db_error)?;
            }
            tx.commit().map_err(db_error)?;
            Ok(Vec::new())
        }
    }
}

fn load(connection: &mut Connection) -> Result<Vec<RetryMaterial>, String> {
    let tx = connection.transaction().map_err(db_error)?;
    let entries = {
        let mut stmt = tx.prepare(
            "SELECT key, value FROM project_state WHERE key GLOB 'memory-curator-retry:*' ORDER BY rowid LIMIT ?1",
        ).map_err(db_error)?;
        let rows = stmt
            .query_map([MAX_RETRIES], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(db_error)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(db_error)?
    };
    let mut result = Vec::new();
    for (key, value) in entries {
        let Some(id) = key.strip_prefix(KEY_PREFIX).filter(|id| valid_retry_id(id)) else {
            continue;
        };
        let Ok(source) = serde_json::from_str::<SourceRange>(&value) else {
            continue;
        };
        let messages = load_source(&tx, &source)?;
        if !messages.is_empty() {
            result.push(RetryMaterial {
                id: id.into(),
                trigger: source.trigger,
                messages,
            });
        }
    }
    Ok(result)
}

fn load_source(connection: &Connection, source: &SourceRange) -> Result<Vec<Value>, String> {
    let mut stmt = connection.prepare(
        "SELECT m.id, m.role, m.work_mode, m.content, NULL, NULL, m.extras, m.timestamp
         FROM messages m
         JOIN messages a ON a.id = ?2 AND a.session_id = ?1
         JOIN messages b ON b.id = ?3 AND b.session_id = ?1
         WHERE m.session_id = ?1 AND m.message_index BETWEEN MAX(a.message_index, b.message_index - 511) AND b.message_index
         ORDER BY m.message_index ASC",
    ).map_err(db_error)?;
    let rows = stmt
        .query_map(
            params![
                source.session_id,
                source.start_message_id,
                source.end_message_id
            ],
            |row| {
                let mut message = decode_message_row(row, false)?;
                if let Some(fields) = message.as_object_mut() {
                    fields.retain(|key, _| {
                        matches!(
                            key.as_str(),
                            "id" | "role"
                                | "content"
                                | "workMode"
                                | "synthetic"
                                | "hidden"
                                | "contextCheckpoint"
                                | "projectMemoryScope"
                        )
                    });
                    if fields
                        .get("contextCheckpoint")
                        .is_some_and(|checkpoint| !checkpoint.is_null())
                    {
                        fields.insert("contextCheckpoint".into(), Value::Bool(true));
                    }
                }
                Ok(message)
            },
        )
        .map_err(db_error)?;
    rows.collect::<Result<_, _>>().map_err(db_error)
}

fn valid_retry_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn db_error(error: rusqlite::Error) -> String {
    format!("Could not access project memory retries: {error}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::TestWorkspace;

    fn write_history(workspace: &str) {
        let (connection, ..) = open_project_db(workspace).unwrap();
        connection.execute_batch(
            r#"INSERT INTO sessions (id, name, provider, model, created_at) VALUES
               ('project', 'project', 'fake', 'fake', 1), ('other', 'other', 'fake', 'fake', 2);
             INSERT INTO messages (id, session_id, message_index, role, content, reasoning_content, extras, timestamp) VALUES
               ('user', 'project', 0, 'user', 'Keep the project''s port.', 'raw reasoning', '{"projectMemoryScope":"project","promptContent":"raw prompt"}', 1),
               ('reply', 'project', 1, 'assistant', 'The port is 4300.', NULL, NULL, 2),
               ('other-user', 'other', 0, 'user', 'other session content', NULL, NULL, 3);"#,
        ).unwrap();
    }

    fn defer(workspace: &str, session_id: &str, start: &str, end: &str) {
        process(
            workspace,
            RetryRequest::Defer {
                source: SourceRange {
                    session_id: session_id.into(),
                    start_message_id: start.into(),
                    end_message_id: end.into(),
                    trigger: Trigger::Compact,
                },
            },
        )
        .unwrap();
    }

    #[test]
    fn retries_reload_source_across_connections_and_never_store_transcript_copies() {
        let dir = TestWorkspace::new("memory-retry");
        let workspace = dir.path.to_str().unwrap();
        write_history(workspace);
        defer(workspace, "project", "user", "reply");
        defer(workspace, "project", "user", "other-user");
        let other = TestWorkspace::new("memory-retry-other");
        assert!(process(other.path.to_str().unwrap(), RetryRequest::Load)
            .unwrap()
            .is_empty());

        let mut restored = process(workspace, RetryRequest::Load).unwrap();
        assert_eq!(restored.len(), 1);
        let retry = restored.pop().unwrap();
        assert_eq!(retry.messages.len(), 2);
        assert_eq!(retry.messages[0]["projectMemoryScope"], "project");
        assert_eq!(retry.messages[1]["content"], "The port is 4300.");
        assert!(!retry.messages[0].to_string().contains("raw"));
        let (connection, ..) = open_project_db(workspace).unwrap();
        let value: String = connection
            .query_row(
                "SELECT value FROM project_state WHERE key = ?1",
                [format!("{KEY_PREFIX}{}", retry.id)],
                |row| row.get(0),
            )
            .unwrap();
        assert!(!value.contains("4300"));

        process(
            workspace,
            RetryRequest::Complete {
                ids: vec![retry.id],
            },
        )
        .unwrap();
        assert!(process(workspace, RetryRequest::Load).unwrap().is_empty());
    }

    #[test]
    fn deleted_transcript_is_unavailable_and_pending_ranges_stay_bounded() {
        let dir = TestWorkspace::new("memory-retry-deleted");
        let workspace = dir.path.to_str().unwrap();
        write_history(workspace);
        for end in ["missing-1", "missing-2", "missing-3", "reply"] {
            defer(workspace, "project", "user", end);
        }
        let (connection, ..) = open_project_db(workspace).unwrap();
        let size: usize = connection
            .query_row(
                "SELECT COUNT(*) FROM project_state WHERE key GLOB 'memory-curator-retry:*'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(size, MAX_RETRIES);
        assert_eq!(process(workspace, RetryRequest::Load).unwrap().len(), 1);
        connection
            .execute("DELETE FROM sessions WHERE id = 'project'", [])
            .unwrap();
        assert!(process(workspace, RetryRequest::Load).unwrap().is_empty());
    }
}
