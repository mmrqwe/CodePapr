//! The conversation tail and the entry that can bring it back must commit
//! together. Compare the workspace-wide stack too: another window can have
//! changed it without changing this particular session.
use super::{open_project_db, session_cleanup, unix_millis};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::collections::HashMap;

const KEY: &str = "pending_restore_undos";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RestoreHistoryUpdate {
    /// Empty only if the key did not yet exist.
    pub expected_revision: String,
    pub value: String,
}

fn revision_of(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}

/// Permanent deletion must also remove the saved conversation tail. Never
/// replace unrelated entries with a stale window's copy of the full stack.
pub(super) fn forget_session(
    conn: &Connection,
    id: &str,
    expected: Option<&str>,
) -> Result<String, String> {
    let previous: Option<String> = conn
        .query_row(
            "SELECT value FROM project_meta WHERE key=?1",
            [KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|e| format!("Could not read restore history: {e}"))?;
    let current = previous.as_deref().map(revision_of).unwrap_or_default();
    if expected.is_some_and(|token| token != current) {
        return Err("restore-history-conflict".into());
    }
    let Some(previous) = previous else {
        return Ok(current);
    };
    let mut entries = serde_json::from_str::<Vec<serde_json::Value>>(&previous)
        .map_err(|e| format!("Invalid restore history: {e}"))?;
    let count = entries.len();
    entries.retain(|entry| entry.get("sessionId").and_then(|field| field.as_str()) != Some(id));
    if entries.len() == count {
        return Ok(current);
    }
    let raw = serde_json::to_string(&entries)
        .map_err(|e| format!("Could not serialize restore history: {e}"))?;
    conn.execute(
        "UPDATE project_meta SET value=?1,updated_at=?2 WHERE key=?3",
        params![raw, unix_millis()?, KEY],
    )
    .map_err(|e| format!("Could not remove session undo entries: {e}"))?;
    Ok(revision_of(&raw))
}

// Only read identifiers. A discarded entry may hold megabytes of message
// bodies, and an undo can restore those messages in this same transaction.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Tail {
    session_id: Option<String>,
    #[serde(default)]
    removed_checkpoints: HashMap<String, Anchor>,
}

#[derive(Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
struct Anchor {
    session_id: String,
    sha: String,
}

fn prune_dropped(conn: &Connection, previous: Vec<Tail>, retained: &[Tail]) -> Result<(), String> {
    for tail in previous {
        let Some(session) = tail.session_id else {
            continue;
        };
        for (message, anchor) in tail.removed_checkpoints {
            if anchor.session_id != session
                || retained.iter().any(|other| {
                    other.session_id.as_ref() == Some(&session)
                        && other.removed_checkpoints.get(&message) == Some(&anchor)
                })
            {
                continue;
            }
            conn.execute(
                "DELETE FROM checkpoint_timeline WHERE session_id=?1 AND message_id=?2 AND sha=?3
                 AND NOT EXISTS (SELECT 1 FROM messages WHERE session_id=?1 AND id=?2)",
                params![session, message, anchor.sha],
            )
            .map_err(|e| format!("Could not remove dismissed checkpoint: {e}"))?;
        }
    }
    Ok(())
}

impl RestoreHistoryUpdate {
    pub(super) fn apply(
        &self,
        conn: &Connection,
        empty_session: Option<&str>,
    ) -> Result<(), String> {
        self.apply_checked(conn, empty_session, false)
    }

    fn apply_checked(
        &self,
        conn: &Connection,
        empty_session: Option<&str>,
        standalone: bool,
    ) -> Result<(), String> {
        let next = serde_json::from_str::<Vec<Tail>>(&self.value)
            .map_err(|e| format!("Invalid restore history: {e}"))?;
        let (revision, previous, identical) = conn
            .query_row(
                "SELECT value FROM project_meta WHERE key=?1",
                [KEY],
                |row| {
                    let raw = row.get_ref(0)?.as_str()?;
                    Ok((
                        revision_of(raw),
                        serde_json::from_str::<Vec<Tail>>(raw).unwrap_or_default(),
                        raw == self.value,
                    ))
                },
            )
            .optional()
            .map_err(|e| format!("Could not read restore history: {e}"))?
            .unwrap_or_default();
        if revision != self.expected_revision {
            // A lost standalone acknowledgement can be retried safely. Paired
            // transactions must always verify the original session and stack.
            if standalone && identical {
                return Ok(());
            }
            return Err("restore-history-conflict".into());
        }
        // Deleting a session with no saved tail leaves the stack revision
        // unchanged. A delayed dismissal must not be able to add it again.
        // Resetting to the first message can legitimately add a new tail.
        for id in next.iter().filter_map(|tail| tail.session_id.as_deref()) {
            if empty_session != Some(id)
                && !previous
                    .iter()
                    .any(|tail| tail.session_id.as_deref() == Some(id))
                && session_cleanup::was_erased(conn, id)?
            {
                return Err("restore-history-conflict".into());
            }
        }
        conn.execute(
            "INSERT INTO project_meta(key,value,updated_at) VALUES(?1,?2,?3)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
            params![KEY, self.value, unix_millis()?],
        )
        .map_err(|e| format!("Could not save restore history: {e}"))?;
        prune_dropped(conn, previous, &next)?;
        // Resetting to the very first message also leaves an empty transcript.
        // The saved tail distinguishes that case from clearing the session.
        if let Some(id) = empty_session.filter(|id| {
            !next
                .iter()
                .any(|tail| tail.session_id.as_deref() == Some(*id))
        }) {
            session_cleanup::erase(conn, id, session_cleanup::Erase::Contents)?;
        }
        Ok(())
    }

    /// Dismissal does not modify session messages.
    pub fn save(&self, workspace_path: String) -> Result<(), String> {
        let (mut conn, ..) = open_project_db(&workspace_path)?;
        let tx = conn
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(|e| format!("Could not start restore history save: {e}"))?;
        self.apply_checked(&tx, None, true)?;
        tx.commit()
            .map_err(|e| format!("Could not commit restore history: {e}"))
    }
}

#[cfg(test)]
mod tests;
