//! A sidebar can still display an empty session after a CLI append, or an
//! archived session after it has been restored in another desktop window.
use super::{
    open_project_db, read_session_history_version, restore_history, session_cleanup,
    SESSION_HISTORY_CONFLICT,
};
use rusqlite::TransactionBehavior;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DesktopDeleteGuard {
    pub created_at: i64,
    pub archived: bool,
    pub expected_revision: Option<String>,
    pub expected_restore_revision: String,
}

pub fn delete_desktop_session(
    workspace: String,
    session: String,
    guard: DesktopDeleteGuard,
) -> Result<String, String> {
    let (mut conn, ..) = open_project_db(&workspace)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|e| format!("Could not begin session deletion: {e}"))?;
    if let Some(version) = read_session_history_version(&tx, &session)? {
        if guard.archived != version.archived
            || guard.expected_revision.as_ref() != Some(&version.revision)
        {
            return Err(SESSION_HISTORY_CONFLICT.into());
        }
        let affected = tx
            .execute(
                "DELETE FROM sessions WHERE id=?1 AND created_at=?2",
                rusqlite::params![session, guard.created_at],
            )
            .map_err(|e| format!("Could not delete session: {e}"))?;
        if affected != 1 {
            return Err(SESSION_HISTORY_CONFLICT.into());
        }
    }
    let revision =
        restore_history::forget_session(&tx, &session, Some(&guard.expected_restore_revision))?;
    session_cleanup::erase(&tx, &session, session_cleanup::Erase::Session)?;
    tx.commit()
        .map_err(|e| format!("Could not commit session deletion: {e}"))?;
    session_cleanup::finish(&conn);
    Ok(revision)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{
        archive_session, load_archived_sessions, load_project_meta, load_session_snapshot,
        restore_session, save_desktop_session, save_project_meta,
    };
    use crate::test_helpers::TestWorkspace;
    use serde_json::{json, Value};
    use sha2::{Digest, Sha256};

    const SESSION: &str = r#"{"id":"s","name":"New session","createdAt":8}"#;
    const KEY: &str = "pending_restore_undos";
    fn guard(revision: &str) -> DesktopDeleteGuard {
        DesktopDeleteGuard {
            created_at: 8,
            archived: false,
            expected_revision: Some(revision.into()),
            expected_restore_revision: String::new(),
        }
    }

    fn seed() -> (TestWorkspace, String) {
        let ws = TestWorkspace::new("delete-desktop");
        let revision = save_desktop_session(
            ws.workspace_arg(),
            "s".into(),
            SESSION.into(),
            "[]".into(),
            None,
        )
        .unwrap();
        (ws, revision)
    }

    #[test]
    fn stale_empty_view_cannot_delete_a_new_message_or_a_reused_id() {
        let (ws, before) = seed();
        let after = save_desktop_session(
            ws.workspace_arg(),
            "s".into(),
            SESSION.into(),
            json!([{"id":"new","role":"user","content":"New CLI turn","timestamp":2}]).to_string(),
            Some(before.clone()),
        )
        .unwrap();
        for invalid in [
            guard(&before),
            DesktopDeleteGuard {
                created_at: 7,
                ..guard(&after)
            },
        ] {
            let error =
                delete_desktop_session(ws.workspace_arg(), "s".into(), invalid).unwrap_err();
            assert_eq!(error, SESSION_HISTORY_CONFLICT);
            assert!(load_session_snapshot(ws.workspace_arg(), "s".into())
                .unwrap()
                .messages_json
                .contains("New CLI turn"));
        }
    }

    #[test]
    fn stale_archived_or_active_view_cannot_delete_the_other_session_state() {
        let (ws, revision) = seed();
        archive_session(ws.workspace_arg(), "s".into()).unwrap();
        let archived_revision = || {
            let rows: Vec<Value> = serde_json::from_str(
                &load_archived_sessions(ws.workspace_arg())
                    .unwrap()
                    .sessions_json,
            )
            .unwrap();
            rows[0]["archivedRevision"].as_str().unwrap().to_owned()
        };
        let archived = archived_revision();
        assert_ne!(archived, revision);
        let remove = |archived, expected: &str| {
            delete_desktop_session(
                ws.workspace_arg(),
                "s".into(),
                DesktopDeleteGuard {
                    archived,
                    ..guard(expected)
                },
            )
        };
        assert_eq!(
            remove(false, &revision).unwrap_err(),
            SESSION_HISTORY_CONFLICT
        );
        restore_session(ws.workspace_arg(), "s".into()).unwrap();
        assert_eq!(
            remove(true, &archived).unwrap_err(),
            SESSION_HISTORY_CONFLICT
        );
        archive_session(ws.workspace_arg(), "s".into()).unwrap();
        assert_eq!(
            remove(true, &archived).unwrap_err(),
            SESSION_HISTORY_CONFLICT
        );
        remove(true, &archived_revision()).unwrap();
    }

    #[test]
    fn stale_undo_history_rolls_back_deletion_and_a_valid_delete_preserves_other_entries() {
        let (ws, revision) = seed();
        let other = json!({"sessionId":"s2","truncatedMessages":[{"content":"keep"}]});
        let stack =
            json!([{"sessionId":"s","truncatedMessages":[{"content":"forget"}]},other]).to_string();
        save_project_meta(ws.workspace_arg(), KEY.into(), stack.clone()).unwrap();
        let remove = |request| delete_desktop_session(ws.workspace_arg(), "s".into(), request);
        assert_eq!(
            remove(guard(&revision)).unwrap_err(),
            "restore-history-conflict"
        );
        assert_eq!(
            load_session_snapshot(ws.workspace_arg(), "s".into())
                .unwrap()
                .revision
                .as_deref(),
            Some(revision.as_str())
        );
        let next = remove(DesktopDeleteGuard {
            expected_restore_revision: format!("{:x}", Sha256::digest(stack.as_bytes())),
            ..guard(&revision)
        })
        .unwrap();
        let raw = load_project_meta(ws.workspace_arg(), KEY.into())
            .unwrap()
            .unwrap();
        assert_eq!(serde_json::from_str::<Value>(&raw).unwrap(), json!([other]));
        assert_eq!(next, format!("{:x}", Sha256::digest(raw.as_bytes())));
        assert!(load_session_snapshot(ws.workspace_arg(), "s".into())
            .unwrap()
            .revision
            .is_none());
    }
}
