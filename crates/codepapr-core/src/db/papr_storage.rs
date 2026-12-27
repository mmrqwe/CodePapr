//! App directory resolution, per-app storage and transactional inbox updates.

use super::{
    connection, unix_millis, APP_DATA_DIR, PAPR_APP_DB_FILE, PAPR_INBOX_DEFAULT_CAP,
    PROJECT_STORAGE_DIR,
};
use crate::shared::{canonical_workspace, home_dir};
use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};

// ── Papr per-app DB helpers ─────────────────────────────────────────

pub fn global_apps_dir() -> Result<PathBuf, String> {
    Ok(home_dir()?.join(APP_DATA_DIR).join("apps"))
}

fn is_real_workspace(workspace_path: &str) -> bool {
    !workspace_path.is_empty() && workspace_path != "__global__"
}

fn workspace_apps_dir(workspace: &Path, app_id: &str) -> PathBuf {
    workspace.join(PROJECT_STORAGE_DIR).join("apps").join(app_id)
}

fn app_dir_has_manifest(dir: &Path) -> Result<bool, String> {
    let manifest = dir.join("manifest.json");
    match fs::metadata(&manifest) {
        Ok(meta) if meta.is_file() => Ok(true),
        Ok(_) => Err(format!("应用清单不是文件: {}", manifest.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("无法检查应用清单 {}: {err}", manifest.display())),
    }
}

pub(super) fn is_valid_papr_app_id(app_id: &str) -> bool {
    !app_id.is_empty() && !app_id.contains("..") && !app_id.contains('/') && !app_id.contains('\\')
}

/// Resolve the on-disk app directory.
///
/// Workspace install wins only when it has `manifest.json`. A leftover folder
/// that only contains `db.sqlite` (created by a previous bug) must not shadow
/// `~/.codepapr/apps/<id>/`. If neither side has a manifest yet, new data
/// falls back to the workspace app dir.
pub fn resolve_app_dir(workspace_path: &str, app_id: &str) -> Result<PathBuf, String> {
    if !is_valid_papr_app_id(app_id) {
        return Err(format!("非法的 appId: {app_id}"));
    }
    if !is_real_workspace(workspace_path) {
        return Ok(global_apps_dir()?.join(app_id));
    }

    // A missing or inaccessible project must not redirect a queued save,
    // backend launch or uninstall to the global app with the same id.
    let workspace = canonical_workspace(workspace_path)?;
    let local = workspace_apps_dir(&workspace, app_id);
    if app_dir_has_manifest(&local)? {
        return Ok(local);
    }
    let global = global_apps_dir()?.join(app_id);
    if app_dir_has_manifest(&global)? {
        Ok(global)
    } else {
        Ok(local)
    }
}

/// Opens (and initializes) the per-app papr database next to the resolved app.
pub(super) fn open_papr_app_db(workspace_path: &str, app_id: &str) -> Result<(Connection, PathBuf), String> {
    let app_dir = resolve_app_dir(workspace_path, app_id)?;
    open_papr_app_db_at(&app_dir)
}

pub(super) fn open_papr_app_db_at(app_dir: &Path) -> Result<(Connection, PathBuf), String> {
    fs::create_dir_all(app_dir)
        .map_err(|err| format!("创建 app 目录 {} 失败: {err}", app_dir.display()))?;
    let db_path = app_dir.join(PAPR_APP_DB_FILE);
    let conn = Connection::open(&db_path)
        .map_err(|err| format!("打开 app 数据库 {} 失败: {err}", db_path.display()))?;
    connection::enable_wal(&conn)?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS app_storage (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL,
           updated_at INTEGER NOT NULL
         );",
    )
    .map_err(|err| format!("初始化 app 存储表失败: {err}"))?;
    Ok((conn, db_path))
}

// ── Papr App Storage ─────────────────────────────────────────────────

