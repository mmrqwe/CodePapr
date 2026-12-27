//! Project an explicit desktop profile pool onto the settings consumed by the worker.
use super::{llm_setting, LOCAL_BASE_URL, PRIMARY_THINKING};
use serde_json::{json, Map, Value};

const ROUTE_FIELDS: [(&str, &str, &str); 7] = [
    ("apiMode", "fastApiMode", "mentorApiMode"),
    ("apiFormat", "fastApiFormat", "mentorApiFormat"),
    ("baseURL", "fastBaseURL", "mentorBaseURL"),
    ("apiKey", "fastApiKey", "mentorApiKey"),
    ("model", "fastModel", "mentorModel"),
    ("extraHeaders", "fastExtraHeaders", "mentorExtraHeaders"),
    (
        "requestBodyOverrides",
        "fastRequestBodyOverrides",
        "mentorRequestBodyOverrides",
    ),
];

fn assign(row: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    if let Some(value) = value {
        row.insert(key.into(), value);
    } else {
        row.remove(key);
    }
}

fn fast_default(row: &mut Map<String, Value>, enabled: bool) {
    if row
        .get("fastModelEnabled")
        .and_then(Value::as_bool)
        .is_none()
    {
        row.insert("fastModelEnabled".into(), json!(enabled));
    }
}

fn apply_thinking(
    row: &mut Map<String, Value>,
    profile: &Value,
    [enabled, effort, budget, payload]: [&str; 4],
) {
    let kind = match llm_setting(Some(profile), "thinkingPayload") {
        Some(kind @ ("reasoning" | "thinking" | "both")) => kind,
        _ if profile["apiMode"] == "deepseek" => "thinking",
        _ => "reasoning",
    };
    row.insert(
        enabled.into(),
        json!(profile["thinkingEnabled"].as_bool().unwrap_or(false)),
    );
    row.insert(
        effort.into(),
        json!(llm_setting(Some(profile), "thinkingEffort").unwrap_or_default()),
    );
    row.insert(
        budget.into(),
        json!(profile["thinkingBudgetTokens"].as_f64().unwrap_or(4096.0) as u64),
    );
    row.insert(payload.into(), json!(kind));
}

pub(super) fn apply_model_options(row: &mut Map<String, Value>, primary: &Value) {
    // Keep older flattened values when a profile omitted an optional setting.
    for (field, floor) in [("maxTokens", 100.0), ("maxContextTokens", 1000.0)] {
        if let Some(number) = primary[field].as_f64() {
            row.insert(field.into(), json!(number.max(floor) as u64));
        }
    }
    for (field, limit) in [("temperature", 2.0), ("topP", 1.0)] {
        if let Some(number) = primary[field].as_f64() {
            row.insert(field.into(), json!(number.clamp(0.0, limit)));
        }
    }
    if let Some(enabled) = primary["multimodalEnabled"].as_bool() {
        row.insert("multimodalEnabled".into(), json!(enabled));
    }
    apply_thinking(row, primary, PRIMARY_THINKING);
}

pub(super) fn apply_profiles(row: &mut Map<String, Value>, profiles: &mut [Value]) {
    for profile in profiles.iter_mut() {
        let mode = match llm_setting(Some(profile), "apiMode") {
            Some("deepseek") => "deepseek",
            Some("local") => "local",
            _ => "custom",
        };
        let format = match llm_setting(Some(profile), "apiFormat") {
            _ if mode != "custom" => "openai",
            Some("claude") => "claude",
            Some("response") => "response",
            _ => "openai",
        };
        profile["apiMode"] = json!(mode);
        profile["apiFormat"] = json!(format);
        for field in ["apiKey", "baseURL", "model"] {
            if llm_setting(Some(profile), field).is_none()
                || (mode == "deepseek" && field == "baseURL")
            {
                profile[field] = if field == "baseURL" && mode == "local" {
                    json!(LOCAL_BASE_URL)
                } else {
                    json!("")
                };
            }
        }
    }

    let slot = |key: &str| {
        let id = row.get(key)?.as_str()?.trim();
        profiles
            .iter()
            .find(|p| llm_setting(Some(p), "id") == Some(id))
    };
    let mode = row
        .get("apiMode")
        .and_then(Value::as_str)
        .unwrap_or_else(|| match row.get("provider").and_then(Value::as_str) {
            None | Some("deepseek") => "deepseek",
            _ => "custom",
        });
    let primary = slot("primaryProfileId")
        .or_else(|| profiles.iter().find(|p| p["apiMode"] == mode))
        .unwrap_or(&profiles[0]);
    let fast = slot("fastProfileId").unwrap_or(primary);
    let mentor = slot("mentorProfileId").unwrap_or(primary);
    row.insert("primaryProfileId".into(), primary["id"].clone());
    row.insert("fastProfileId".into(), fast["id"].clone());
    row.insert("mentorProfileId".into(), mentor["id"].clone());
    fast_default(row, fast["id"] != primary["id"]);
    if let Some(tokens) = mentor["maxTokens"].as_f64() {
        row.insert("mentorMaxTokens".into(), json!(tokens.max(100.0) as u64));
    }
    apply_thinking(
        row,
        mentor,
        [
            "mentorThinkingEnabled",
            "mentorThinkingEffort",
            "mentorThinkingBudgetTokens",
            "mentorThinkingPayload",
        ],
    );

    // A removed field also clears the corresponding flattened value.
    for (field, fast_key, mentor_key) in ROUTE_FIELDS {
        for (key, profile) in [(field, primary), (fast_key, fast), (mentor_key, mentor)] {
            assign(row, key, profile.get(field).cloned());
        }
    }
}

