//! Revision-checked settings, vault publication and save progress observed on shutdown.

use super::settings_secrets::{model_profile_id, MODEL_PROFILE_ACCOUNT_PREFIX};
use super::{
    app_db_path, inject_settings_secrets, open_app_db_at, settings_access, settings_secret_fields,
    unix_millis, SecretStorage, APP_SETTINGS_KEY, MAX_SETTINGS_JSON_BYTES,
    SETTINGS_VAULT_PENDING_KEY,
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Serialize;
use std::collections::HashSet;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppSettingsResult {
    pub(crate) settings_json: Option<String>,
    pub(crate) db_path: String,
    pub(crate) revision: String,
}

pub(super) struct SecretChange {
    account: String,
    old: Option<String>,
    new: String,
}

/// Prepare a redacted document and its vault changes. During migration, an empty
/// field is already redacted. In an explicit save, an empty field clears a key.
pub(super) fn prepare_settings_secrets(
    secrets: &dyn SecretStorage,
    value: &mut serde_json::Value,
    migrate: bool,
) -> Vec<SecretChange> {
    let mut changes = Vec::new();
    for (path, account) in settings_secret_fields(value) {
        let Some(field) = value.pointer_mut(&path) else {
            continue;
        };
        let Some(key) = field.as_str().map(str::trim) else {
            continue;
        };
        if migrate && key.is_empty() {
            continue;
        }
        let old = secrets.get_secret(&account);
        if old.as_deref().unwrap_or_default() != key {
            changes.push(SecretChange {
                account,
                old,
                new: key.to_string(),
            });
        }
        // A null marks an explicit clear, so a legacy in-memory import cannot
        // bring the key back. Redacted credentials still use an empty string.
        *field = if key.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::Value::String(String::new())
        };
    }
    changes
}

pub(super) fn stage_settings_secrets(
    conn: &Connection,
    secrets: &dyn SecretStorage,
    changes: &[SecretChange],
) -> Result<(), String> {
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', ?2)",
        params![SETTINGS_VAULT_PENDING_KEY, unix_millis()?],
    )
    .map_err(|err| format!("记录密钥库提交状态失败: {err}"))?;
    for (index, change) in changes.iter().enumerate() {
        if let Err(error) = secrets.set_secret(&change.account, &change.new) {
            restore_settings_secrets(secrets, &changes[..index]);
            return Err(error);
        }
    }
    if let Err(error) = secrets.stage_settings() {
        restore_settings_secrets(secrets, changes);
        return Err(error);
    }
    Ok(())
}

fn release_pending_settings_vault(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "DELETE FROM settings WHERE key = ?1",
        params![SETTINGS_VAULT_PENDING_KEY],
    )
    .map_err(|err| format!("清除密钥库提交状态失败: {err}"))?;
    Ok(())
}

/// Called with the interprocess vault lock held. Only acknowledge a pending
/// publication once the selected snapshot has been loaded successfully.
pub(crate) fn with_settings_vault_recovery<T>(
    db_path: &Path,
    open: impl FnOnce(bool) -> Result<T, String>,
) -> Result<T, String> {
    let conn = open_app_db_at(db_path)?;
    let pending = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key = ?1)",
            params![SETTINGS_VAULT_PENDING_KEY],
            |row| row.get::<_, bool>(0),
        )
        .map_err(|err| format!("读取密钥库提交状态失败: {err}"))?;
    if !pending {
        drop(conn);
        return open(false);
    }
    let vault = open(true)?;
    release_pending_settings_vault(&conn)?;
    Ok(vault)
}

fn restore_settings_secrets(secrets: &dyn SecretStorage, changes: &[SecretChange]) {
    for change in changes {
        let _ = secrets.set_secret(&change.account, change.old.as_deref().unwrap_or_default());
    }
}

