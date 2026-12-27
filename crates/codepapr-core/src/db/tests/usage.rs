use super::*;

#[test]
fn aggregate_tool_usage_counts_invocations_across_sessions() {
    let workspace = TestWorkspace::new("aggregate-tool-usage");
    let ws = workspace.workspace_arg();

    save_session(
        ws.clone(),
        r#"{"id":"s-1","name":"会话一","provider":"deepseek","model":"m","createdAt":1}"#
            .to_string(),
    )
    .expect("should save session s-1");
    save_session(
        ws.clone(),
        r#"{"id":"s-2","name":"会话二","provider":"deepseek","model":"m","createdAt":2}"#
            .to_string(),
    )
    .expect("should save session s-2");

    let s1_messages = r#"[
            {"id":"m-1","role":"assistant","content":"","timestamp":1,
             "toolInvocations":[{"id":"t-1","name":"read","status":"success"},{"id":"t-2","name":"read","status":"error"}]},
            {"id":"m-2","role":"assistant","content":"","timestamp":2,
             "toolInvocations":[{"id":"t-3","name":"write","status":"success"}]},
            {"id":"m-3","role":"user","content":"no tools here","timestamp":3}
        ]"#;
    let s2_messages = r#"[
            {"id":"m-4","role":"assistant","content":"","timestamp":1,
             "toolInvocations":[{"id":"t-4","name":"read","status":"success"},{"id":"t-5","name":"search","status":"running"}]}
        ]"#;
    save_message_batch(ws.clone(), "s-1".to_string(), s1_messages.to_string())
        .expect("should save s-1 messages");
    save_message_batch(ws.clone(), "s-2".to_string(), s2_messages.to_string())
        .expect("should save s-2 messages");

    let result = aggregate_tool_usage(ws).expect("should aggregate tool usage");
    let usage: Vec<serde_json::Value> =
        serde_json::from_str(&result.usage_json).expect("usage json should parse");

    let find = |name: &str| {
        usage
            .iter()
            .find(|entry| entry["name"] == name)
            .unwrap_or_else(|| panic!("missing entry for {name}"))
            .clone()
    };
    let read = find("read");
    assert_eq!(read["count"], 3);
    assert_eq!(read["success"], 2);
    assert_eq!(read["error"], 1);
    let write = find("write");
    assert_eq!(write["count"], 1);
    assert_eq!(write["success"], 1);
    let search = find("search");
    assert_eq!(search["count"], 1);
    assert_eq!(search["success"], 0);
    assert_eq!(search["error"], 0);
    assert_eq!(usage.len(), 3);
}

#[test]
fn aggregate_session_runtime_pairs_user_messages_with_turn_ends() {
    let workspace = TestWorkspace::new("aggregate-session-runtime");
    let ws = workspace.workspace_arg();

    save_session(
        ws.clone(),
        r#"{"id":"s-1","name":"会话一","provider":"deepseek","model":"m","createdAt":1}"#
            .to_string(),
    )
    .expect("should save session s-1");
    save_session(
        ws.clone(),
        r#"{"id":"s-2","name":"会话二","provider":"deepseek","model":"m","createdAt":2}"#
            .to_string(),
    )
    .expect("should save session s-2");

    // s-1：两个完整回合（1500ms + 200ms）+ 一条应被忽略的 synthetic 消息。
    let s1_messages = r#"[
            {"id":"m-1","role":"user","content":"q1","timestamp":1000},
            {"id":"m-2","role":"assistant","content":"round1","timestamp":1500},
            {"id":"m-3","role":"assistant","content":"final","timestamp":2500},
            {"id":"m-4","role":"assistant","content":"","timestamp":2600,"synthetic":true},
            {"id":"m-5","role":"user","content":"q2","timestamp":3000},
            {"id":"m-6","role":"error","content":"boom","timestamp":3200}
        ]"#;
    // s-2：synthetic user 不开回合；孤立 assistant 无归属；未闭合回合不计。
    let s2_messages = r#"[
            {"id":"m-7","role":"user","content":"","timestamp":100,"synthetic":true},
            {"id":"m-8","role":"assistant","content":"orphan","timestamp":200},
            {"id":"m-9","role":"user","content":"open turn","timestamp":500}
        ]"#;
    save_message_batch(ws.clone(), "s-1".to_string(), s1_messages.to_string())
        .expect("should save s-1 messages");
    save_message_batch(ws.clone(), "s-2".to_string(), s2_messages.to_string())
        .expect("should save s-2 messages");

    let result = aggregate_session_runtime(ws).expect("should aggregate session runtime");
    let runtime: std::collections::BTreeMap<String, i64> =
        serde_json::from_str(&result.runtime_json).expect("runtime json should parse");

    assert_eq!(runtime.get("s-1"), Some(&1700));
    assert!(!runtime.contains_key("s-2"));
}
