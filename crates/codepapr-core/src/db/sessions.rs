//! Session metadata, archive transitions and permanent deletion.

use super::{
    legacy_project, open_project_db, restore_history, session_cleanup, unix_millis,
    SESSION_HISTORY_CONFLICT,
};
use rusqlite::{params, Connection, TransactionBehavior};
use serde::Serialize;

/// Legacy db/saveSession is an explicit upsert, including recreation after deletion.
/// The desktop uses update_session for edits to an existing session.
pub fn save_session(workspace_path: String, session_json: String) -> Result<(), String> {
    let parsed: serde_json::Value =
        serde_json::from_str(&session_json).map_err(|err| format!("会话 JSON 不合法: {err}"))?;
    let id = parsed.get("id").and_then(|v| v.as_str()).unwrap_or("");
    if id.is_empty() {
        return Err("会话 ID 不能为空".to_string());
    }
    let conn = open_session_db(&workspace_path)?;
    write_session_metadata(&conn, id, &parsed)
}

pub fn update_session(workspace_path: String, session_json: String) -> Result<(), String> {
    let parsed: serde_json::Value =
        serde_json::from_str(&session_json).map_err(|err| format!("会话 JSON 不合法: {err}"))?;
    let id = parsed.get("id").and_then(serde_json::Value::as_str).filter(|id| !id.is_empty())
        .ok_or("会话 ID 不能为空")?;
    let (conn, ..) = open_project_db(&workspace_path)?;
    update_session_metadata(&conn, id, &parsed)
}

pub(super) fn session_metadata(parsed: &serde_json::Value) -> (&str, &str, &str, i64, i64) {
    let name = parsed.get("name").and_then(|v| v.as_str()).unwrap_or("");
    let provider = parsed
        .get("provider")
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let model = parsed.get("model").and_then(|v| v.as_str()).unwrap_or("");
    let created_at = parsed
        .get("createdAt")
        .and_then(|v| v.as_i64())
        .unwrap_or(0);
    let updated_at = parsed
        .get("updatedAt")
        .and_then(|v| v.as_i64())
        .unwrap_or(created_at);
    (name, provider, model, created_at, updated_at)
}

pub(super) fn write_session_metadata(conn: &Connection, id: &str, parsed: &serde_json::Value) -> Result<(), String> {
    let (name, provider, model, created_at, updated_at) = session_metadata(parsed);
    conn.execute(
        "INSERT INTO sessions (id, name, provider, model, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           provider = excluded.provider,
           model = excluded.model,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at",
        params![id, name, provider, model, created_at, updated_at],
    )
    .map_err(|err| format!("保存会话失败: {err}"))?;

    Ok(())
}