pub fn papr_storage_get(
    workspace_path: &str,
    app_id: &str,
    key: &str,
) -> Result<Option<String>, String> {
    let (conn, ..) = open_papr_app_db(workspace_path, app_id)?;
    conn.query_row(
        "SELECT value FROM app_storage WHERE key = ?1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|err| format!("读取 app_storage 失败: {err}"))
}

pub fn papr_storage_set(
    workspace_path: &str,
    app_id: &str,
    key: &str,
    value: &str,
) -> Result<(), String> {
    let (conn, ..) = open_papr_app_db(workspace_path, app_id)?;
    conn.execute(
        "INSERT INTO app_storage (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        params![key, value, unix_millis()?],
    )
    .map_err(|err| format!("保存 app_storage 失败: {err}"))?;
    Ok(())
}

pub fn papr_storage_delete(
    workspace_path: &str,
    app_id: &str,
    key: &str,
) -> Result<(), String> {
    let (conn, ..) = open_papr_app_db(workspace_path, app_id)?;
    conn.execute("DELETE FROM app_storage WHERE key = ?1", params![key])
        .map_err(|err| format!("删除 app_storage 失败: {err}"))?;
    Ok(())
}

pub fn papr_storage_keys(workspace_path: &str, app_id: &str) -> Result<Vec<String>, String> {
    let (conn, ..) = open_papr_app_db(workspace_path, app_id)?;
    let mut stmt = conn
        .prepare("SELECT key FROM app_storage ORDER BY key")
        .map_err(|err| format!("查询 app_storage keys 失败: {err}"))?;
    let keys: Vec<String> = stmt
        .query_map([], |row| row.get::<_, String>(0))
        .map_err(|err| format!("读取 app_storage keys 失败: {err}"))?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|err| format!("读取 app_storage keys 失败: {err}"))?;
    Ok(keys)
}

// ── Papr App Inbox（app_publish）─────────────────────────────────────

fn inbox_workspace_id(workspace_path: &str) -> String {
    // 与前端 normalizeWorkspaceId / papr.app.info().workspaceId 同一规则：
    // 用打开的工作区路径作身份，不去 canonicalize（避免 /tmp vs /private/tmp 对不上）。
    workspace_path
        .trim()
        .trim_end_matches(['/', '\\'])
        .to_string()
}

/// 向 app 的 inbox 频道原子追加一条事件，key = `inbox:<channel>`。
///
/// 存储为 JSON 数组 `[{seq, ts, payload, workspaceId}, ...]`，只保留最近 `cap` 条；
/// seq 在锁内取「现有最大 seq + 1」分配，单调无冲突。返回 (seq, ts)。
/// `workspaceId` 标记事件所属项目，供看板等按记录过滤（数据仍与插件同目录）。
///
/// BEGIN IMMEDIATE 在读取前就持有该应用的写锁。不同应用各用独立的 SQLite 文件。
pub fn papr_inbox_append(
    workspace_path: &str,
    app_id: &str,
    channel: &str,
    payload_json: &str,
    cap: Option<usize>,
) -> Result<(u64, i64), String> {
    if channel.is_empty() || channel.len() > 64 {
        return Err("inbox channel 长度必须在 1-64 之间".to_string());
    }
    let key = format!("inbox:{channel}");
    let cap = cap.unwrap_or(PAPR_INBOX_DEFAULT_CAP).max(1);
    let payload: serde_json::Value = serde_json::from_str(payload_json)
        .map_err(|err| format!("payload 不是合法 JSON: {err}"))?;

    let (mut conn, ..) = open_papr_app_db(workspace_path, app_id)?;
    let tx = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|err| format!("开启 inbox 事务失败: {err}"))?;

    let current = tx
        .query_row(
            "SELECT value FROM app_storage WHERE key = ?1",
            params![key],
            |row| row.get::<_, String>(0),
        )
        .optional()
        .map_err(|err| format!("读取 inbox 失败: {err}"))?;

    // 损坏/非数组值按空列表自愈，避免坏数据把频道永久卡死。
    let mut events: Vec<serde_json::Value> =
        current.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();

    let seq = events
        .iter()
        .rev()
        .find_map(|event| event.get("seq").and_then(|value| value.as_u64()))
        .map_or(1, |last| last + 1);
    let ts = unix_millis()?;
    let workspace_id = inbox_workspace_id(workspace_path);
    events.push(serde_json::json!({
        "seq": seq,
        "ts": ts,
        "payload": payload,
        "workspaceId": workspace_id,
    }));
    if events.len() > cap {
        let overflow = events.len() - cap;
        events.drain(0..overflow);
    }

    let serialized =
        serde_json::to_string(&events).map_err(|err| format!("序列化 inbox 失败: {err}"))?;
    tx.execute(
        "INSERT INTO app_storage (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        params![key, serialized, ts],
    )
    .map_err(|err| format!("写入 inbox 失败: {err}"))?;
    tx.commit().map_err(|err| format!("提交 inbox 事务失败: {err}"))?;
    Ok((seq, ts))
}
