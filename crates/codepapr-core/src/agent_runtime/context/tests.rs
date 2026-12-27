use super::*;
use serde_json::json;

fn chat(id: &str, workspace: &str) -> String {
    json!({"type":"chat","payload":{"requestId":id,"workspacePath":workspace,
        "runtime":{"mode":"ask","skillDefinitions":[{"name":"review","enabled":false}]},
        "settings":{"searxngEnabled":true,"searxngLanguage":" en ","searxngSafeSearch":7.0}
    }})
    .to_string()
}

fn app(id: &str, workspace: &str) -> String {
    json!({"type":"run-app-agent","requestId":id,"payload":{"workspacePath":workspace},
        "context":{"workspacePath":workspace,"runtime":{"mode":"app","skillDefinitions":[
            {"name":"sketch","displayName":"草稿","sourcePath":"docs/notes.md"}
        ]},"settings":{"searxngEnabled":false}}
    })
    .to_string()
}

#[test]
fn independent_roles_keep_settings_and_ignore_late_or_unknown_ids() {
    let requests = ToolContexts::new();
    requests.record(&app("a", "project-a")).unwrap();
    requests.record(&chat("turn", "chat")).unwrap();
    requests.record(&app("b", "project-b")).unwrap();
    let main = requests.get("turn").unwrap();
    let first = requests.get("a").unwrap();
    assert_eq!(first.tools.mode, "app");
    assert_eq!(first.tools.workspace_path, "project-a");
    assert!(!first.tools.searxng.enabled);
    assert!(first.tools.skill_catalog[0].enabled);
    assert_eq!(first.tools.skill_catalog[0].display_name, "草稿");
    assert_eq!(main.tools.mode, "ask");
    assert_eq!(main.tools.workspace_path, "chat");
    assert_eq!(main.tools.searxng.language, "en");
    assert_eq!(main.tools.searxng.safe_search, 2);
    assert!(!main.tools.skill_catalog[0].enabled);
    requests.complete("stream", "turn");
    requests.complete("error", "a");
    assert!(requests.get("a").is_some());
    assert!(requests.get("turn").is_some());
    requests.complete("app-agent-result", "a");
    requests.complete("result", "turn");
    assert!(requests.get("a").is_none());
    assert!(requests.get("turn").is_none());
    assert!(requests.get("unknown").is_none());
    assert_eq!(requests.get("b").unwrap().tools.workspace_path, "project-b");
    requests.close();
    assert!(requests.get("b").is_none());
    assert!(requests.record(&app("c", "project-c")).is_err());
}

#[test]
fn cancellation_releases_turn_data_and_allows_id_reuse_after_ack() {
    let requests = ToolContexts::new();
    for (frame, cancel, terminal) in [
        (chat("run", "project"), "cancel-session", "cancelled"),
        (app("run", "project"), "cancel-app-agent", "app-agent-error"),
    ] {
        requests.record(&frame).unwrap();
        let previous = Arc::downgrade(&requests.get("run").unwrap());
        assert!(requests.record(&chat("run", "other")).is_err());
        requests
            .record(&json!({"type":cancel, "requestId":"run"}).to_string())
            .unwrap();
        assert!(requests.get("run").is_none());
        assert!(previous.upgrade().is_none());
        assert!(requests.record(&frame).is_err());
        requests.complete(terminal, "run");
        requests.record(&chat("run", "other")).unwrap();
        assert_eq!(requests.get("run").unwrap().tools.workspace_path, "other");
        requests.complete("error", "run");
        assert!(lock(&requests.0).as_ref().unwrap().active.is_empty());
    }
}

#[test]
fn legacy_app_and_headless_turns_use_their_own_warmup() {
    let requests = ToolContexts::new();
    requests.record(r#"{"type":"harness/init","payload":{"workspacePath":"cli","mode":"plan","settingsOverride":{"searxngLanguage":"fr"}}}"#).unwrap();
    requests
        .record(r#"{"type":"init","payload":{"workspacePath":"desktop","runtime":{"mode":"app"}}}"#)
        .unwrap();
    requests
        .record(r#"{"type":"run-app-agent","requestId":"app","payload":{"task":"say hello"}}"#)
        .unwrap();
    requests
        .record(r#"{"type":"harness/run","payload":{"requestId":"run","prompt":"hello"}}"#)
        .unwrap();
    assert_eq!(requests.get("app").unwrap().tools.workspace_path, "desktop");
    let cli = requests.get("run").unwrap();
    assert_eq!(cli.tools.workspace_path, "cli");
    assert_eq!(cli.tools.mode, "plan");
    assert_eq!(cli.tools.searxng.language, "fr");
    requests.complete("result", "run");
    requests
        .record(r#"{"type":"harness/run","payload":{"requestId":"next"}}"#)
        .unwrap();
    assert_eq!(requests.get("next").unwrap().tools.mode, "plan");
    requests.discard("next");
    assert!(requests.get("next").is_none());
}
