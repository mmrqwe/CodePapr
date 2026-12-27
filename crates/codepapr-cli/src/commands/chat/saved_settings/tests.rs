use super::*;
use crate::commands::chat::build_worker_settings;
use codepapr_core::host_rpc::HostRpc;
use tokio::io::{split, AsyncBufReadExt, AsyncWriteExt, BufReader};

fn loaded(settings: Value) -> Value {
    parse_response(json!({"settingsJson": settings.to_string()}))
        .unwrap()
        .unwrap()
}

fn cloud_env(_: &str) -> Option<String> {
    Some("environment-fixture".into())
}

#[tokio::test]
async fn failed_host_settings_lookup_does_not_start_with_cloud_defaults() {
    let (local, peer) = tokio::io::duplex(4096);
    let (reader, writer) = split(local);
    let client = RpcClient::from_transport(HostRpc::new(reader, writer, |_| {}));
    let reply = async {
        let (reader, mut writer) = split(peer);
        let request = BufReader::new(reader)
            .lines()
            .next_line()
            .await
            .unwrap()
            .unwrap();
        let value: Value = serde_json::from_str(&request).unwrap();
        assert_eq!(value["method"], "db/loadSettings");
        let error = json!({
            "jsonrpc":"2.0", "id":value["id"],
            "error":{"code":-32603,"message":"fixture database unreadable"}
        });
        writer
            .write_all(format!("{error}\n").as_bytes())
            .await
            .unwrap();
    };
    let (loaded, ()) = tokio::join!(load_saved_settings(&client), reply);
    assert!(loaded
        .unwrap_err()
        .to_string()
        .contains("fixture database unreadable"));
}

