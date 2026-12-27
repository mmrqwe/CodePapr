//! Some early desktops created the schema before importing the JSON snapshot.
//! Recover only a truly empty normalized store. An empty sidebar may still
//! have archived sessions or intentionally cleared project metadata.
use super::{cleanup, migrate, read_source, PROJECT_STATE_KEY};
use crate::db::session_characters;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde_json::Value;
use std::path::Path;

fn pending(conn: &Connection) -> Result<(bool, bool), String> {
    conn.query_row(
        "SELECT NOT EXISTS(SELECT 1 FROM sessions) AND NOT EXISTS(SELECT 1 FROM project_meta),
         EXISTS(SELECT 1 FROM project_meta WHERE key='message_checkpoints')",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .map_err(|e| format!("Could not check legacy session state: {e}"))
}

pub(in crate::db) fn prepare(conn: &Connection, workspace: &Path) -> Result<(), String> {
    let (empty, anchors) = pending(conn)?;
    if !anchors {
        if !empty {
            return Ok(());
        }
        // A project.json with just a name/config is common. Do not acquire
        // SQLite's writer lock on every empty project open.
        let snapshot: Option<bool> = conn
            .query_row(
                "SELECT trim(value) <> '{}' FROM project_state WHERE key=?1",
                [PROJECT_STATE_KEY],
                |row| row.get(0),
            )
            .optional()
            .map_err(|e| format!("Could not check legacy project snapshot: {e}"))?;
        match snapshot {
            Some(false) => return Ok(()),
            None if read_source(workspace)?.is_none() => return Ok(()),
            _ => {}
        }
    }

    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|e| format!("Could not start legacy session import: {e}"))?;
    // Another window may have completed the import or added a session.
    let imported = if pending(&tx)?.0 {
        let source = migrate(&tx, workspace)?;
        session_characters::backfill(&tx, workspace)?;
        source
    } else {
        None
    };
    migrate_anchors(&tx)?;
    tx.commit()
        .map_err(|e| format!("Could not commit legacy sessions: {e}"))?;
    if let Some(raw) = imported {
        cleanup(workspace, &raw);
    }
    Ok(())
}

fn migrate_anchors(conn: &Connection) -> Result<(), String> {
    let raw: Option<String> = conn
        .query_row(
            "SELECT value FROM project_meta WHERE key='message_checkpoints'",
            [],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("Could not read legacy checkpoints: {e}"))?;
    let Some(raw) = raw else { return Ok(()) };
    if !import_anchors(conn, &raw)? {
        // Keep the exact source outside the active metadata. This also prevents
        // an orphan from being assigned to a different message with a reused ID.
        conn.execute(
            "INSERT INTO project_state(key, value, updated_at)
             SELECT 'legacy.message_checkpoints.' || lower(hex(randomblob(8))), value, updated_at
             FROM project_meta WHERE key='message_checkpoints' AND NOT EXISTS(
                 SELECT 1 FROM project_state WHERE key GLOB 'legacy.message_checkpoints.*' AND value=?1
             )",
            [&raw],
        ).map_err(|e| format!("Could not preserve unresolved legacy checkpoints: {e}"))?;
    }
    // Retiring the sole metadata key must not make a previously cleared
    // project appear uninitialized to the next reader.
    conn.execute(
        "INSERT INTO project_meta(key, value, updated_at)
         SELECT 'active_session_id', 'null', updated_at FROM project_meta
         WHERE key='message_checkpoints' AND NOT EXISTS(SELECT 1 FROM sessions)
           AND NOT EXISTS(SELECT 1 FROM project_meta WHERE key<>'message_checkpoints')",
        [],
    )
    .map_err(|e| format!("Could not mark legacy checkpoint import: {e}"))?;
    conn.execute(
        "DELETE FROM project_meta WHERE key='message_checkpoints'",
        [],
    )
    .map_err(|e| format!("Could not complete checkpoint import: {e}"))?;
    Ok(())
}

fn import_anchors(conn: &Connection, raw: &str) -> Result<bool, String> {
    let Ok(Value::Object(anchors)) = serde_json::from_str(raw) else {
        return Ok(false);
    };
    let mut complete = true;
    let mut insert = conn.prepare(
        "INSERT INTO checkpoint_timeline (session_id, message_id, sha, label, file_count, created_at)
         SELECT session_id, id, ?2, 'Imported checkpoint', 0, timestamp FROM messages
         WHERE id=?1 AND role='user'
         AND NOT EXISTS(SELECT 1 FROM checkpoint_timeline WHERE message_id=?1)",
    ).map_err(|e| format!("Could not prepare legacy checkpoint import: {e}"))?;
    for (message, value) in anchors {
        let Some(sha) = value.as_str().filter(|sha| {
            matches!(sha.len(), 40 | 64) && sha.bytes().all(|b| b.is_ascii_hexdigit())
        }) else {
            complete = false;
            continue;
        };
        // The old map didn't store ownership. Resolve it by the message primary
        // key, never by whichever session happens to be active at startup.
        let inserted = insert
            .execute(params![message, sha])
            .map_err(|e| format!("Could not import legacy checkpoint: {e}"))?;
        complete &= inserted == 1;
    }
    Ok(complete)
}