pub(super) fn update_session_metadata(conn: &Connection, id: &str, parsed: &serde_json::Value) -> Result<(), String> {
    let (name, provider, model, created_at, updated_at) = session_metadata(parsed);
    let updated = conn.execute(
        "UPDATE sessions SET name = ?1, provider = ?2, model = ?3,
             updated_at = MAX(COALESCE(updated_at, created_at), ?4)
         WHERE id = ?5 AND created_at = ?6 AND archived_at IS NULL",
        params![name, provider, model, updated_at, id, created_at],
    ).map_err(|err| format!("更新会话失败: {err}"))?;
    if updated != 1 {
        return Err(SESSION_HISTORY_CONFLICT.into());
    }
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListResult {
    pub(crate) sessions_json: String,
    pub(crate) normalized: bool,
}

fn session_row_to_json(row: &rusqlite::Row<'_>) -> rusqlite::Result<serde_json::Value> {
    let created_at: i64 = row.get(4)?;
    let updated_at: Option<i64> = row.get(5)?;
    let archived_at: Option<i64> = row.get(6)?;
    let mut obj = serde_json::Map::new();
    obj.insert("id".into(), serde_json::Value::String(row.get(0)?));
    obj.insert("name".into(), serde_json::Value::String(row.get(1)?));
    obj.insert("provider".into(), serde_json::Value::String(row.get(2)?));
    obj.insert("model".into(), serde_json::Value::String(row.get(3)?));
    obj.insert("createdAt".into(), serde_json::json!(created_at));
    obj.insert(
        "updatedAt".into(),
        serde_json::json!(updated_at.unwrap_or(created_at)),
    );
    obj.insert("activeCharacterId".into(), serde_json::json!(row.get::<_, Option<String>>(7)?));
    if let Some(ts) = archived_at {
        obj.insert("archivedAt".into(), serde_json::json!(ts));
        obj.insert("archivedRevision".into(), serde_json::json!(row.get::<_, String>(8)?));
    }
    Ok(serde_json::Value::Object(obj))
}

pub(super) fn query_sessions(conn: &Connection, archived: bool) -> Result<Vec<serde_json::Value>, String> {
    let sql = if archived {
        "SELECT id, name, provider, model, created_at, updated_at, archived_at, active_character_id, history_revision FROM sessions
         WHERE archived_at IS NOT NULL
         ORDER BY archived_at DESC, COALESCE(updated_at, created_at) DESC, id ASC"
    } else {
        "SELECT id, name, provider, model, created_at, updated_at, archived_at, active_character_id FROM sessions
         WHERE archived_at IS NULL
         ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id ASC"
    };
    let mut stmt = conn
        .prepare(sql)
        .map_err(|err| format!("查询会话失败: {err}"))?;
    let sessions: Vec<serde_json::Value> = stmt
        .query_map([], session_row_to_json)
        .map_err(|err| format!("读取会话列表失败: {err}"))?
        .collect::<Result<_, _>>()
        .map_err(|err| format!("解析会话列表失败: {err}"))?;
    Ok(sessions)
}

/// A CLI can resume or create a session before the desktop ever lists the
/// workspace. The first normalized row must not hide an older JSON snapshot.
pub(super) fn open_session_db(workspace_path: &str) -> Result<Connection, String> {
    let (conn, workspace, _) = open_project_db(workspace_path)?;
    legacy_project::prepare(&conn, &workspace)?;
    Ok(conn)
}

pub fn load_sessions(workspace_path: String) -> Result<SessionListResult, String> {
    let conn = open_session_db(&workspace_path)?;
    let sessions = query_sessions(&conn, false)?;
    Ok(SessionListResult {
        normalized: true,
        sessions_json: serde_json::to_string(&sessions)
            .map_err(|err| format!("序列化会话列表失败: {err}"))?,
    })
}

pub fn load_archived_sessions(workspace_path: String) -> Result<SessionListResult, String> {
    let conn = open_session_db(&workspace_path)?;
    let sessions = query_sessions(&conn, true)?;
    Ok(SessionListResult {
        normalized: false,
        sessions_json: serde_json::to_string(&sessions)
            .map_err(|err| format!("序列化归档会话列表失败: {err}"))?,
    })
}

pub fn archive_session(workspace_path: String, session_id: String) -> Result<(), String> {
    let conn = open_session_db(&workspace_path)?;
    let matched = conn.execute(
        "UPDATE sessions SET archived_at = COALESCE(archived_at, ?1) WHERE id = ?2",
        params![unix_millis()?, session_id],
    )
    .map_err(|err| format!("归档会话失败: {err}"))?;
    if matched == 0 {
        return Err("session-not-found".into());
    }
    Ok(())
}

pub fn restore_session(workspace_path: String, session_id: String) -> Result<(), String> {
    let (conn, ..) = open_project_db(&workspace_path)?;
    let restored = conn.execute(
        "UPDATE sessions SET archived_at = NULL, updated_at = ?1 WHERE id = ?2",
        params![unix_millis()?, session_id],
    )
    .map_err(|err| format!("恢复会话失败: {err}"))?;
    if restored == 0 {
        return Err("session-not-found".into());
    }
    Ok(())
}

pub fn delete_session(workspace_path: String, session_id: String) -> Result<(), String> {
    let (mut conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开启事务失败: {err}"))?;
    restore_history::forget_session(&tx, &session_id, None)?;
    tx.execute("DELETE FROM sessions WHERE id = ?1", params![session_id])
        .map_err(|err| format!("删除会话失败: {err}"))?;
    session_cleanup::erase(&tx, &session_id, session_cleanup::Erase::Session)?;
    tx.commit()
        .map_err(|err| format!("提交删除会话事务失败: {err}"))?;
    session_cleanup::finish(&conn);
    Ok(())
}

pub(super) fn clear_session_context(tx: &Connection, session_id: &str) -> Result<(), String> {
    // surface/compaction 表按 ADR-002 不对 sessions 建外键，需手动清理。
    tx.execute(
        "DELETE FROM context_surface_nodes WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(|err| format!("清理会话 surface 节点失败: {err}"))?;
    tx.execute(
        "DELETE FROM context_surfaces WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(|err| format!("清理会话 surface 失败: {err}"))?;
    tx.execute(
        "DELETE FROM context_compactions WHERE session_id = ?1",
        params![session_id],
    )
    .map_err(|err| format!("清理会话压缩记录失败: {err}"))?;
    Ok(())
}
