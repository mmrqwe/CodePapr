use super::*;

fn loaded(settings: Value) -> Value {
    parse_response(json!({"settings": settings}))
        .unwrap()
        .unwrap()
}

#[test]
fn absent_and_retired_roles_reuse_the_selected_primary_with_no_stale_options() {
    for id in [None, Some("retired"), Some("main")] {
        let mut settings = json!({
            "modelProfiles": [
                {"id":"other","name":"Fast","apiMode":"custom","model":"unrelated","baseURL":"https://unrelated.invalid"},
                {"id":"main","apiMode":"local","model":"offline"}
            ],
            "primaryProfileId":"main", "fastModel":"old", "mentorModel":"old",
            "fastApiKey":"old", "mentorApiKey":"old", "mentorExtraHeaders":{"X-Probe":"old"},
            "fastRequestBodyOverrides":{"probe":"old"}
        });
        if let Some(id) = id {
            settings["fastProfileId"] = json!(id);
            settings["mentorProfileId"] = json!(id);
        }
        let row = loaded(settings);
        assert_eq!(row["fastModelEnabled"], false);
        for prefix in ["fast", "mentor"] {
            assert_eq!(row[format!("{prefix}ProfileId")], "main");
            assert_eq!(row[format!("{prefix}Model")], "offline");
            assert_eq!(row[format!("{prefix}BaseURL")], LOCAL_BASE_URL);
            assert_eq!(row[format!("{prefix}ApiKey")], "");
        }
        assert!(row.get("mentorExtraHeaders").is_none());
        assert!(row.get("fastRequestBodyOverrides").is_none());
    }
}

#[test]
fn an_explicit_switch_takes_priority_over_the_fast_slot_default() {
    for (slot, enabled, expected) in [
        ("fast", None, true),
        ("fast", Some(false), false),
        ("unknown", Some(true), true),
    ] {
        let row = loaded(json!({
            "primaryProfileId":"main", "fastProfileId":slot, "fastModelEnabled":enabled,
            "modelProfiles":[
                {"id":"main","apiMode":"local","model":"full"},
                {"id":"fast","apiMode":"local","model":"small"}
            ]
        }));
        assert_eq!(row["fastModelEnabled"], expected);
        assert_eq!(
            row["fastModel"],
            if slot == "fast" { "small" } else { "full" }
        );
    }
}

#[test]
fn only_the_active_legacy_group_can_replace_a_flat_fast_model() {
    let mut settings = json!({
        "apiMode":"custom","baseURL":"https://active.invalid/","apiFormat":"claude",
        "fastModel":"small","fastApiKey":"old","fastBaseURL":"https://other.invalid",
        "deepseek":{"model":"deepseek-flash","fastModel":"ignore"}
    });
    for grouped in [false, true] {
        if grouped {
            settings["custom"] = json!({"model":"active","baseURL":"https://active.invalid"});
        }
        let row = loaded(settings.clone());
        assert_eq!(row["fastModel"], "small");
        assert_eq!(row["fastApiMode"], "custom");
        assert_eq!(row["fastApiFormat"], "claude");
        assert_eq!(row["fastBaseURL"], "https://other.invalid");
    }
    settings["custom"]["fastModel"] = json!("");
    assert_eq!(loaded(settings.clone())["fastModel"], "");
    settings["custom"] =
        json!({"model":"new","fastModel":"small-new","baseURL":"https://new.invalid"});
    let switched = loaded(settings);
    assert_eq!(switched["fastModel"], "small-new");
    assert_eq!(switched["fastBaseURL"], "https://new.invalid");
    assert!(llm_setting(Some(&switched), "fastApiKey").is_none());
}

#[test]
fn only_ambiguous_legacy_deepseek_addresses_need_an_explicit_override() {
    let legacy = loaded(
        json!({"apiMode":"deepseek","baseURL":"https://legacy.invalid",
        "apiKey":"fixture-only","model":"old","fastModel":"small"}),
    );
    let resolve =
        |row: &Value, url| resolve_llm_settings(Some(row), None, None, url, None, |_| None);
    let message = resolve(&legacy, None).unwrap_err().to_string();
    assert!(message.contains("--base-url"));
    assert!(!message.contains("fixture-only"));
    assert_eq!(
        resolve(&legacy, Some("https://legacy.invalid"))
            .unwrap()
            .model,
        "old"
    );
    for url in ["https://api.deepseek.com", "https://api.deepseek.com/v1/"] {
        let mut row = legacy.clone();
        row["baseURL"] = json!(url);
        assert_eq!(resolve(&row, None).unwrap().base_url, url);
    }
    assert_eq!(legacy["fastApiMode"], "custom");
    assert_eq!(legacy["fastBaseURL"], legacy["baseURL"]);
    let explicit = loaded(json!({"modelProfiles":[legacy]}));
    assert_eq!(
        resolve(&explicit, None).unwrap().base_url,
        "https://api.deepseek.com"
    );
    assert_eq!(explicit["modelProfiles"][0]["baseURL"], "");
}