pub(super) fn write_app_settings(conn: &Connection, json: &str) -> Result<i64, String> {
    // The same clock tick (or a clock adjustment) must never reuse a version.
    // No credential material participates in the revision.
    conn.query_row(
        "INSERT INTO settings (key, value, data_type, updated_at)
         VALUES (?1, ?2, 'json', ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           data_type = excluded.data_type,
           updated_at = MAX(settings.updated_at + 1, excluded.updated_at)
         RETURNING updated_at",
        params![APP_SETTINGS_KEY, json, unix_millis()?],
        |row| row.get(0),
    )
    .map_err(|err| format!("保存应用配置失败: {err}"))
}

pub fn load_app_settings(
    secrets: Option<&dyn SecretStorage>,
    fallback: Option<&dyn SecretStorage>,
) -> Result<AppSettingsResult, String> {
    let _guard = app_settings_db_lock()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    load_app_settings_at(&app_db_path()?, secrets, fallback)
}

pub(super) fn load_app_settings_at(
    db_path: &Path,
    secrets: Option<&dyn SecretStorage>,
    fallback: Option<&dyn SecretStorage>,
) -> Result<AppSettingsResult, String> {
    let mut conn = open_app_db_at(db_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("读取应用配置失败: {err}"))?;
    let mut revision = settings_access::revision(&tx)?;
    let final_json = match settings_access::read(&tx)? {
        Some(mut value) => {
            if let Some(s) = secrets {
                if s.is_durable() {
                    let mut redacted = value.clone();
                    let changes = prepare_settings_secrets(s, &mut redacted, true);
                    if redacted != value {
                        let stripped = serde_json::to_string(&redacted)
                            .map_err(|err| format!("序列化配置失败: {err}"))?;
                        // The prepared snapshot and transaction marker allow the
                        // next process to complete publication after an interruption.
                        if let Ok(next) = write_app_settings(&tx, &stripped) {
                            if stage_settings_secrets(&tx, s, &changes).is_ok() && tx.commit().is_ok() {
                                revision = next;
                                s.publish_settings()?;
                                release_pending_settings_vault(&conn)?;
                                let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE);");
                            }
                        }
                    }
                }
                inject_settings_secrets(s, fallback, &mut value);
            }

            Some(serde_json::to_string(&value).map_err(|err| format!("序列化配置失败: {err}"))?)
        }
        None => None,
    };

    Ok(AppSettingsResult {
        settings_json: final_json,
        db_path: db_path.to_string_lossy().to_string(),
        revision: revision.to_string(),
    })
}

pub async fn save_app_settings(settings_json: String) -> Result<AppSettingsResult, String> {
    save_app_settings_checked(settings_json, None).await
}

pub async fn save_app_settings_checked(
    settings_json: String,
    expected_revision: Option<String>,
) -> Result<AppSettingsResult, String> {
    if settings_json.len() > MAX_SETTINGS_JSON_BYTES {
        return Err(format!("配置内容超过上限 {MAX_SETTINGS_JSON_BYTES} bytes"));
    }
    // 入口处先记账「收到一次保存请求」：退出流程据此探测前端是否已发起保存，
    // 没有保存请求时跳过完成等待直接退出。
    SETTINGS_SAVE_REQUESTS.fetch_add(1, Ordering::SeqCst);

    let result = tokio::task::spawn_blocking(move || {
        settings_access::save_checked_at(
            &app_db_path()?,
            &crate::settings_vault::SettingsSecrets::directory()?,
            &settings_json,
            expected_revision.as_deref(),
        )
    })
    .await;
    // 无论成败都推进纪元：退出流程据此判断"已处理完毕"，无需继续等待。
    SETTINGS_SAVE_EPOCH.fetch_add(1, Ordering::SeqCst);
    result.map_err(|err| format!("保存设置任务失败: {err}"))?
}

#[cfg(test)]
pub(super) fn save_app_settings_at(
    db_path: &Path,
    secrets: &dyn SecretStorage,
    settings_json: &str,
) -> Result<AppSettingsResult, String> {
    save_app_settings_checked_at(db_path, secrets, settings_json, None)
}

