use super::handshake::{apply_tools_preset, harness_settings_override, wait_for_frame};
use super::history::{parse_session_history, BOOTSTRAP_MESSAGE_ID};
use super::memory::memory_read_reply;
use super::*;

#[tokio::test]
async fn handshake_stops_only_for_its_own_runtime_exit() {
    let (events, mut receiver) = mpsc::unbounded_channel();
    for payload in [
        json!({ "runtimeId": "other", "code": 1 }),
        json!({ "code": 2 }),
        json!({ "runtimeId": "active", "code": 7 }),
    ] {
        events
            .send(JsonRpcNotification {
                jsonrpc: "2.0".to_string(),
                method: "event".to_string(),
                params: json!({ "event": RUNTIME_EXIT_EVENT, "payload": payload }),
            })
            .unwrap();
    }

    let error = wait_for_frame(&mut receiver, "active", "harness-pong")
        .await
        .unwrap_err();
    assert_eq!(error, "Agent sidecar exited (exit 7)");
}

#[test]
fn settings_override_maps_deepseek_to_its_api_mode() {
    let config = ResolvedLlmConfig {
        provider: "deepseek".into(),
        model: "deepseek-flash".into(),
        api_key: "k".into(),
        base_url: "https://api.deepseek.com".into(),
        api_format: "openai".into(),
    };
    let value = harness_settings_override(&config, None);
    assert_eq!(value["apiMode"], "deepseek");
    assert_eq!(value["fastModelEnabled"], true);
    assert_eq!(value["fastModel"], "deepseek-flash");
    let disabled = harness_settings_override(&config, Some(&json!({"fastModel":""})));
    assert_eq!(disabled["fastModelEnabled"], false);
    assert_eq!(value["provider"], "deepseek");

    let config = ResolvedLlmConfig {
        base_url: "https://example.test/v1".into(),
        ..config
    };
    let value = harness_settings_override(&config, None);
    assert_eq!(value["apiMode"], "custom");
    assert_eq!(value["provider"], "deepseek");
    assert_eq!(value["baseURL"], "https://example.test/v1");
    assert_eq!(value["fastApiMode"], "custom");
    assert_eq!(value["fastModelEnabled"], false);
}

#[test]
fn tools_preset_overrides_saved_and_default_profile_passes_through() {
    // No flag: saved agentToolProfile flows through untouched.
    let saved = json!({ "agentToolProfile": "minimal" });
    let passthrough = apply_tools_preset(saved.clone(), None);
    assert_eq!(passthrough["agentToolProfile"], "minimal");

    // Explicit flag wins over the saved value (evaluation convenience).
    let overridden = apply_tools_preset(saved.clone(), Some("default"));
    assert_eq!(overridden["agentToolProfile"], "default");

    // Saved default stays default when no flag given.
    let none_saved = json!({ "agentToolProfile": "default" });
    assert_eq!(
        apply_tools_preset(none_saved, None)["agentToolProfile"],
        "default"
    );
}

#[test]
fn saved_settings_are_the_base_and_flags_win() {
    let saved = json!({
        "thinkingEnabled": false,
        "maxToolRounds": 40,
        "provider": "response",
        "model": "saved-model",
        "apiKey": "saved-key"
    });
    let config = ResolvedLlmConfig {
        provider: "openai".into(),
        model: "gpt-4o".into(),
        api_key: "flag-key".into(),
        base_url: "u".into(),
        api_format: "openai".into(),
    };
    let value = harness_settings_override(&config, Some(&saved));
    assert_eq!(value["thinkingEnabled"], false); // desktop parity base kept
    assert_eq!(value["maxToolRounds"], 40);
    assert_eq!(value["provider"], "openai"); // resolved flags override
    assert_eq!(value["apiKey"], "flag-key");
    let fallback = json!({
        "modelProfiles":[{"id":"main","model":"old"}],
        "primaryProfileId":"main","fastProfileId":"main","mentorProfileId":"main",
        "fastModelEnabled":true,"fastBaseURL":"https://old.invalid","mentorApiKey":"old",
        "fastExtraHeaders":{"X-Probe":"old"},"mentorRequestBodyOverrides":{"probe":"old"}
    });
    let value = harness_settings_override(&config, Some(&fallback));
    assert_eq!(value["fastModelEnabled"], true);
    assert_eq!(value["fastBaseURL"], config.base_url);
    assert_eq!(value["mentorApiKey"], config.api_key);
    assert_eq!(value["fastModel"], config.model);
    assert_eq!(value["mentorModel"], config.model);
    assert!(value.get("fastExtraHeaders").is_none());
    assert!(value.get("mentorRequestBodyOverrides").is_none());
}