#[test]
fn old_and_empty_settings_are_distinct_from_unsupported_or_damaged_values() {
    for empty in [
        json!({}),
        json!({"settingsJson":null}),
        json!({"settings":null}),
    ] {
        assert!(parse_response(empty).unwrap().is_none());
    }
    for old in [json!({"model":"old"}), json!(r#"{"model":"old"}"#)] {
        assert_eq!(
            parse_response(json!({"settings":old})).unwrap().unwrap()["model"],
            "old"
        );
    }
    for bad in [
        json!("{"),
        json!("null"),
        json!(42),
        json!({"modelProfiles":[null]}),
    ] {
        assert!(parse_response(json!({"settingsJson":bad, "settings":"{}"})).is_err());
    }
}

#[test]
fn selected_profiles_supply_each_route_and_never_take_stale_flattened_fields() {
    let saved = loaded(json!({
        "apiMode":"custom", "model":"retired", "apiKey":"retired-key",
        "baseURL":"https://old.invalid", "extraHeaders":{"x-fixture":"retired"},
        "requestBodyOverrides":{"fixture":"retired"},
        "mentorExtraHeaders":{"x-fixture":"retired-mentor"},
        "fastApiKey":"retired-fast", "fastBaseURL":"https://old.invalid",
        "primaryProfileId":"main", "fastProfileId":"quick", "mentorProfileId":"mentor",
        "modelProfiles":[
            {"id":"quick", "apiMode":"local", "model":"small"},
            {"id":"main", "apiMode":"custom", "apiFormat":"response", "model":"primary",
             "baseURL":"https://selected.invalid", "apiKey":"selected-key",
             "extraHeaders":{"x-fixture":"main"},"requestBodyOverrides":{"fixture":"main"}},
            {"id":"mentor","apiMode":"custom","apiFormat":"claude","model":"teacher",
             "baseURL":"https://mentor.invalid","apiKey":"teacher-key"}
        ]
    }));
    let config = resolve_llm_settings(Some(&saved), None, None, None, None, cloud_env).unwrap();
    assert_eq!(config.provider, "response");
    assert_eq!(config.base_url, "https://selected.invalid");
    assert_eq!(config.model, "primary");
    assert_eq!(config.api_key, "selected-key");
    assert_eq!(saved["fastApiMode"], "local");
    assert_eq!(saved["fastApiKey"], "");
    assert_eq!(saved["fastBaseURL"], LOCAL_BASE_URL);
    assert_eq!(saved["mentorApiFormat"], "claude");
    assert_eq!(saved["mentorModel"], "teacher");
    assert_eq!(saved["mentorApiKey"], "teacher-key");
    assert!(saved.get("mentorExtraHeaders").is_none());
    let worker = build_worker_settings(&config, Some(&saved));
    assert_eq!(worker["extraHeaders"]["x-fixture"], "main");
    assert_eq!(worker["requestBodyOverrides"]["fixture"], "main");

    let explicit = resolve_llm_settings(
        Some(&saved),
        Some("openai"),
        Some("override-key"),
        Some("https://direct.invalid"),
        Some("override-model"),
        cloud_env,
    )
    .unwrap();
    assert_eq!(explicit.model, "override-model");
    assert_eq!(explicit.api_key, "override-key");
    let worker = build_worker_settings(&explicit, Some(&saved));
    assert!(worker.get("extraHeaders").is_none());
    assert!(worker.get("requestBodyOverrides").is_none());
}

#[test]
fn local_profiles_need_no_key_and_never_take_a_vendor_environment_route() {
    for settings in [
        json!({"apiMode":"local","model":"offline"}),
        json!({"apiMode":"local","local":{"model":"offline"}}),
        json!({"apiMode":"local","primaryProfileId":"missing","modelProfiles":[
            {"apiMode":"custom","model":"unrelated","baseURL":"https://fixture.invalid"},
            {"apiMode":"local","model":"offline"}
        ]}),
    ] {
        let saved = loaded(settings);
        let config = resolve_llm_settings(Some(&saved), None, None, None, None, cloud_env).unwrap();
        assert_eq!(config.api_mode(Some(&saved)), "local");
        assert_eq!(config.model, "offline");
        assert_eq!(config.base_url, LOCAL_BASE_URL);
        assert_eq!(config.api_key, "");
    }
}

#[test]
fn cleared_selected_credential_is_not_filled_from_the_old_nested_mode() {
    let saved = loaded(json!({
        "apiMode":"custom", "apiKey":"retired-key",
        "custom":{"apiKey":"retired-key","baseURL":"https://selected.invalid"},
        "modelProfiles":[{"model":"primary","baseURL":"https://selected.invalid"}],
    }));
    assert_eq!(saved["primaryProfileId"], "profile-1");
    assert!(resolve_llm_settings(Some(&saved), None, None, None, None, cloud_env).is_err());
    let config =
        resolve_llm_settings(Some(&saved), None, Some("explicit"), None, None, cloud_env).unwrap();
    assert_eq!(config.api_key, "explicit");
}

#[test]
fn incomplete_custom_profile_does_not_supply_a_key_to_a_default_endpoint() {
    let saved = loaded(json!({
        "modelProfiles":[{"apiMode":"custom","model":"primary","apiKey":"orphaned-key"}],
    }));
    assert!(resolve_llm_settings(Some(&saved), None, None, None, None, cloud_env).is_err());
    let explicit = resolve_llm_settings(
        Some(&saved),
        Some("openai"),
        None,
        Some("https://api.openai.com/v1"),
        None,
        |_| None,
    );
    assert!(explicit.is_err());
}

#[test]
fn conflicting_legacy_local_config_never_uses_the_retired_cloud_route() {
    let previous = json!({
        "apiMode":"local", "apiKey":"retired-key", "model":"retired",
        "baseURL":"https://retired.invalid", "extraHeaders":{"X-Probe":"retired"},
        "requestBodyOverrides":{"fixture":"retired"},
        "local":{"baseURL":"http://127.0.0.1:9000/v1","model":"offline"}
    });
    for url in [Some("http://127.0.0.1:9000/v1"), None] {
        let mut source = previous.clone();
        source["local"]["baseURL"] = json!(url);
        let saved = loaded(source);
        let config = resolve_llm_settings(Some(&saved), None, None, None, None, cloud_env).unwrap();
        assert_eq!(config.api_mode(Some(&saved)), "local");
        assert_eq!(config.base_url, url.unwrap_or(LOCAL_BASE_URL));
        assert_eq!(config.model, "offline");
        assert_eq!(config.api_key, "");
        assert!(saved.get("extraHeaders").is_none());
        assert!(saved.get("requestBodyOverrides").is_none());
    }
}

#[test]
fn legacy_addresses_and_credentials_are_not_assembled_from_different_routes() {
    for settings in [
        json!({"apiMode":"custom", "apiFormat":"openai", "apiKey":"unbound-flat",
            "custom":{"model":"nested","baseURL":"https://nested.invalid"}}),
        json!({"apiMode":"custom", "apiFormat":"openai", "baseURL":"https://flat.invalid",
            "custom":{"model":"nested","apiKey":"unbound-nested"}}),
    ] {
        let saved = loaded(settings);
        assert!(resolve_llm_settings(Some(&saved), None, None, None, None, cloud_env).is_err());
    }
}

fn active(settings: Value) -> Value {
    let saved = loaded(settings);
    let config =
        resolve_llm_settings(Some(&saved), None, Some("fixture"), None, None, cloud_env).unwrap();
    let mut base = saved.clone();
    config.apply_model_options(Some(&saved), base.as_object_mut().unwrap());
    base
}

#[test]
fn explicit_destinations_keep_global_options_without_inheriting_profile_defaults() {
    let saved = loaded(json!({
        "maxTokens":500,"temperature":0.1,"thinkingEnabled":false,
        "modelProfiles":[{"apiMode":"custom","apiFormat":"openai","model":"primary",
            "baseURL":"https://selected.invalid","maxTokens":900,"temperature":0.8,
            "thinkingEnabled":true,"thinkingEffort":"high"}]
    }));
    for (url, model) in [
        ("https://manual.invalid", "primary"),
        ("https://selected.invalid", "other"),
    ] {
        let config = resolve_llm_settings(
            Some(&saved),
            Some("openai"),
            Some("explicit"),
            Some(url),
            Some(model),
            cloud_env,
        )
        .unwrap();
        let mut target = saved.clone();
        config.apply_model_options(Some(&saved), target.as_object_mut().unwrap());
        assert_eq!(target["maxTokens"], 500);
        assert_eq!(target["temperature"], 0.1);
        assert_eq!(target["thinkingEnabled"], false);
    }
}

#[test]
fn thinking_follows_selected_profiles_including_their_mode_defaults() {
    let row = active(json!({
        "thinkingEnabled":true, "thinkingEffort":"retired", "thinkingPayload":"both",
        "thinkingBudgetTokens":8192, "mentorThinkingEnabled":true,
        "primaryProfileId":"primary", "mentorProfileId":"mentor",
        "modelProfiles":[
            {"id":"primary","apiMode":"custom","model":"main","baseURL":"https://fixture.invalid"},
            {"id":"mentor","apiMode":"deepseek","model":"teacher"}
        ]
    }));
    assert_eq!(row["thinkingEnabled"], false);
    assert_eq!(row["thinkingEffort"], "");
    assert_eq!(row["thinkingBudgetTokens"], 4096);
    assert_eq!(row["thinkingPayload"], "reasoning");
    assert_eq!(row["mentorThinkingEnabled"], false);
    assert_eq!(row["mentorThinkingPayload"], "thinking");

    let custom = active(json!({"modelProfiles":[{
        "apiMode":"local","model":"offline","thinkingEnabled":true, "thinkingEffort":" high ",
        "thinkingBudgetTokens":512.8, "thinkingPayload":"both"
    }]}));
    assert_eq!(custom["thinkingEnabled"], true);
    assert_eq!(custom["thinkingEffort"], "high");
    assert_eq!(custom["thinkingBudgetTokens"], 512);
    assert_eq!(custom["thinkingPayload"], "both");
    let config = resolve_llm_settings(Some(&custom), None, None, None, None, cloud_env).unwrap();
    let worker = build_worker_settings(&config, Some(&custom));
    assert_eq!(worker["thinkingEnabled"], true);
    assert_eq!(worker["thinkingBudgetTokens"], 512);
}

#[test]
fn older_host_profiles_reserve_known_ids_before_synthesizing_missing_ones() {
    let row = loaded(json!({
        "primaryProfileId":"profile-1",
        "modelProfiles":[{"model":"new"}, {"id":"profile-1","model":"selected"}],
    }));
    assert_eq!(row["model"], "selected");
    assert_eq!(row["modelProfiles"][0]["id"], "profile-1-2");
    assert!(parse_response(json!({"settings":{"primaryProfileId":["bad"]}})).is_err());
}

#[test]
fn nonempty_legacy_mode_groups_take_priority_over_conflicting_flattened_fields() {
    for (mode, base, expected) in [
        ("custom", "https://nested.invalid", "https://nested.invalid"),
        ("deepseek", "", "https://api.deepseek.com"),
    ] {
        let mut previous = json!({
            "apiMode":mode,"apiFormat":"openai", "model":"retired","apiKey":"retired-key",
            "baseURL":"https://retired.invalid", "extraHeaders":{"X-Probe":"retired"},
            "requestBodyOverrides":{"fixture":"retired"}
        });
        previous[mode] = json!({"baseURL":base,"model":"active","apiKey":"active-fixture"});
        let row = loaded(previous);
        let config = resolve_llm_settings(Some(&row), None, None, None, None, cloud_env).unwrap();
        assert_eq!(config.base_url, expected);
        assert_eq!(config.model, "active");
        assert_eq!(config.api_key, "active-fixture");
        assert!(row.get("extraHeaders").is_none());
        assert!(row.get("requestBodyOverrides").is_none());
        assert!(resolve_llm_settings(
            Some(&row),
            None,
            None,
            Some("https://retired.invalid"),
            None,
            cloud_env
        )
        .is_err());
    }
}

#[test]
fn model_generation_options_use_explicit_slot_values_then_flat_fallbacks() {
    let row = active(json!({
        "primaryProfileId":"main", "mentorProfileId":"mentor",
        "maxTokens":500, "temperature":0.1, "maxContextTokens":2048, "topP":0.2,
        "modelProfiles":[
            {"id":"main","apiMode":"local","model":"active","maxTokens":900.8,
             "temperature":0.8,"maxContextTokens":8096,"topP":0.75,"multimodalEnabled":true},
            {"id":"mentor","apiMode":"local","model":"mentor","maxTokens":2400.5}
        ]
    }));
    assert_eq!(row["maxTokens"], 900);
    assert_eq!(row["mentorMaxTokens"], 2400);
    assert_eq!(row["temperature"], 0.8);
    assert_eq!(row["maxContextTokens"], 8096);
    assert_eq!(row["topP"], 0.75);
    assert_eq!(row["multimodalEnabled"], true);
    let config = resolve_llm_settings(Some(&row), None, None, None, None, cloud_env).unwrap();
    assert_eq!(build_worker_settings(&config, Some(&row))["maxTokens"], 900);

    let fallback = active(json!({
        "maxTokens":1024, "maxContextTokens":2048, "multimodalEnabled":true,
        "modelProfiles":[{"apiMode":"local","model":"small","temperature":-2,"topP":2}]
    }));
    assert_eq!(fallback["maxTokens"], 1024);
    assert_eq!(fallback["maxContextTokens"], 2048);
    assert_eq!(fallback["multimodalEnabled"], true);
    assert_eq!(fallback["temperature"], 0.0);
    assert_eq!(fallback["topP"], 1.0);

    let legacy = active(json!({
        "apiMode":"local","maxTokens":500,"local":{"model":"small","maxTokens":950.5}
    }));
    assert_eq!(legacy["maxTokens"], 950);
}
