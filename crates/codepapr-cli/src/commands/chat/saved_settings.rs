//! Resolve the desktop model slots once, before applying CLI overrides.
//! This is an in-memory view. Never write the projection back to the database.
use crate::rpc_client::RpcClient;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

mod profiles;

// Same fallback as LocalProvider. Never route an address-less local model
// through an unrelated cloud provider from the process environment.
const LOCAL_BASE_URL: &str = "http://127.0.0.1:8080/v1";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ResolvedLlmConfig {
    pub provider: String,
    pub model: String,
    pub api_key: String,
    pub base_url: String,
    pub api_format: String,
}

impl ResolvedLlmConfig {
    pub(crate) fn api_mode(&self, saved: Option<&Value>) -> &'static str {
        if llm_setting(saved, "apiMode") == Some("local") && self.matches_saved_route(saved) {
            "local"
        } else if self.provider == "deepseek" && deepseek_endpoint(&self.base_url) {
            "deepseek"
        } else {
            "custom"
        }
    }

    pub(crate) fn matches_saved_route(&self, settings: Option<&Value>) -> bool {
        saved_llm_settings(settings).matches_route(&self.provider, &self.base_url)
    }

    pub(crate) fn apply_route_overrides(
        &self,
        saved: Option<&Value>,
        base: &mut serde_json::Map<String, Value>,
    ) {
        base.insert("apiMode".into(), json!(self.api_mode(saved)));
        base.insert("apiFormat".into(), json!(self.api_format));
        base.insert("provider".into(), json!(self.provider));
        base.insert("baseURL".into(), json!(self.base_url));
        base.insert("apiKey".into(), json!(self.api_key));
        base.insert("model".into(), json!(self.model));
        profiles::bind_roles(base, saved);
    }

    /// CLI flags can select a different model or endpoint after the initial
    /// load. Only copy generation options for the model that will be used.
    pub(crate) fn apply_model_options(
        &self,
        saved: Option<&Value>,
        target: &mut serde_json::Map<String, Value>,
    ) {
        let Some(settings) = saved else { return };
        let route = saved_llm_settings(saved);
        if !route.matches_route(&self.provider, &self.base_url)
            || route.model.is_some_and(|model| model != self.model)
        {
            return;
        }
        if let Some(primary) = settings["modelProfiles"].as_array().and_then(|profiles| {
            profiles
                .iter()
                .find(|profile| profile["id"] == settings["primaryProfileId"])
        }) {
            profiles::apply_model_options(target, primary);
        } else if let Some(tokens) = settings[route.mode]["maxTokens"].as_f64() {
            target.insert("maxTokens".into(), json!(tokens.max(1.0) as u64));
        }
    }
}

pub(crate) async fn load_saved_settings(
    client: &RpcClient,
) -> Result<Option<Value>, Box<dyn std::error::Error>> {
    let response = client
        .call("db/loadSettings", json!({}))
        .await
        .map_err(|err| format!("Failed to load saved settings: {err}"))?;
    Ok(parse_response(response)?)
}

fn parse_response(mut response: Value) -> Result<Option<Value>, String> {
    let object = response
        .as_object_mut()
        .ok_or("Invalid settings response from the host")?;
    // Older hosts returned the same document in 'settings'.
    let raw = match object
        .remove("settingsJson")
        .or_else(|| object.remove("settings"))
    {
        None | Some(Value::Null) => return Ok(None),
        Some(Value::String(raw)) => raw,
        Some(value) => value.to_string(),
    };
    let mut settings = codepapr_core::db::parse_app_settings(&raw)?;
    if has_profiles(Some(&settings)) {
        let row = settings.as_object_mut().ok_or("Invalid settings object")?;
        if let Some(Value::Array(mut profiles)) = row.remove("modelProfiles") {
            profiles::apply_profiles(row, &mut profiles);
            row.insert("modelProfiles".into(), Value::Array(profiles));
        }
    } else {
        profiles::apply_legacy_options(&mut settings);
    }
    Ok(Some(settings))
}

fn deepseek_endpoint(url: &str) -> bool {
    matches!(
        url.trim_end_matches('/'),
        "https://api.deepseek.com"
            | "https://api.deepseek.com/v1"
            | "https://api.deepseek.com:443"
            | "https://api.deepseek.com:443/v1"
    )
}

fn has_profiles(settings: Option<&Value>) -> bool {
    settings
        .and_then(|value| value.get("modelProfiles"))
        .and_then(Value::as_array)
        .is_some_and(|profiles| !profiles.is_empty())
}

pub(super) const PRIMARY_THINKING: [&str; 4] = [
    "thinkingEnabled",
    "thinkingEffort",
    "thinkingBudgetTokens",
    "thinkingPayload",
];

