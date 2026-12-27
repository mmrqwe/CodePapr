//! Character roster and activity documents in the shared application database.

use super::{
    character_voices, open_app_db, unix_millis, APP_CHARACTERS_KEY, CHARACTER_ACTIVITY_KEY,
    MAX_CHARACTERS_JSON_BYTES, MAX_CHARACTER_ACTIVITY_JSON_BYTES,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppCharactersResult {
    pub(crate) characters_json: Option<String>,
    pub(crate) db_path: String,
    pub(crate) revision: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterActivityResult {
    pub(super) activity_json: Option<String>,
    pub(super) revision: i64,
}

pub async fn load_app_characters() -> Result<AppCharactersResult, String> {
    crate::shared::run_blocking_workspace_task(|| {
        let (conn, db_path) = open_app_db()?;
        let (characters_json, revision) = read_app_characters(&conn)?;
        Ok(AppCharactersResult {
            characters_json,
            db_path: db_path.to_string_lossy().to_string(),
            revision,
        })
    })
    .await
}

pub(super) fn read_app_characters(conn: &Connection) -> Result<(Option<String>, i64), String> {
    let row = conn
        .query_row(
            "SELECT value, updated_at FROM settings WHERE key = ?1",
            [APP_CHARACTERS_KEY],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|err| format!("读取角色卡失败: {err}"))?;
    Ok(row.map_or((None, 0), |(characters_json, revision)| (Some(characters_json), revision)))
}

pub async fn save_app_characters(characters_json: String, expected_revision: i64) -> Result<AppCharactersResult, String> {
    crate::shared::run_blocking_workspace_task(move || {
        validate_app_characters(&characters_json)?;
        let (mut conn, db_path) = open_app_db()?;
        let revision = write_app_characters(&mut conn, &characters_json, expected_revision)?;
        Ok(AppCharactersResult {
            characters_json: Some(characters_json),
            db_path: db_path.to_string_lossy().to_string(),
            revision,
        })
    })
    .await
}

fn validate_app_characters(characters_json: &str) -> Result<(), String> {
    if characters_json.len() > MAX_CHARACTERS_JSON_BYTES {
        return Err(format!(
            "角色卡内容超过上限 {MAX_CHARACTERS_JSON_BYTES} bytes"
        ));
    }

    let value: serde_json::Value = serde_json::from_str(characters_json)
        .map_err(|err| format!("角色卡不是合法 JSON: {err}"))?;
    if !value.is_object() {
        return Err("角色卡 JSON 必须是对象".to_string());
    }
    Ok(())
}

pub(super) fn write_app_characters(conn: &mut Connection, characters_json: &str, expected_revision: i64) -> Result<i64, String> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开启角色卡写入事务失败: {err}"))?;
    let (previous, revision) = read_app_characters(&tx)?;
    if revision != expected_revision {
        return Err("character-library-conflict".into());
    }
    let now = unix_millis()?;
    let next_revision = now.max(revision.checked_add(1).ok_or("角色库版本已达上限")?);
    tx.execute(
        "INSERT INTO settings (key, value, data_type, updated_at)
         VALUES (?1, ?2, 'json', ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           data_type = excluded.data_type,
           updated_at = excluded.updated_at",
        params![APP_CHARACTERS_KEY, characters_json, next_revision],
    )
    .map_err(|err| format!("保存角色卡失败: {err}"))?;
    character_voices::record_removed_characters(&tx, previous.as_deref(), characters_json, now)?;
    tx.commit().map_err(|err| format!("提交角色卡写入失败: {err}"))?;
    Ok(next_revision)
}

pub async fn load_character_activity() -> Result<CharacterActivityResult, String> {
    crate::shared::run_blocking_workspace_task(|| {
        let (conn, _) = open_app_db()?;
        read_character_activity(&conn)
    })
    .await
}

pub(super) fn read_character_activity(conn: &Connection) -> Result<CharacterActivityResult, String> {
    let row = conn
        .query_row(
            "SELECT value, updated_at FROM settings WHERE key = ?1",
            [CHARACTER_ACTIVITY_KEY],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
        )
        .optional()
        .map_err(|err| format!("Could not load character activity: {err}"))?;
    Ok(match row {
        Some((activity_json, revision)) => CharacterActivityResult {
            activity_json: Some(activity_json),
            revision,
        },
        None => CharacterActivityResult { activity_json: None, revision: 0 },
    })
}

pub async fn save_character_activity(activity_json: String, expected_revision: i64) -> Result<i64, String> {
    crate::shared::run_blocking_workspace_task(move || {
        let (mut conn, _) = open_app_db()?;
        write_character_activity(&mut conn, &activity_json, expected_revision)
    })
    .await
}

pub(super) fn write_character_activity(conn: &mut Connection, activity_json: &str, expected_revision: i64) -> Result<i64, String> {
    if activity_json.len() > MAX_CHARACTER_ACTIVITY_JSON_BYTES {
        return Err("Character activity exceeds the storage limit".into());
    }
    if !serde_json::from_str::<serde_json::Value>(activity_json).is_ok_and(|value| value.is_object()) {
        return Err("Character activity must be a JSON object".into());
    }
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("Could not start character activity save: {err}"))?;
    let revision = tx
        .query_row(
            "SELECT updated_at FROM settings WHERE key = ?1",
            [CHARACTER_ACTIVITY_KEY],
            |row| row.get::<_, i64>(0),
        )
        .optional()
        .map_err(|err| format!("Could not read character activity revision: {err}"))?
        .unwrap_or(0);
    if revision != expected_revision {
        return Err("character-activity-conflict".into());
    }
    let next = unix_millis()?.max(revision.checked_add(1).ok_or("Character activity revision exhausted")?);
    tx.execute(
        "INSERT INTO settings (key, value, data_type, updated_at)
         VALUES (?1, ?2, 'json', ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
        params![CHARACTER_ACTIVITY_KEY, activity_json, next],
    )
    .map_err(|err| format!("Could not save character activity: {err}"))?;
    tx.commit().map_err(|err| format!("Could not commit character activity: {err}"))?;
    Ok(next)
}
