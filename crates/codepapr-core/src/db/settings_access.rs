use super::{
    app_db_path, app_settings_db_lock, inject_settings_secrets, load_app_settings_at,
    normalize_model_profile_ids, open_app_db_at, save_app_settings_checked_at,
    settings_secret_fields, AppSettingsResult, SecretStorage, APP_SETTINGS_KEY,
    SETTINGS_VAULT_PENDING_KEY,
};
use crate::settings_vault::SettingsSecrets;
use rusqlite::{Connection, OptionalExtension};
use serde_json::Value;
use std::path::Path;

/// The fast path may never acknowledge an actual credential write.
struct EmptyVault;

impl SecretStorage for EmptyVault {
    fn get_secret(&self, _: &str) -> Option<String> {
        None
    }

    fn set_secret(&self, _: &str, _: &str) -> Result<(), String> {
        self.save()
    }

    fn save(&self) -> Result<(), String> {
        Err("保存密钥必须先打开密钥库".into())
    }
}

pub fn load_app_settings_from_vault(
    fallback: Option<&dyn SecretStorage>,
) -> Result<AppSettingsResult, String> {
    load_at(&app_db_path()?, &SettingsSecrets::directory()?, fallback)
}

pub(super) fn revision(conn: &Connection) -> Result<i64, String> {
    conn.query_row(
        "SELECT updated_at FROM settings WHERE key = ?1",
        [APP_SETTINGS_KEY],
        |row| row.get(0),
    )
    .optional()
    .map(|value| value.unwrap_or(0))
    .map_err(|err| format!("读取应用配置版本失败: {err}"))
}

pub(super) fn check_revision(expected: &str, actual: i64) -> Result<(), String> {
    if actual.to_string() != expected {
        return Err("settings-revision-conflict: 设置已在其他窗口更改，请重新加载后再保存".into());
    }
    Ok(())
}

fn stored_settings(db_path: &Path) -> Result<(Option<String>, bool, i64), String> {
    // Read both values in one SQLite snapshot. A pending publication always
    // goes through the original recovery path, even on first use.
    open_app_db_at(db_path)?
        .query_row(
            "SELECT (SELECT value FROM settings WHERE key = ?1),
                    EXISTS(SELECT 1 FROM settings WHERE key = ?2),
                    COALESCE((SELECT updated_at FROM settings WHERE key = ?1), 0)",
            [APP_SETTINGS_KEY, SETTINGS_VAULT_PENDING_KEY],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .map_err(|err| format!("读取应用配置失败: {err}"))
}

fn check_text_fields(object: &Value, names: &[&str]) -> Result<(), String> {
    for &name in names {
        if object
            .get(name)
            .is_some_and(|field| !field.is_null() && !field.is_string())
        {
            return Err(format!("{name} 必须是字符串"));
        }
    }
    Ok(())
}

/// Missing and null fields are valid in older rows. A field of the wrong type
/// must not be silently normalized to a new role, account or endpoint.
fn validate_models(value: &Value) -> Result<(), String> {
    const ROUTE: &[&str] = &["apiMode", "apiFormat", "baseURL", "apiKey", "model"];
    check_text_fields(value, ROUTE)?;
    check_text_fields(
        value,
        &[
            "primaryProfileId",
            "fastProfileId",
            "mentorProfileId",
            "fastApiMode",
            "fastApiFormat",
            "fastApiKey",
            "fastBaseURL",
            "fastModel",
            "mentorApiMode",
            "mentorApiFormat",
            "mentorApiKey",
            "mentorBaseURL",
            "mentorModel",
        ],
    )?;
    for mode in ["deepseek", "custom", "local"] {
        if let Some(config) = value.get(mode).filter(|config| !config.is_null()) {
            if !config.is_object() {
                return Err(format!("{mode} 必须是对象"));
            }
            check_text_fields(config, &["apiKey", "baseURL", "model", "fastModel"])
                .map_err(|error| format!("{mode}.{error}"))?;
        }
    }
    let profiles = match value.get("modelProfiles") {
        None | Some(Value::Null) => return Ok(()),
        Some(Value::Array(profiles)) => profiles,
        _ => return Err("modelProfiles 必须是数组".into()),
    };
    for (index, profile) in profiles.iter().enumerate() {
        if !profile.is_object() {
            return Err(format!("modelProfiles[{index}] 必须是对象"));
        }
        check_text_fields(profile, &["id", "name"])
            .and_then(|_| check_text_fields(profile, ROUTE))
            .map_err(|error| format!("modelProfiles[{index}].{error}"))?;
    }
    Ok(())
}

/// Recent lists are edited in place, including for older clients. Validate
/// the document before any write but do not migrate profile IDs in that path.
pub(super) fn parse_unmigrated(json: &str) -> Result<Value, String> {
    let value: Value =
        serde_json::from_str(json).map_err(|err| format!("配置不是合法 JSON: {err}"))?;
    if !value.is_object() {
        return Err("配置 JSON 必须是对象".to_string());
    }
    validate_models(&value).map_err(|error| format!("settings-invalid: {error}"))?;
    Ok(value)
}

/// Validate saved settings and normalize legacy profile IDs without accessing
/// a database or vault. The CLI also uses this for older host responses.
pub fn parse(json: &str) -> Result<Value, String> {
    let mut value = parse_unmigrated(json)?;
    normalize_model_profile_ids(&mut value);
    Ok(value)
}

pub(super) fn read(conn: &Connection) -> Result<Option<Value>, String> {
    conn.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        [APP_SETTINGS_KEY],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|err| format!("读取应用配置失败: {err}"))?
    .as_deref()
    .map(parse)
    .transpose()
}