pub(super) fn save_app_settings_checked_at(
    db_path: &Path,
    secrets: &dyn SecretStorage,
    settings_json: &str,
    expected_revision: Option<&str>,
) -> Result<AppSettingsResult, String> {
    let mut value = settings_access::parse(settings_json)?;
    let mut conn = open_app_db_at(db_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("保存应用配置失败: {err}"))?;
    // 先在写事务内确认旧配置可读，防止默认设置覆盖损坏的原件。
    let prior = settings_access::read(&tx)?;
    if let Some(expected) = expected_revision {
        settings_access::check_revision(expected, settings_access::revision(&tx)?)?;
        // Recent projects have their own atomic operations. A full settings
        // draft must not resurrect removed projects or undo a concurrent pin.
        if let Some(recent) = prior.as_ref().and_then(|row| row.get("recentWorkspaces")) {
            value["recentWorkspaces"] = recent.clone();
        } else if let Some(object) = value.as_object_mut() {
            object.remove("recentWorkspaces");
        }
    }
    let mut changes = prepare_settings_secrets(secrets, &mut value, false);
    if let Some(profiles) = value.get("modelProfiles").and_then(|item| item.as_array()) {
        if let Some(prior) = prior {
            let incoming_ids: HashSet<_> = profiles.iter().filter_map(model_profile_id).collect();
            for (_, account) in settings_secret_fields(&prior) {
                let Some(id) = account.strip_prefix(MODEL_PROFILE_ACCOUNT_PREFIX) else {
                    continue;
                };
                if !incoming_ids.contains(id) {
                    if let Some(old) = secrets.get_secret(&account) {
                        changes.push(SecretChange {
                            account,
                            old: Some(old),
                            new: String::new(),
                        });
                    }
                }
            }
        }
    }
    let persisted_json =
        serde_json::to_string(&value).map_err(|err| format!("序列化配置失败: {err}"))?;
    let revision = write_app_settings(&tx, &persisted_json)?;
    if !changes.is_empty() {
        stage_settings_secrets(&tx, secrets, &changes)
            .map_err(|err| format!("保存密钥库失败: {err}"))?;
    }
    if let Err(error) = tx.commit() {
        restore_settings_secrets(secrets, &changes);
        return Err(format!("保存应用配置失败: {error}"));
    }
    if !changes.is_empty() {
        secrets.publish_settings()?;
        release_pending_settings_vault(&conn)?;
    }
    Ok(AppSettingsResult {
        settings_json: Some(persisted_json),
        db_path: db_path.to_string_lossy().to_string(),
        revision: revision.to_string(),
    })
}

// ui.settings 的读-改-写互斥：note_recent_workspace 与 load/save_app_settings
// 并发时可能交错覆盖（一方读到旧 JSON 后回写，丢掉另一方刚写的内容）。
static APP_SETTINGS_DB_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(super) fn app_settings_db_lock() -> &'static Mutex<()> {
    APP_SETTINGS_DB_LOCK.get_or_init(|| Mutex::new(()))
}

// 设置保存完成纪元：每次 save_app_settings 处理完毕 +1。退出流程在
// CloseRequested 中等待该值推进，确保最后时刻的 fire-and-forget 保存
// （含前端收到退出信号后重发的保存）在进程终止前真正落库。
static SETTINGS_SAVE_EPOCH: AtomicU64 = AtomicU64::new(0);

// 设置保存请求计数：每次 save_app_settings 被调用（入口）+1。退出流程先用它
// 探测「前端 flush 是否真的发起了保存」——没有保存请求时无需等待完成纪元，
// 直接退出（旧实现对每次退出都无条件忙等满 2 秒）。
static SETTINGS_SAVE_REQUESTS: AtomicU64 = AtomicU64::new(0);

pub fn settings_save_epoch() -> u64 {
    SETTINGS_SAVE_EPOCH.load(Ordering::SeqCst)
}

pub fn settings_save_requests() -> u64 {
    SETTINGS_SAVE_REQUESTS.load(Ordering::SeqCst)
}

/// 有界等待设置保存纪元推进（退出前 flush 用）。返回 true 表示 epoch 已推进
/// （一次保存已处理完毕），false 表示超时（前端不可用/无保存发生）。
pub fn wait_for_settings_save_epoch(epoch_before: u64, timeout: Duration) -> bool {
    wait_for_epoch(&SETTINGS_SAVE_EPOCH, epoch_before, timeout)
}

/// 有界等待「出现新的保存请求」（退出前探测用）。返回 true 表示前端已发起
/// 保存调用，随后才值得等待其完成；false 表示探测窗口内无保存，可立即退出。
pub fn wait_for_settings_save_requests(requests_before: u64, timeout: Duration) -> bool {
    wait_for_epoch(&SETTINGS_SAVE_REQUESTS, requests_before, timeout)
}

pub(super) fn wait_for_epoch(epoch: &AtomicU64, epoch_before: u64, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while epoch.load(Ordering::SeqCst) == epoch_before {
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    true
}
