use super::super::{
    load_project_meta, load_session_snapshot, save_desktop_session,
    save_desktop_session_with_restore, save_project_meta,
};
use super::*;
use crate::test_helpers::TestWorkspace;

const SESSION: &str = r#"{"id":"one","name":"Testing","createdAt":1}"#;
const MESSAGES: &str = r#"[{"id":"first","role":"user","content":"important","timestamp":1}]"#;
const STACK: &str =
    r#"[{"sessionId":"one","truncatedMessages":[{"id":"first","content":"important"}]}]"#;

fn seed() -> (TestWorkspace, String) {
    let ws = TestWorkspace::new("restore-history");
    let revision = save_desktop_session(
        ws.workspace_arg(),
        "one".into(),
        SESSION.into(),
        MESSAGES.into(),
        None,
    )
    .unwrap();
    (ws, revision)
}

fn save(
    ws: &TestWorkspace,
    revision: &str,
    messages: &str,
    expected: &str,
    next: &str,
) -> Result<String, String> {
    save_desktop_session_with_restore(
        ws.workspace_arg(),
        "one".into(),
        SESSION.into(),
        messages.into(),
        Some(revision.into()),
        Some(RestoreHistoryUpdate {
            expected_revision: expected.into(),
            value: next.into(),
        }),
    )
}

fn history(ws: &TestWorkspace) -> Option<String> {
    load_project_meta(ws.workspace_arg(), KEY.into()).unwrap()
}

#[test]
fn restore_origin_uses_only_the_local_legacy_absolute_worktree() {
    let (ws, _) = seed();
    assert!(
        crate::snapshot::SnapshotEngine::new(&ws.path)
            .ensure()
            .ready
    );
    save_project_meta(ws.workspace_arg(), KEY.into(), STACK.into()).unwrap();
    let meta = || {
        serde_json::to_value(super::super::load_all_project_meta(ws.workspace_arg()).unwrap())
            .unwrap()
    };
    assert!(meta().get("restoreWorkspacePath").is_none());
    let old = ws.file_path("旧工作区 Alpha");
    let mut cfg = git2::Config::open(&ws.file_path(".CodePapr/git/.git/config")).unwrap();
    cfg.set_str("core.worktree", old.to_str().unwrap()).unwrap();
    assert_eq!(meta()["restoreWorkspacePath"], old.to_str().unwrap());
    assert!(!old.exists());
    assert_eq!(history(&ws).as_deref(), Some(STACK));
    cfg.set_str("core.worktree", "../../..").unwrap();
    assert!(meta().get("restoreWorkspacePath").is_none());
}

fn assert_unchanged(ws: &TestWorkspace, revision: &str) {
    let snapshot = load_session_snapshot(ws.workspace_arg(), "one".into()).unwrap();
    assert_eq!(snapshot.revision.as_deref(), Some(revision));
    assert!(snapshot.messages_json.contains("important"));
}

#[test]
fn metadata_write_failure_does_not_truncate_the_only_copy_of_the_messages() {
    let (ws, revision) = seed();
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER simulate_failure BEFORE INSERT ON project_meta
         WHEN NEW.key='pending_restore_undos' BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END;"
    ).unwrap();
    drop(conn);
    let error = save(&ws, &revision, "[]", "", STACK).unwrap_err();
    assert!(error.contains("simulated write failure"), "{error}");
    assert_unchanged(&ws, &revision);
    assert_eq!(history(&ws), None);
}

#[test]
fn reset_then_undo_commit_history_and_undo_stack_together() {
    let (ws, revision) = seed();
    let cleared = save(&ws, &revision, "[]", "", STACK).unwrap();
    assert_eq!(history(&ws).as_deref(), Some(STACK));
    assert_eq!(
        load_session_snapshot(ws.workspace_arg(), "one".into())
            .unwrap()
            .messages_json,
        "[]"
    );
    let restored = save(&ws, &cleared, MESSAGES, &revision_of(STACK), "[]").unwrap();
    assert_eq!(history(&ws).as_deref(), Some("[]"));
    assert_unchanged(&ws, &restored);
}

#[test]
fn malformed_or_stale_stack_cannot_replace_history_even_when_session_is_current() {
    let (ws, revision) = seed();
    for bad in ["null", "{}", "not JSON"] {
        assert!(save(&ws, &revision, "[]", "", bad).is_err());
        assert_unchanged(&ws, &revision);
    }
    save_project_meta(ws.workspace_arg(), KEY.into(), STACK.into()).unwrap();
    let error = save(&ws, &revision, "[]", "", "[]").unwrap_err();
    assert!(error.contains("restore-history-conflict"), "{error}");
    assert_unchanged(&ws, &revision);
    assert_eq!(history(&ws).as_deref(), Some(STACK));
}