#[test]
fn settings_override_custom_for_other_providers() {
    let config = ResolvedLlmConfig {
        provider: "claude".into(),
        model: "claude-x".into(),
        api_key: "k".into(),
        base_url: "https://api.anthropic.com".into(),
        api_format: "claude".into(),
    };
    let value = harness_settings_override(&config, None);
    assert_eq!(value["apiMode"], "custom");
    assert_eq!(value["apiFormat"], "claude");
}

#[test]
fn settings_override_keeps_extra_transport_options_only_for_the_saved_route() {
    let saved = json!({
        "provider": "openai", "baseURL": "https://example.test/v1/",
        "extraHeaders": { "X-API-Key": "fixture-only" },
        "requestBodyOverrides": { "set": { "fixtureField": "fixture-value" } },
        "temperature": 0.4,
    });
    let config = ResolvedLlmConfig {
        provider: "openai".into(),
        model: "fixture-model".into(),
        api_key: "fixture-direct".into(),
        base_url: "https://example.test/v1".into(),
        api_format: "openai".into(),
    };
    let matching = harness_settings_override(&config, Some(&saved));
    assert_eq!(matching["extraHeaders"], saved["extraHeaders"]);
    assert_eq!(
        matching["requestBodyOverrides"],
        saved["requestBodyOverrides"]
    );
    let config = ResolvedLlmConfig {
        base_url: "https://example.test/v2".into(),
        ..config
    };
    let different = harness_settings_override(&config, Some(&saved));
    assert!(different.get("extraHeaders").is_none());
    assert!(different.get("requestBodyOverrides").is_none());
    assert_eq!(different["temperature"], 0.4);
}

#[test]
fn result_document_shape() {
    let args = RunArgs {
        prompt: None,
        mode: "agent".into(),
        model: None,
        provider: None,
        api_key: None,
        base_url: None,
        system_prompt: None,
        yolo: true,
        permission: None,
        question_auto: false,
        question_answers: None,
        tools_preset: None,
        timeout_ms: None,
        session_id: None,
        events_jsonl: None,
        result_json: None,
    };
    let config = ResolvedLlmConfig {
        provider: "openai".into(),
        model: "gpt-4o".into(),
        api_key: "k".into(),
        base_url: "u".into(),
        api_format: "openai".into(),
    };
    let mut state = RunState {
        final_text: "done".into(),
        ..RunState::default()
    };
    state.tools.completed.push(("bash".into(), true, 12));
    let doc = build_result_json("s1", &args, &config, "/ws", &state, "completed");
    assert_eq!(doc["v"], PROTOCOL_VERSION);
    assert_eq!(doc["exitReason"], "completed");
    assert_eq!(doc["toolCalls"][0]["name"], "bash");
    assert_eq!(doc["finalText"], "done");
    assert!(doc.get("sessionPersistence").is_none());

    state.session_persistence = Some("conflict");
    let doc = build_result_json(
        "s1",
        &args,
        &config,
        "/ws",
        &state,
        "session-history-conflict",
    );
    assert_eq!(doc["sessionPersistence"]["status"], "conflict");
    assert_eq!(doc["exitReason"], "session-history-conflict");
    assert_eq!(doc["finalText"], "done");
}

