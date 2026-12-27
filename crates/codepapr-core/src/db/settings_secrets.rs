//! Model profile identifiers and secret field mapping shared by settings loads and saves.

use std::collections::HashSet;
use std::sync::Mutex;

pub trait SecretStorage: Send + Sync {
    fn get_secret(&self, account: &str) -> Option<String>;
    fn set_secret(&self, account: &str, value: &str) -> Result<(), String>;
    fn save(&self) -> Result<(), String>;

    fn is_durable(&self) -> bool {
        false
    }

    fn stage_settings(&self) -> Result<(), String> {
        self.save()
    }

    fn publish_settings(&self) -> Result<(), String> {
        Ok(())
    }
}

#[derive(Default, Debug)]
pub struct InMemorySecretStorage {
    secrets: Mutex<std::collections::HashMap<String, String>>,
}

impl InMemorySecretStorage {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStorage for InMemorySecretStorage {
    fn get_secret(&self, account: &str) -> Option<String> {
        self.secrets.lock().ok()?.get(account).cloned()
    }
    fn set_secret(&self, account: &str, value: &str) -> Result<(), String> {
        let mut map = self.secrets.lock().map_err(|e| e.to_string())?;
        if value.is_empty() {
            map.remove(account);
        } else {
            map.insert(account.to_string(), value.to_string());
        }
        Ok(())
    }
    fn save(&self) -> Result<(), String> {
        Ok(())
    }
}

// ── Secret extraction / injection ────────────────────────────────────

pub const PRIMARY_KEY_ACCOUNT: &str = "api_key";
pub const MENTOR_KEY_ACCOUNT: &str = "mentor_api_key";
pub const FAST_KEY_ACCOUNT: &str = "fast_api_key";

/// Names of settings JSON fields that hold API keys and must be diverted to
/// the Stronghold vault instead of being persisted as plaintext in SQLite.
const SECRET_FIELDS: &[(&str, &str)] = &[
    ("/apiKey", PRIMARY_KEY_ACCOUNT),
    ("/mentorApiKey", MENTOR_KEY_ACCOUNT),
    ("/fastApiKey", FAST_KEY_ACCOUNT),
    ("/deepseek/apiKey", "deepseek_mode_api_key"),
    ("/custom/apiKey", "custom_mode_api_key"),
    ("/local/apiKey", "local_mode_api_key"),
];
pub(super) const MODEL_PROFILE_ACCOUNT_PREFIX: &str = "model_profile_api_key:";

pub(super) fn model_profile_id(profile: &serde_json::Value) -> Option<&str> {
    profile
        .get("id")
        .and_then(|id| id.as_str())
        .map(str::trim)
        .filter(|id| !id.is_empty())
}

/// Older settings have the same positional fallback in the UI. Reserve all
/// existing IDs first so malformed profiles never share a vault account.
pub(super) fn normalize_model_profile_ids(value: &mut serde_json::Value) {
    let Some(profiles) = value
        .get_mut("modelProfiles")
        .and_then(|v| v.as_array_mut())
    else {
        return;
    };
    let mut reserved: HashSet<String> = profiles
        .iter()
        .filter_map(model_profile_id)
        .map(str::to_owned)
        .collect();
    let mut seen = HashSet::new();
    for (index, profile) in profiles.iter_mut().enumerate() {
        let Some(object) = profile.as_object_mut() else {
            continue;
        };
        let existing = object
            .get("id")
            .and_then(|id| id.as_str())
            .map(str::trim)
            .filter(|id| !id.is_empty());
        let id = match existing {
            Some(id) if seen.insert(id.to_string()) => id.to_string(),
            _ => {
                let base = format!("profile-{}", index + 1);
                let mut id = base.clone();
                let mut suffix = 2;
                while !reserved.insert(id.clone()) {
                    id = format!("{base}-{suffix}");
                    suffix += 1;
                }
                id
            }
        };
        object.insert("id".to_string(), serde_json::Value::String(id));
    }
}

pub(super) fn settings_secret_fields(value: &serde_json::Value) -> Vec<(String, String)> {
    let mut fields: Vec<_> = SECRET_FIELDS
        .iter()
        .map(|(path, account)| (path.to_string(), account.to_string()))
        .collect();
    let Some(profiles) = value.get("modelProfiles").and_then(|v| v.as_array()) else {
        return fields;
    };
    for (index, profile) in profiles.iter().enumerate() {
        if let Some(id) = model_profile_id(profile) {
            fields.push((
                format!("/modelProfiles/{index}/apiKey"),
                format!("{MODEL_PROFILE_ACCOUNT_PREFIX}{id}"),
            ));
        }
    }
    fields
}

pub(super) fn inject_settings_secrets(
    secrets: &dyn SecretStorage,
    fallback: Option<&dyn SecretStorage>,
    value: &mut serde_json::Value,
) {
    for (path, account) in settings_secret_fields(value) {
        let (parent, key) = path.rsplit_once('/').expect("known credential field");
        let Some(object) = value
            .pointer_mut(parent)
            .and_then(|item| item.as_object_mut())
        else {
            continue;
        };
        if object.get(key).is_some_and(|item| item.is_null()) {
            object.insert(key.to_string(), serde_json::Value::String(String::new()));
            continue;
        }
        if object
            .get(key)
            .and_then(|item| item.as_str())
            .is_some_and(|value| !value.trim().is_empty())
        {
            continue;
        }
        let secret = secrets
            .get_secret(&account)
            .or_else(|| fallback.and_then(|storage| storage.get_secret(&account)))
            .unwrap_or_default();
        object.insert(key.to_string(), serde_json::Value::String(secret));
    }
}