/// The worker normally resolves a blank same-provider secondary URL against
/// the primary. A one-off --base-url must not move an independent account.
fn pin_inherited_addresses(row: &mut Map<String, Value>, saved: Option<&Value>) {
    let prior = super::saved_llm_settings(saved);
    let Some(url) = prior.url else { return };
    if prior.mode != "custom"
        || row
            .get("baseURL")
            .and_then(Value::as_str)
            .is_some_and(|base| super::same_endpoint(base, url))
    {
        return;
    }
    let format = super::provider_defaults(prior.provider.unwrap_or_default()).2;
    for (mode, protocol, endpoint) in [
        ("fastApiMode", "fastApiFormat", "fastBaseURL"),
        ("mentorApiMode", "mentorApiFormat", "mentorBaseURL"),
    ] {
        if llm_setting(saved, mode).unwrap_or("custom") == "custom"
            && llm_setting(saved, protocol).unwrap_or("openai") == format
            && llm_setting(saved, endpoint).is_none()
        {
            row.insert(endpoint.into(), json!(url));
        }
    }
}

/// Keep aliases of the primary slot in sync with any explicit CLI overrides.
/// The sidecar otherwise fills absent fast fields from its built-in cloud profile.
pub(super) fn bind_roles(row: &mut Map<String, Value>, saved: Option<&Value>) {
    pin_inherited_addresses(row, saved);
    let (reuse_fast, reuse_mentor, builtin) = if super::has_profiles(saved) {
        (
            row.get("fastProfileId") == row.get("primaryProfileId"),
            row.get("mentorProfileId") == row.get("primaryProfileId"),
            false,
        )
    } else {
        row.insert("fastProfileId".into(), json!(""));
        row.insert("mentorProfileId".into(), json!(""));
        let fast = row.get("fastModel").and_then(Value::as_str);
        let builtin = fast.is_none() && row["apiMode"] == "deepseek";
        let independent = fast.is_some_and(|model| !model.trim().is_empty());
        fast_default(row, builtin || independent);
        (!independent, false, builtin)
    };
    for (field, fast_key, mentor_key) in ROUTE_FIELDS {
        if reuse_fast {
            let value = if builtin && field == "model" {
                Some(json!(super::provider_defaults("deepseek").0))
            } else {
                row.get(field).cloned()
            };
            assign(row, fast_key, value);
        }
        if reuse_mentor {
            assign(row, mentor_key, row.get(field).cloned());
        }
    }
}

/// Grouped legacy settings are complete connections. A flat fast model may
/// fill a missing value only when the active group has the same endpoint.
pub(super) fn apply_legacy_options(settings: &mut Value) {
    let route = super::saved_llm_settings(Some(settings));
    let flat = llm_setting(Some(settings), "baseURL");
    let target = route
        .url
        .or_else(|| route.provider.map(|p| super::provider_defaults(p).1));
    let switched = flat.is_some_and(|url| target.is_none_or(|new| !super::same_endpoint(url, new)));
    let grouped = route.profile.then(|| &settings[route.mode]);
    let same_group = grouped.is_none_or(|group| {
        super::same_endpoint(
            flat.unwrap_or_default(),
            llm_setting(Some(group), "baseURL").unwrap_or_default(),
        )
    });
    let model = grouped
        .and_then(|group| group["fastModel"].as_str())
        .or_else(|| same_group.then(|| settings["fastModel"].as_str()).flatten())
        .map(|s| json!(s.trim()));

    // Resolve the fast endpoint before the CLI can override the main route.
    let options = (!switched).then_some(&*settings);
    let url = llm_setting(options, "fastBaseURL");
    // A legacy gateway explicitly confirmed via --base-url is a custom
    // endpoint, even if the old flattened mode still said "deepseek".
    let primary_mode = if route.mode == "deepseek"
        && route.url.is_some_and(|url| !super::deepseek_endpoint(url))
    {
        "custom"
    } else {
        route.mode
    };
    let mode = match llm_setting(options, "fastApiMode") {
        Some(mode @ ("deepseek" | "local" | "custom")) => mode,
        _ if url.is_some() && primary_mode == "deepseek" => "custom",
        _ => primary_mode,
    };
    let same = mode == primary_mode;
    let format = match llm_setting(options, "fastApiFormat") {
        _ if mode != "custom" => "openai",
        Some(f @ ("openai" | "response" | "claude")) => f,
        _ if same => super::provider_defaults(route.provider.unwrap_or_default()).2,
        _ => "openai",
    };
    let url = match mode {
        "deepseek" => "",
        _ => url
            .or(route.url.filter(|_| same))
            .unwrap_or(if mode == "local" { LOCAL_BASE_URL } else { "" }),
    };
    let (mode, format, url) = (json!(mode), json!(format), json!(url));
    let Some(row) = settings.as_object_mut() else {
        return;
    };
    if switched {
        row.remove("extraHeaders");
        row.remove("requestBodyOverrides");
        for (_, fast, _) in ROUTE_FIELDS {
            row.remove(fast);
        }
    }
    assign(row, "fastModel", model);
    row.insert("fastApiMode".into(), mode);
    row.insert("fastApiFormat".into(), format);
    row.insert("fastBaseURL".into(), url);
}