#[test]
fn memory_reply_preserves_revision_and_supports_older_hosts() {
    let revision = "ab".repeat(32);
    assert_eq!(
        memory_read_reply(json!({ "content": null, "revision": revision })),
        json!({ "ok": true, "content": null, "revision": revision }),
    );
    assert_eq!(
        memory_read_reply(json!("legacy notes")),
        json!({ "ok": true, "content": "legacy notes" }),
    );
    for malformed in [
        json!({ "content": "# Memory" }),
        json!({ "content": "", "revision": "short" }),
        json!({ "content": [], "revision": revision }),
    ] {
        assert_eq!(
            memory_read_reply(malformed),
            json!({ "ok": false, "reason": "unavailable" })
        );
    }
}

#[test]
fn named_session_snapshot_distinguishes_absent_and_existing_empty() {
    let absent = parse_session_history(&json!({ "messagesJson": "[]", "revision": null })).unwrap();
    assert!(absent.messages.is_empty());
    assert!(absent.revision.is_none());

    let revision = "ab".repeat(32);
    let empty =
        parse_session_history(&json!({ "messagesJson": "[]", "revision": revision })).unwrap();
    assert!(empty.messages.is_empty());
    assert_eq!(empty.revision.as_deref(), Some(revision.as_str()));

    let messages = json!([
        {"id": BOOTSTRAP_MESSAGE_ID, "role": "assistant", "content": "old prompt", "timestamp": 1},
        {"id": "saved", "role": "error", "content": "legacy error row", "timestamp": 2}
    ]);
    let existing = parse_session_history(&json!({
        "messagesJson": messages.to_string(),
        "revision": revision,
        "contextRevision": "cd".repeat(32),
        "contextMessageIds": ["saved"]
    }))
    .unwrap();
    assert_eq!(existing.messages, vec![messages[1].clone()]);
    assert_eq!(existing.revision.as_deref(), Some(revision.as_str()));
    assert_eq!(existing.context_message_ids, Some(vec!["saved".into()]));
    assert_eq!(existing.context_revision, Some("cd".repeat(32)));
}

#[test]
fn named_session_snapshot_rejects_malformed_or_orphan_history() {
    let revision = "a".repeat(64);
    for response in [
        json!({ "messagesJson": "[]" }),
        json!({ "messagesJson": "[]", "revision": 1 }),
        json!({ "messagesJson": "[]", "revision": "z".repeat(64) }),
        json!({ "messagesJson": "[]", "revision": revision, "contextRevision": 3 }),
        json!({ "messagesJson": "[]", "revision": revision, "contextMessageIds": [] }),
        json!({ "messagesJson": "[]", "revision": revision, "contextRevision": revision, "contextMessageIds": ["foreign"] }),
        json!({ "messagesJson": null, "revision": revision }),
        json!({ "messagesJson": "not JSON", "revision": revision }),
        json!({ "messagesJson": "{}", "revision": revision }),
        json!({ "messagesJson": "[null]", "revision": revision }),
        json!({ "messagesJson": "[{\"id\":\"u1\",\"role\":\"user\",\"content\":\"x\"}]", "revision": revision }),
        json!({
            "messagesJson": json!([{"id":"u1","role":"user","content":"x","timestamp":2}]).to_string(),
            "revision": null
        }),
    ] {
        assert!(parse_session_history(&response).is_err(), "{response}");
    }
}

