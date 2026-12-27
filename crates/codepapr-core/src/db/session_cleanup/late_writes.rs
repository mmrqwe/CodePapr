//! Old IPC clients may deliver checkpoint or context events after a clear.
use crate::db::*;
use crate::test_helpers::TestWorkspace;
use serde_json::json;

const ID: &str = "late";
const META: &str = r#"{"id":"late","name":"test","createdAt":21}"#;

fn save(path: &str, expected: Option<String>, message: Option<&str>) -> String {
    let messages = message
        .map(|id| json!([{"id":id,"role":"user","content":id,"timestamp":2}]))
        .unwrap_or(json!([]));
    save_desktop_session(
        path.into(),
        ID.into(),
        META.into(),
        messages.to_string(),
        expected,
    )
    .unwrap()
}

fn events(path: &str, text: &str, id: &str) -> [Result<(), String>; 4] {
    let failure = json!({
        "id":format!("failure-{id}"),"sessionId":ID,"trigger":"manual","sourceGeneration":0,
        "summaryMode":"fallback","createdAt":2,"failureCode":"test","failureMessage":text
    });
    let params = json!({"placeholder":text}).to_string();
    let compaction = json!({
        "id":format!("commit-{id}"),"sessionId":ID,"trigger":"manual","sourceGeneration":0,
        "targetGeneration":1,"sourceMessageCount":1,"retainedMessageCount":0,
        "summaryMode":"local","createdAt":2,"nodes":[],"renderParamsJson":params,
    });
    [
        mark_context_compaction_failed(path.into(), failure.to_string()),
        save_context_surface(
            path.into(),
            ID.into(),
            0,
            None,
            None,
            params,
            "[]".into(),
            None,
        ),
        commit_context_compaction(path.into(), compaction.to_string()).map(|_| ()),
        save_checkpoint_record(
            path.into(),
            ID.into(),
            id.into(),
            "sha".into(),
            text.into(),
            1,
        ),
    ]
}

#[test]
fn late_context_and_checkpoint_writes_cannot_restore_erased_text() {
    for permanent in [false, true] {
        let ws = TestWorkspace::new("late-context");
        let path = ws.workspace_arg();
        let version = save(&path, None, Some("first"));
        let revision = if permanent {
            delete_session(path.clone(), ID.into()).unwrap();
            None
        } else {
            Some(save(&path, Some(version), None))
        };
        let stale = events(&path, "removed label", "first");
        assert!(
            stale
                .iter()
                .all(|e| matches!(e, Err(e) if e == SESSION_HISTORY_CONFLICT)),
            "{stale:?}"
        );
        assert!(load_checkpoint_records(path.clone(), None)
            .unwrap()
            .is_empty());
        let bytes = std::fs::read(ws.file_path(".CodePapr/project.sqlite")).unwrap();
        assert!(!bytes
            .windows(b"removed label".len())
            .any(|w| w == b"removed label"));

        // A new turn first persists its user message, then its checkpoint.
        save(&path, revision, Some("new"));
        let current = events(&path, "new label", "new");
        assert!(current.iter().all(Result::is_ok), "{current:?}");
        assert_eq!(
            save_checkpoint_record(
                path.clone(),
                ID.into(),
                "first".into(),
                "old".into(),
                "removed label".into(),
                1,
            )
            .unwrap_err(),
            SESSION_HISTORY_CONFLICT,
        );
        let rows = load_checkpoint_records(path.clone(), None).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].message_id, "new");
    }
}