#[test]
fn an_explicit_provider_without_a_mode_still_needs_endpoint_confirmation() {
    let mut source = json!({"provider":"deepseek","baseURL":"https://gateway.invalid",
        "model":"gateway-model","apiKey":"custom-fixture"});
    let resolve =
        |value: Value| resolve_llm_settings(Some(&loaded(value)), None, None, None, None, |_| None);
    let error = resolve(source.clone()).unwrap_err();
    assert!(error.to_string().contains("--base-url"));
    source["apiMode"] = json!("custom");
    assert_eq!(
        resolve(source.clone()).unwrap().base_url,
        "https://gateway.invalid"
    );
    source.as_object_mut().unwrap().remove("apiMode");
    source.as_object_mut().unwrap().remove("provider");
    assert_eq!(resolve(source).unwrap().model, "gateway-model");
}

#[test]
fn official_deepseek_aliases_keep_bound_options_and_keys() {
    for alias in [
        "https://api.deepseek.com/v1/",
        "https://api.deepseek.com:443",
        "https://api.deepseek.com:443/v1/",
    ] {
        let saved = loaded(json!({
            "apiMode":"deepseek","baseURL":alias,"model":"old",
            "deepseek":{"model":"active","apiKey":"official-fixture"},
            "extraHeaders":{"X-Probe":"configured"},"requestBodyOverrides":{"probe":true}
        }));
        assert_eq!(saved["extraHeaders"]["X-Probe"], "configured");
        assert_eq!(saved["requestBodyOverrides"]["probe"], true);
        let config =
            resolve_llm_settings(Some(&saved), None, None, Some(alias), None, |_| None).unwrap();
        assert_eq!(config.api_mode(Some(&saved)), "deepseek");
        assert_eq!(config.model, "active");
        assert_eq!(config.api_key, "official-fixture");
    }
}

#[test]
fn inherited_secondary_addresses_do_not_follow_a_manual_destination() {
    for source in [
        json!({
            "apiMode":"custom","baseURL":"https://prior.invalid","model":"primary",
            "fastModel":"small","fastApiKey":"fixture-fast",
            "mentorModel":"mentor","mentorApiKey":"fixture-mentor",
        }),
        json!({
            "modelProfiles":[
                {"id":"main","apiMode":"custom","baseURL":"https://prior.invalid","model":"primary"},
                {"id":"quick","apiMode":"custom","model":"small","apiKey":"fixture-fast"},
                {"id":"guide","apiMode":"custom","model":"mentor","apiKey":"fixture-mentor"}
            ], "primaryProfileId":"main","fastProfileId":"quick","mentorProfileId":"guide"
        }),
    ] {
        let saved = loaded(source);
        let config = resolve_llm_settings(
            Some(&saved),
            Some("openai"),
            Some("direct-key"),
            Some("https://direct.invalid"),
            Some("direct"),
            |_| None,
        )
        .unwrap();
        let mut row = saved.clone();
        config.apply_route_overrides(Some(&saved), row.as_object_mut().unwrap());
        assert_eq!(row["baseURL"], "https://direct.invalid");
        for role in ["fast", "mentor"] {
            assert_eq!(row[format!("{role}ApiKey")], format!("fixture-{role}"));
            assert_eq!(row[format!("{role}BaseURL")], "https://prior.invalid");
        }
    }
}

#[test]
fn an_empty_legacy_group_never_reactivates_an_old_credential() {
    for group in [json!({}), json!({"apiKey":""})] {
        let settings = loaded(json!({
            "apiMode":"custom","baseURL":"https://old.invalid","apiKey":"old",
            "model":"old","custom":group
        }));
        let error =
            resolve_llm_settings(Some(&settings), None, None, None, None, |_| None).unwrap_err();
        assert!(error.to_string().contains("--base-url"));
    }
}