pub(crate) fn resolve_llm_config(
    db_settings: Option<&Value>,
    provider_arg: Option<&str>,
    api_key_arg: Option<&str>,
    base_url_arg: Option<&str>,
    model_arg: Option<&str>,
) -> Result<ResolvedLlmConfig, Box<dyn std::error::Error>> {
    resolve_llm_settings(
        db_settings,
        provider_arg,
        api_key_arg,
        base_url_arg,
        model_arg,
        |name| std::env::var(name).ok(),
    )
}

pub(super) fn resolve_llm_settings(
    db_settings: Option<&Value>,
    provider_arg: Option<&str>,
    api_key_arg: Option<&str>,
    base_url_arg: Option<&str>,
    model_arg: Option<&str>,
    env: impl Fn(&str) -> Option<String>,
) -> Result<ResolvedLlmConfig, Box<dyn std::error::Error>> {
    let provider_arg = provider_arg.and_then(nonempty);
    let base_url_arg = base_url_arg.and_then(nonempty);
    let api_key_arg = api_key_arg.and_then(nonempty);
    let saved = saved_llm_settings(db_settings);
    if !saved.profile
        && base_url_arg.is_none()
        && llm_setting(db_settings, "apiMode").or_else(|| llm_setting(db_settings, "provider"))
            == Some("deepseek")
        && saved.url.is_some_and(|url| !deepseek_endpoint(url))
    {
        return Err("The legacy DeepSeek address is ambiguous. Set --base-url explicitly or change the saved mode to custom.".into());
    }
    if saved.profile
        && saved.mode == "custom"
        && saved.url.is_none()
        && provider_arg.is_none()
        && base_url_arg.is_none()
    {
        return Err("The selected custom model profile has no API address. Set --base-url.".into());
    }
    let saved_provider_for_route = saved.provider.filter(|provider| {
        base_url_arg.is_none_or(|base| same_endpoint(base, saved.endpoint(provider)))
    });
    let provider = provider_arg
        .or_else(|| {
            saved_provider_for_route.filter(|provider| {
                saved.profile
                    || saved.mode == "local"
                    || api_key_arg.is_some()
                    || saved.key.is_some()
                    || saved.url.is_some_and(|url| !is_vendor_url(provider, url))
            })
        })
        .or_else(|| {
            if let Some(base) = base_url_arg {
                ["deepseek", "openai", "claude"]
                    .into_iter()
                    .find(|provider| is_vendor_url(provider, base))
            } else if api_key_arg.is_none() {
                ["deepseek", "openai", "claude"]
                    .into_iter()
                    .find(|provider| {
                        vendor_key(provider)
                            .and_then(|(name, _)| env(name))
                            .is_some_and(|key| nonempty(&key).is_some())
                    })
            } else {
                None
            }
        })
        .or(saved_provider_for_route)
        .unwrap_or("deepseek");

    let (default_model, default_url, api_format) = provider_defaults(provider);
    let matches_saved_provider = saved.provider.is_none_or(|saved| saved == provider);
    let saved_route = matches_saved_provider.then_some(saved.endpoint(provider));
    let base_url = base_url_arg.or(saved_route).unwrap_or(default_url);
    let matches_saved_route = saved_route.is_some_and(|saved| same_endpoint(saved, base_url));
    let local = saved.mode == "local" && matches_saved_route;
    let selected = model_arg
        .and_then(nonempty)
        .or(saved.model.filter(|_| matches_saved_route));
    if (has_profiles(db_settings) || local)
        && matches_saved_route
        && selected.is_none()
        && provider_arg.is_none()
    {
        return Err("The selected model profile has no model name. Set --model.".into());
    }
    let model = selected.unwrap_or(default_model);
    // Explicit keys may be scoped to a gateway. Only infer a saved key for its
    // own endpoint, or a vendor environment key for the vendor's HTTPS origin.
    let api_key = api_key_arg.map(str::to_owned)
        .or_else(|| saved.key.filter(|_| saved.matches_route(provider, base_url)).map(str::to_owned))
        .or_else(|| local.then(String::new))
        .or_else(|| {
            vendor_key(provider).filter(|_| is_vendor_url(provider, base_url))
                .and_then(|(name, _)| env(name))
                .filter(|key| nonempty(key).is_some())
        })
        .ok_or_else(|| {
            let hint = vendor_key(provider).filter(|_| is_vendor_url(provider, base_url))
                .map(|(name, _)| format!(" Set {name} for the official endpoint."))
                .unwrap_or_default();
            format!("No API key found for provider '{provider}' at the configured endpoint. Use --api-key or a matching saved profile.{hint}")
        })?;

    Ok(ResolvedLlmConfig {
        provider: provider.to_owned(),
        model: model.to_owned(),
        api_key,
        base_url: base_url.to_owned(),
        api_format: api_format.to_owned(),
    })
}