#[test]
fn session_mirror_keeps_raw_history_across_compaction_and_continuation() {
    let mut state = RunState::default();
    state.absorb_result_messages(&json!({
        "type": "result",
        "deltaMessages": [
            { "id": BOOTSTRAP_MESSAGE_ID, "role": "assistant", "content": "bootstrap", "timestamp": 1 },
            { "id": "u1", "role": "user", "content": "hi", "timestamp": 2 },
            { "id": "a1", "role": "assistant", "content": "hello", "timestamp": 3 }
        ]
    }));
    assert!(state.has_history_update);
    assert_eq!(state.session_mirror.len(), 2);
    state.absorb_result_messages(&json!({
        "type": "result",
        "deltaMessages": [{ "id": "u2", "role": "user", "content": "again", "timestamp": 4 }]
    }));
    assert_eq!(state.session_mirror.len(), 3);
    state.absorb_result_messages(&json!({
        "type": "result",
        "compacted": true,
        "fullMessages": [
            { "id": BOOTSTRAP_MESSAGE_ID, "role": "assistant", "content": "bootstrap", "timestamp": 1 },
            { "id": "c1", "role": "user", "content": "summary checkpoint", "timestamp": 5 },
            { "id": "u2", "role": "user", "content": "again", "timestamp": 4 }
        ],
        "contextMessageIds": ["c1", "u2", "a2"],
        "archiveMessages": [
            { "id": "a2", "role": "assistant", "content": "again answered", "timestamp": 6 },
            {
                "id": "c1", "role": "assistant", "content": "", "timestamp": 5,
                "hidden": true, "synthetic": true,
                "contextCheckpoint": { "renderedContent": "summary checkpoint" }
            }
        ]
    }));
    let archive_ids: Vec<_> = state
        .session_mirror
        .iter()
        .map(|row| row["id"].as_str().unwrap())
        .collect();
    assert_eq!(archive_ids, ["u1", "a1", "c1", "u2", "a2"]);
    assert_eq!(
        state.context_message_ids,
        Some(vec!["c1".into(), "u2".into(), "a2".into()])
    );

    state.absorb_result_messages(&json!({
        "archiveMessages": [{ "id": "u3", "role": "user", "content": "next", "timestamp": 7 }],
        "contextMessageIds": ["c1", "u2", "a2", "u3"],
    }));
    assert_eq!(state.session_mirror.last().unwrap()["id"], "u3");
    assert_eq!(
        state.context_message_ids.as_ref().unwrap().last().unwrap(),
        "u3"
    );
}

#[test]
fn missing_or_invalid_sidecar_snapshot_cannot_replace_restored_history() {
    let mut state = RunState::default();
    state
        .session_mirror
        .push(json!({"id":"existing","role":"user","content":"keep","timestamp":1}));
    for response in [
        json!({ "compacted": true }),
        json!({ "compacted": true, "fullMessages": [] }),
        json!({ "compacted": true, "fullMessages": [false] }),
        json!({ "deltaMessages": [ { "id": "partial" } ] }),
        json!({ "compacted": true, "archiveMessages": [{"id":"new","role":"assistant","content":"x","timestamp":2}] }),
        json!({ "archiveMessages": [{"id":"existing","role":"user","content":"overwrite","timestamp":2}] }),
        json!({
            "archiveMessages": [{"id":"new","role":"assistant","content":"x","timestamp":2}],
            "contextMessageIds": ["missing"]
        }),
        json!({
            "archiveMessages": [{"id":"new","role":"assistant","content":"x","timestamp":2}],
            "contextMessageIds": ["existing", "existing"]
        }),
    ] {
        state.absorb_result_messages(&response);
        assert!(!state.has_history_update);
        assert_eq!(state.session_mirror.len(), 1);
        assert_eq!(state.session_mirror[0]["content"], "keep");
    }
}

#[test]
fn timeout_is_bounded_to_one_day() {
    assert_eq!(
        turn::run_timeout(999_999_999_999),
        Duration::from_secs(24 * 3600)
    );
}

#[test]
fn named_roleplay_continuation_ignores_non_chat_anchors() {
    let mut messages = vec![
        json!({"role":"user", "projectMemoryScope":"roleplay"}),
        json!({"role":"user", "projectMemoryScope":"project", "synthetic":true}),
        json!({"role":"user", "projectMemoryScope":"project", "hidden":true}),
        json!({"role":"user", "metadata":{"contextCheckpoint":{}}}),
        json!({"role":"user", "metadata":{"toolImage":true}}),
        json!({"role":"user", "content":"[Image from tool read_image]", "images":[{"path":"tool.png"}]}),
        json!({"role":"assistant"}),
    ];
    assert!(latest_user_turn_is_roleplay(&messages));
    messages.push(json!({"role":"user", "projectMemoryScope":"project"}));
    assert!(!latest_user_turn_is_roleplay(&messages));
    assert!(!latest_user_turn_is_roleplay(&[json!({"role":"user"})]));
}