fn non_secret_settings(json: &str) -> Result<Option<Value>, String> {
    let value = parse(json)?;
    let contains_key = settings_secret_fields(&value).iter().any(|(path, _)| {
        value
            .pointer(path)
            .and_then(|field| field.as_str())
            .is_some_and(|key| !key.trim().is_empty())
    });
    Ok((!contains_key).then_some(value))
}

pub(super) fn save_checked_at(
    db_path: &Path,
    vault_dir: &Path,
    json: &str,
    expected_revision: Option<&str>,
) -> Result<AppSettingsResult, String> {
    if let Some(_lock) = SettingsSecrets::lock_if_empty(vault_dir)? {
        let _guard = app_settings_db_lock()
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let (prior, pending, revision) = stored_settings(db_path)?;
        // A stale first credential edit should not initialize an empty vault.
        // The authoritative check still runs under the SQLite writer lock.
        if !pending {
            if let Some(expected) = expected_revision {
                check_revision(expected, revision)?;
            }
        }
        let plain = |json: &str| non_secret_settings(json).map(|value| value.is_some());
        if !pending && prior.as_deref().map_or(Ok(true), plain)? && plain(json)? {
            // Use the normal validation and redaction transaction. Empty
            // credentials are explicit clears, including per-profile keys.
            return save_app_settings_checked_at(db_path, &EmptyVault, json, expected_revision);
        }
    }
    let vault = SettingsSecrets::open_for_save(vault_dir, db_path)?;
    let _guard = app_settings_db_lock()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    save_app_settings_checked_at(db_path, &vault, json, expected_revision)
}

pub(super) fn load_at(
    db_path: &Path,
    vault_dir: &Path,
    fallback: Option<&dyn SecretStorage>,
) -> Result<AppSettingsResult, String> {
    let (stored, pending, revision) = stored_settings(db_path)?;
    if !pending {
        let result = |settings_json| AppSettingsResult {
            settings_json,
            db_path: db_path.to_string_lossy().into_owned(),
            revision: revision.to_string(),
        };
        let Some(json) = stored else {
            return Ok(result(None));
        };
        if !SettingsSecrets::snapshot_exists(vault_dir)? {
            if let Some(mut value) = non_secret_settings(&json)? {
                inject_settings_secrets(&EmptyVault, fallback, &mut value);
                return Ok(result(Some(value.to_string())));
            }
        }
    }
    // Re-read under the normal vault -> DB lock order. Another process may
    // have committed a newer version since the initial read.
    let vault = SettingsSecrets::open_with_db(vault_dir, db_path)?;
    let _guard = app_settings_db_lock()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    load_app_settings_at(db_path, Some(&vault), fallback)
}

#[cfg(test)]
mod tests;