#[derive(Default)]
struct SavedLlmSettings<'a> {
    mode: &'a str,
    profile: bool,
    provider: Option<&'a str>,
    url: Option<&'a str>,
    key: Option<&'a str>,
    model: Option<&'a str>,
}

impl SavedLlmSettings<'_> {
    fn endpoint(&self, provider: &str) -> &str {
        self.url.unwrap_or(provider_defaults(provider).1)
    }

    fn matches_route(&self, provider: &str, base_url: &str) -> bool {
        (self.provider.is_some() || self.url.is_some())
            && self.provider.is_none_or(|saved| saved == provider)
            && same_endpoint(self.endpoint(provider), base_url)
    }
}

fn saved_llm_settings(settings: Option<&Value>) -> SavedLlmSettings<'_> {
    let mode = llm_setting(settings, "apiMode").unwrap_or_else(|| {
        if settings.is_some_and(|row| row["deepseek"].is_object())
            && llm_setting(settings, "provider").is_none_or(|p| p == "deepseek")
        {
            "deepseek"
        } else {
            "custom"
        }
    });
    let pool = has_profiles(settings);
    // After a model-pool edit the per-mode records are only derived values.
    // A legacy active mode, in contrast, owns its entire connection.
    let group = settings
        .filter(|_| !pool && matches!(mode, "deepseek" | "custom" | "local"))
        .and_then(|row| row.get(mode))
        // Hosts hydrate even an empty group with apiKey:"". Do not give older
        // hosts a different fallback that can revive a cleared credential.
        .filter(|group| group.is_object());
    let profile = pool || group.is_some();
    let active = group.or(settings);
    let url = match mode {
        "deepseek" if profile => None,
        "local" => llm_setting(active, "baseURL").or(Some(LOCAL_BASE_URL)),
        _ => llm_setting(active, "baseURL"),
    };
    if profile && mode == "custom" && url.is_none() {
        // An explicit CLI destination must supply its own credentials.
        return SavedLlmSettings {
            mode,
            profile,
            ..Default::default()
        };
    }
    let provider = match mode {
        "deepseek" => Some("deepseek"),
        "local" => Some("openai"),
        "custom" => {
            llm_setting(settings, "apiFormat").or_else(|| llm_setting(settings, "provider"))
        }
        _ => llm_setting(settings, "provider"),
    };
    SavedLlmSettings {
        mode,
        profile,
        provider,
        url,
        key: llm_setting(active, "apiKey"),
        model: llm_setting(active, "model")
            .or((mode == "local" && group.is_some()).then_some("local-model")),
    }
}

fn nonempty(value: &str) -> Option<&str> {
    let value = value.trim();
    (!value.is_empty()).then_some(value)
}

fn llm_setting<'a>(settings: Option<&'a Value>, name: &str) -> Option<&'a str> {
    settings?.get(name)?.as_str().and_then(nonempty)
}

fn same_endpoint(left: &str, right: &str) -> bool {
    left.trim_end_matches('/') == right.trim_end_matches('/')
        || (deepseek_endpoint(left) && deepseek_endpoint(right))
}

fn vendor_key(provider: &str) -> Option<(&'static str, &'static str)> {
    match provider {
        "deepseek" => Some(("DEEPSEEK_API_KEY", "https://api.deepseek.com")),
        "openai" | "response" => Some(("OPENAI_API_KEY", "https://api.openai.com")),
        "claude" => Some(("ANTHROPIC_API_KEY", "https://api.anthropic.com")),
        _ => None,
    }
}

fn is_vendor_url(provider: &str, base_url: &str) -> bool {
    vendor_key(provider)
        .and_then(|(_, origin)| base_url.strip_prefix(origin))
        .is_some_and(|suffix| {
            suffix.is_empty()
                || suffix.starts_with('/')
                || suffix == ":443"
                || suffix.starts_with(":443/")
        })
}

fn provider_defaults(provider: &str) -> (&'static str, &'static str, &'static str) {
    match provider {
        "deepseek" => ("deepseek-flash", "https://api.deepseek.com", "openai"),
        "claude" => ("claude-sonnet-4-6", "https://api.anthropic.com", "claude"),
        "response" => ("gpt-6-luna", "https://api.openai.com/v1", "response"),
        _ => ("gpt-4o", "https://api.openai.com/v1", "openai"),
    }
}

#[cfg(test)]
mod role_tests;
#[cfg(test)]
mod tests;
