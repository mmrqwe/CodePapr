//! A second window can hold an old compatibility snapshot after deletion.
//! Only restrict IDs the user explicitly erased. Older databases can have
//! legitimate snapshots without any normalized session rows.
use super::{
    read_project_state_value, unix_millis, write_project_state_value, SESSION_HISTORY_CONFLICT,
};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[cfg(test)]
mod late_writes;
mod mirror;
const WAL_PENDING: &str = "session-cleanup.wal-pending";

#[derive(Clone, Copy, PartialEq)]
pub(super) enum Erase {
    Session,
    Contents,
}

fn guard_key(id: &str) -> String {
    format!("session-cleanup.guard:{:x}", Sha256::digest(id.as_bytes()))
}

fn db_error(e: rusqlite::Error) -> String {
    format!("清理会话兼容数据失败: {e}")
}

pub(super) fn clear_legacy(conn: &Connection, id: &str) -> Result<(), String> {
    super::restore_history::forget_session(conn, id, None)?;
    erase(conn, id, Erase::Contents)
}

/// The caller has already removed the rows or verified an explicit clear.
/// No part of the logical deletion may be deferred to a later desktop save.
pub(super) fn erase(conn: &Connection, id: &str, scope: Erase) -> Result<(), String> {
    super::clear_session_context(conn, id)?;
    if scope == Erase::Contents {
        conn.execute("DELETE FROM checkpoint_timeline WHERE session_id=?1", [id])
            .map_err(db_error)?;
    }
    conn.execute(
        "DELETE FROM project_state WHERE key GLOB 'memory-curator-retry:*'
         AND CASE WHEN json_valid(value) THEN json_extract(value,'$.sessionId')=?1 ELSE 0 END",
        [id],
    )
    .map_err(db_error)?;
    if let Some(raw) = read_project_state_value(conn)? {
        let mut state = super::validate_project_state_json(&raw)?;
        if mirror::erase(&mut state, id, scope) {
            write_project_state_value(conn, &state.to_string())?;
        }
    }
    for &key in mirror::META {
        let raw: Option<String> = conn
            .query_row(
                "SELECT value FROM project_meta WHERE key=?1",
                [key],
                |row| row.get(0),
            )
            .optional()
            .map_err(db_error)?;
        let Some(raw) = raw else { continue };
        if let Some(updated) =
            mirror::scrub_meta(key, &raw, |owner| Ok((owner == id).then_some(scope)))?
        {
            conn.execute(
                "UPDATE project_meta SET value=?1,updated_at=?2 WHERE key=?3",
                params![updated, unix_millis()?, key],
            )
            .map_err(db_error)?;
        }
    }
    // A guard has no conversation content and survives the WAL checkpoint.
    // Each cleanup uses a unique token so an older reader cannot acknowledge
    // a newer deletion while releasing the writer lock.
    conn.execute(
        "INSERT INTO project_state(key,value,updated_at) VALUES
         (?1,'1',?2), (?3,lower(hex(randomblob(16))),?2)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
        params![guard_key(id), unix_millis()?, WAL_PENDING],
    )
    .map_err(db_error)?;
    Ok(())
}

/// secure_delete is enabled on every project connection. Discard older WAL
/// frames without waiting for long-lived readers. A busy checkpoint leaves a
/// durable retry marker. Never report a committed deletion as a failed RPC.
pub(super) fn finish(conn: &Connection) {
    let Ok(token) = conn.query_row(
        "SELECT value FROM project_state WHERE key=?1",
        [WAL_PENDING],
        |row| row.get::<_, String>(0),
    ) else {
        return;
    };
    let Ok(timeout) = conn.pragma_query_value(None, "busy_timeout", |row| row.get::<_, u64>(0))
    else {
        return;
    };
    if conn.busy_timeout(std::time::Duration::ZERO).is_err() {
        return;
    }
    let busy = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
        row.get::<_, bool>(0)
    });
    if matches!(busy, Ok(false)) {
        let _ = conn.execute(
            "DELETE FROM project_state WHERE key=?1 AND value=?2",
            params![WAL_PENDING, token],
        );
    }
    let _ = conn.busy_timeout(std::time::Duration::from_millis(timeout));
}

fn has_guards(conn: &Connection) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM project_state WHERE key GLOB 'session-cleanup.guard:*')",
        [],
        |row| row.get(0),
    )
    .map_err(db_error)
}

// Bound work by the IDs in the incoming value, never by past deletion count.
// A cleared session can be used again, and an ID may be deliberately recreated.
fn protection(
    conn: &Connection,
    id: &str,
    snapshot: Option<(Option<i64>, &Value)>,
) -> Result<Option<Erase>, String> {
    let mut query = conn.prepare_cached(
        "SELECT s.created_at, (SELECT id FROM messages WHERE session_id=s.id ORDER BY message_index LIMIT 1)
         FROM project_state p LEFT JOIN sessions s ON s.id=?1 WHERE p.key=?2",
    ).map_err(db_error)?;
    let row = query
        .query_row(params![id, guard_key(id)], |r| {
            Ok((r.get::<_, Option<i64>>(0)?, r.get::<_, Option<String>>(1)?))
        })
        .optional()
        .map_err(db_error)?;
    let Some((created, first)) = row else {
        return Ok(None);
    };
    let Some(created) = created else {
        return Ok(Some(Erase::Session));
    };
    if let Some((owner, messages)) = snapshot {
        if owner.is_some_and(|v| v != created)
            || (first.is_some()
                && !messages.is_null()
                && messages[0]["id"].as_str() != first.as_deref())
        {
            return Err(SESSION_HISTORY_CONFLICT.into());
        }
    }
    Ok(first.is_none().then_some(Erase::Contents))
}

pub(super) fn was_erased(conn: &Connection, id: &str) -> Result<bool, String> {
    Ok(protection(conn, id, None)?.is_some())
}

/// A queued checkpoint can contain a preview of the user prompt. For sessions
/// with a previous erase, require its message to belong to the current turn
/// even if other messages have already been saved after the erase.
pub(super) fn check_unversioned_write(
    conn: &Connection,
    id: &str,
    message: Option<&str>,
) -> Result<(), String> {
    let stale = match message {
        Some(message) => conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM project_state WHERE key=?1)
             AND NOT EXISTS(SELECT 1 FROM messages WHERE session_id=?2 AND id=?3)",
                params![guard_key(id), id, message],
                |row| row.get(0),
            )
            .map_err(db_error)?,
        None => was_erased(conn, id)?,
    };
    if stale {
        return Err(SESSION_HISTORY_CONFLICT.into());
    }
    Ok(())
}

pub(super) fn filter_snapshot(conn: &Connection, copy: &mut Value) -> Result<bool, String> {
    if !has_guards(conn)? {
        return Ok(false);
    }
    let mut changed = false;
    for (id, owner) in mirror::owners(copy) {
        let snapshot = (owner, &copy["sessionMessages"][&id]);
        if let Some(scope) = protection(conn, &id, Some(snapshot))? {
            changed |= mirror::erase(copy, &id, scope);
        }
    }
    Ok(changed)
}

pub(super) fn filter_meta(conn: &Connection, key: &str, value: String) -> Result<String, String> {
    if (key != "pending_restore_undos" && !mirror::META.contains(&key)) || !has_guards(conn)? {
        return Ok(value);
    }
    Ok(mirror::scrub_meta(key, &value, |id| protection(conn, id, None))?.unwrap_or(value))
}