#[test]
fn stale_session_cannot_consume_an_undo_entry() {
    let (ws, revision) = seed();
    let cleared = save(&ws, &revision, "[]", "", STACK).unwrap();
    let error = save(&ws, &revision, MESSAGES, &revision_of(STACK), "[]").unwrap_err();
    assert!(error.contains("session-history-conflict"), "{error}");
    assert_eq!(history(&ws).as_deref(), Some(STACK));
    assert_eq!(
        load_session_snapshot(ws.workspace_arg(), "one".into())
            .unwrap()
            .revision
            .as_deref(),
        Some(cleared.as_str())
    );
}

#[test]
fn dismiss_is_compare_and_swap_and_cannot_touch_other_metadata() {
    let (ws, revision) = seed();
    let request = |expected: &str, next: &str| {
        RestoreHistoryUpdate {
            expected_revision: expected.into(),
            value: next.into(),
        }
        .save(ws.workspace_arg())
    };
    request("", STACK).unwrap();
    // A repeated standalone write can lose its first reply. This does not
    // grant an obsolete session transaction permission to change its messages.
    request("", STACK).unwrap();
    assert!(save(&ws, &revision, "[]", "", STACK).is_err());
    assert_unchanged(&ws, &revision);
    assert!(request("", "[]").is_err());
    assert_eq!(history(&ws).as_deref(), Some(STACK));
    request(&revision_of(STACK), "[]").unwrap();
    request(&revision_of(STACK), "[]").unwrap();
    assert_eq!(history(&ws).as_deref(), Some("[]"));
}

const ANCHORED: &str = r#"[{"sessionId":"one","truncatedMessages":[{"id":"first"}],"removedCheckpoints":{"first":{"sessionId":"one","sha":"original"}}}]"#;

fn checkpoint(ws: &TestWorkspace, sha: &str) {
    super::super::save_checkpoint_record(
        ws.workspace_arg(),
        "one".into(),
        "first".into(),
        sha.into(),
        "Checkpoint".into(),
        1,
    )
    .unwrap();
}

fn checkpoints(ws: &TestWorkspace) -> Vec<String> {
    super::super::load_checkpoint_records(ws.workspace_arg(), Some("one".into()))
        .unwrap()
        .into_iter()
        .map(|row| row.sha)
        .collect()
}

#[test]
fn clearing_a_transcript_prunes_its_timeline_in_the_same_transaction() {
    let (ws, revision) = seed();
    checkpoint(&ws, "original");
    save(&ws, &revision, "[]", "", "[]").unwrap();
    assert!(checkpoints(&ws).is_empty());
}

#[test]
fn checkpoint_cleanup_failure_rolls_back_the_clear_and_retains_the_undo() {
    let (ws, revision) = seed();
    checkpoint(&ws, "original");
    let (conn, ..) = open_project_db(&ws.workspace_arg()).unwrap();
    conn.execute_batch(
        "CREATE TRIGGER simulate_failure BEFORE DELETE ON checkpoint_timeline
         BEGIN SELECT RAISE(ABORT, 'simulated timeline failure'); END;",
    )
    .unwrap();
    drop(conn);
    let error = save(&ws, &revision, "[]", "", "[]").unwrap_err();
    assert!(error.contains("simulated timeline failure"), "{error}");
    assert_eq!(checkpoints(&ws), ["original"]);
    assert_eq!(history(&ws), None);
    assert_unchanged(&ws, &revision);
}

#[test]
fn dismiss_prunes_only_the_dropped_checkpoint_after_the_stack_is_accepted() {
    let (ws, revision) = seed();
    checkpoint(&ws, "original");
    save(&ws, &revision, "[]", "", ANCHORED).unwrap();
    checkpoint(&ws, "newer");
    let dismiss = |expected: &str| {
        RestoreHistoryUpdate {
            expected_revision: expected.into(),
            value: "[]".into(),
        }
        .save(ws.workspace_arg())
    };
    assert!(dismiss("").is_err());
    assert_eq!(checkpoints(&ws), ["original", "newer"]);
    dismiss(&revision_of(ANCHORED)).unwrap();
    assert_eq!(checkpoints(&ws), ["newer"]);
}

#[test]
fn undo_restores_the_anchor_and_does_not_delete_it_as_an_abandoned_reset() {
    let (ws, revision) = seed();
    checkpoint(&ws, "original");
    let shortened = save(&ws, &revision, "[]", "", ANCHORED).unwrap();
    assert_eq!(checkpoints(&ws), ["original"]);
    save(&ws, &shortened, MESSAGES, &revision_of(ANCHORED), "[]").unwrap();
    assert_eq!(checkpoints(&ws), ["original"]);
}
