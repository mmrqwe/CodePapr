//! Consistent history snapshots and revision-checked desktop and CLI saves.

use super::sessions::{update_session_metadata, write_session_metadata};
use super::{
    open_project_db, open_session_db, row_to_message_json, session_cleanup, session_context,
    session_messages, unix_millis, RestoreHistoryUpdate,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionSnapshot {
    pub(super) messages_json: String,
    pub(super) revision: Option<String>,
    pub(super) context_revision: String,
    pub(super) context_message_ids: Option<Vec<String>>,
}

pub(super) struct SessionHistoryVersion {
    pub(super) revision: String,
    pub(super) archived: bool,
}

pub(super) const SESSION_HISTORY_CONFLICT: &str = "session-history-conflict";

pub(super) fn read_session_history_version(conn: &Connection, session_id: &str) -> Result<Option<SessionHistoryVersion>, String> {
    let version = conn.query_row(
        "SELECT history_revision, archived_at IS NOT NULL FROM sessions WHERE id = ?1",
        [session_id],
        |row| Ok(SessionHistoryVersion { revision: row.get(0)?, archived: row.get(1)? }),
    ).optional().map_err(|err| format!("Could not read session metadata: {err}"))?;
    if version.as_ref().is_some_and(|version| {
        version.revision.len() != 64 || !version.revision.bytes().all(|byte| byte.is_ascii_hexdigit())
    }) {
        return Err("Invalid stored session history revision".into());
    }
    Ok(version)
}

fn read_session_history_messages(
    conn: &Connection,
    session_id: &str,
    has_session: bool,
) -> Result<Vec<serde_json::Value>, String> {
    let mut stmt = conn.prepare(session_messages::SELECT_HISTORY)
        .map_err(|err| format!("Could not read session history: {err}"))?;
    let messages = stmt.query_map([session_id], row_to_message_json)
        .map_err(|err| format!("Could not read session history: {err}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("Could not decode session history: {err}"))?;
    if !has_session && !messages.is_empty() {
        return Err("Session messages exist without session metadata".into());
    }
    Ok(messages)
}

pub fn load_session_snapshot(workspace_path: String, session_id: String) -> Result<SessionSnapshot, String> {
    let conn = open_session_db(&workspace_path)?;
    let tx = conn.unchecked_transaction().map_err(|err| format!("Could not begin session read: {err}"))?;
    let version = read_session_history_version(&tx, &session_id)?;
    if version.as_ref().is_some_and(|version| version.archived) {
        return Err("Restore the archived session before resuming it".into());
    }
    let messages = read_session_history_messages(&tx, &session_id, version.is_some())?;
    let context = session_context::read_session_context(&tx, &session_id, &messages)?;
    let messages_json = serde_json::to_string(&messages)
        .map_err(|err| format!("Could not encode session history: {err}"))?;
    Ok(SessionSnapshot {
        messages_json,
        revision: version.map(|version| version.revision),
        context_revision: context.revision,
        context_message_ids: context.message_ids,
    })
}

pub fn save_session_snapshot(
    workspace_path: String,
    session_id: String,
    session_json: String,
    messages_json: String,
    expected_revision: Option<String>,
) -> Result<(), String> {
    write_session_snapshot(workspace_path, session_id, session_json, messages_json, expected_revision, SessionWrite::Cli(None))
        .map(|_| ())
}

pub fn save_cli_session_snapshot(
    workspace_path: String,
    session_id: String,
    session_json: String,
    messages_json: String,
    expected_revision: Option<String>,
    expected_context_revision: String,
    context_message_ids: Option<Vec<String>>,
) -> Result<(), String> {
    write_session_snapshot(workspace_path, session_id, session_json, messages_json, expected_revision,
        SessionWrite::Cli(Some((expected_context_revision, context_message_ids)))).map(|_| ())
}

pub fn save_desktop_session(
    workspace_path: String,
    session_id: String,
    session_json: String,
    messages_json: String,
    expected_revision: Option<String>,
) -> Result<String, String> {
    save_desktop_session_with_restore(workspace_path, session_id, session_json, messages_json, expected_revision, None)
}

pub fn save_desktop_session_with_restore(
    workspace_path: String,
    session_id: String,
    session_json: String,
    messages_json: String,
    expected_revision: Option<String>,
    restore: Option<RestoreHistoryUpdate>,
) -> Result<String, String> {
    write_session_snapshot(workspace_path, session_id, session_json, messages_json, expected_revision,
        SessionWrite::Desktop(restore))?.ok_or_else(|| "Saved session has no revision".into())
}

enum SessionWrite {
    Cli(Option<(String, Option<Vec<String>>)>),
    Desktop(Option<RestoreHistoryUpdate>),
}

fn write_session_snapshot(
    workspace_path: String,
    session_id: String,
    session_json: String,
    messages_json: String,
    expected_revision: Option<String>,
    mode: SessionWrite,
) -> Result<Option<String>, String> {
    let (desktop, context_save, restore) = match mode {
        SessionWrite::Desktop(restore) => (true, None, restore),
        SessionWrite::Cli(context) => (false, context, None),
    };
    let metadata: serde_json::Value = serde_json::from_str(&session_json)
        .map_err(|err| format!("Invalid session metadata: {err}"))?;
    if session_id.is_empty() || metadata.get("id").and_then(serde_json::Value::as_str) != Some(session_id.as_str()) {
        return Err("Session metadata does not match the requested session".into());
    }
    let messages: Vec<serde_json::Value> = serde_json::from_str(&messages_json)
        .map_err(|err| format!("Invalid session history: {err}"))?;
    if (!desktop && messages.is_empty()) || messages.iter().any(|message| {
        message.get("id").and_then(serde_json::Value::as_str).is_none_or(str::is_empty)
    }) {
        return Err("Session history must contain identified messages".into());
    }
    if messages.iter().any(|message| {
        message.get("toolInvocations").is_some_and(|value| !value.is_null() && !value.is_array())
    }) {
        return Err("Session tool invocations must be an array".into());
    }

    let mut conn = if expected_revision.is_none() {
        open_session_db(&workspace_path)?
    } else {
        open_project_db(&workspace_path)?.0
    };
    // Keep the comparison and replacement under the same cross-process writer lock.
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("Could not begin session save: {err}"))?;
    let current = read_session_history_version(&tx, &session_id)?;
    let current_revision = current.as_ref().map(|version| version.revision.as_str());
    if current.as_ref().is_some_and(|version| version.archived) || current_revision != expected_revision.as_deref() {
        return Err(SESSION_HISTORY_CONFLICT.into());
    }
    // Do not replace unreadable legacy history even when the caller has the current token.
    let (prefix, context) = if desktop {
        (session_messages::desktop_prefix(&tx, &session_id, current.is_some(), &messages)?, None)
    } else {
        let existing = read_session_history_messages(&tx, &session_id, current.is_some())?;
        let context = if let Some((expected, _)) = &context_save {
            let context = session_context::read_session_context(&tx, &session_id, &existing)?;
            if context.revision != *expected {
                return Err(SESSION_HISTORY_CONFLICT.into());
            }
            Some(context)
        } else {
            None
        };
        session_context::require_preserved_archive(&existing, &messages)?;
        (0, context)
    };
    if current.is_none() {
        write_session_metadata(&tx, &session_id, &metadata)?;
    } else if desktop {
        update_session_metadata(&tx, &session_id, &metadata)?;
    } else {
        // The desktop can rename a session while the CLI is running.
        tx.execute(
            "UPDATE sessions SET updated_at = MAX(COALESCE(updated_at, created_at), ?1) WHERE id = ?2",
            params![unix_millis()?, session_id],
        ).map_err(|err| format!("Could not update session timestamp: {err}"))?;
    }
    if desktop {
        let cleared = session_messages::replace_tail(&tx, &session_id, &messages, prefix)?;
        if let Some(change) = restore {
            change.apply(&tx, messages.is_empty().then_some(session_id.as_str()))?;
        } else if cleared {
            session_cleanup::clear_legacy(&tx, &session_id)?;
        }
    } else {
        session_context::extend_session_archive(&tx, &session_id, &messages)?;
    }
    if let (Some(context), Some((_, Some(context_message_ids)))) = (context, context_save) {
        session_context::write_session_context(&tx, &session_id, &context, &messages, &context_message_ids)?;
    }
    let revision = if desktop {
        Some(read_session_history_version(&tx, &session_id)?.ok_or("Saved session has no revision")?.revision)
    } else {
        None
    };
    tx.commit().map_err(|err| format!("Could not commit session history: {err}"))?;
    if desktop && messages.is_empty() {
        session_cleanup::finish(&conn);
    }
    Ok(revision)
}

pub(super) fn require_session_history_revision(conn: &Connection, session_id: &str, expected: &str) -> Result<(), String> {
    let current = read_session_history_version(conn, session_id)?;
    if !current.is_some_and(|version| !version.archived && version.revision == expected) {
        return Err(SESSION_HISTORY_CONFLICT.into());
    }
    Ok(())
}
