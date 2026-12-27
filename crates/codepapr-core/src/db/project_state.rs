//! Compatibility snapshots and post-commit cleanup of project state.

use super::{legacy_project, open_project_db, session_cleanup, unix_millis, PROJECT_STATE_KEY};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use std::time::Duration;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectStateResult {
    pub(crate) state_json: Option<String>,
    pub(crate) db_path: String,
}

pub(super) fn validate_project_state_json(state_json: &str) -> Result<serde_json::Value, String> {
    let value: serde_json::Value =
        serde_json::from_str(state_json).map_err(|err| format!("项目状态不是合法 JSON: {err}"))?;
    if !value.is_object() {
        return Err("项目状态 JSON 必须是对象".to_string());
    }

    Ok(value)
}

pub(super) fn read_project_state_value(conn: &Connection) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM project_state WHERE key = ?1",
        params![PROJECT_STATE_KEY],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|err| format!("读取项目状态失败: {err}"))
}

pub(super) fn write_project_state_value(conn: &Connection, state_json: &str) -> Result<(), String> {
    conn.execute(
        "INSERT INTO project_state (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        params![PROJECT_STATE_KEY, state_json, unix_millis()?],
    )
    .map_err(|err| format!("保存项目状态失败: {err}"))?;

    Ok(())
}

pub(super) fn purge_project_state_deleted_content(conn: &Connection) -> Result<(), String> {
    const PENDING: &str = "project-purge-pending: 项目状态已保存，已删除内容尚未清理完成";
    // SQLite reports a blocked checkpoint in the first result column.
    // execute_batch discards it, leaving the old pages in the WAL unnoticed.
    let truncate_wal = || {
        let busy: bool = conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
            .map_err(|err| format!("{PENDING}: {err}"))?;
        if busy {
            return Err(format!("{PENDING}，请关闭其他使用此项目的窗口后重试"));
        }
        Ok(())
    };
    truncate_wal()?;
    conn.execute_batch("VACUUM;").map_err(|err| format!("{PENDING}: {err}"))?;
    truncate_wal()
}

fn read_project_state_value_len(conn: &Connection) -> Result<Option<usize>, String> {
    conn.query_row(
        "SELECT length(CAST(value AS BLOB)) FROM project_state WHERE key = ?1",
        params![PROJECT_STATE_KEY],
        |row| row.get::<_, i64>(0),
    )
    .optional()
    .map(|value| value.and_then(|length| usize::try_from(length).ok()))
    .map_err(|err| format!("读取项目状态大小失败: {err}"))
}

pub(super) fn should_compact_project_state(old_len: Option<usize>, new_len: usize) -> bool {
    let Some(old_len) = old_len else {
        return false;
    };

    old_len > new_len.saturating_add(64 * 1024) || old_len > new_len.saturating_mul(2)
}

pub fn load_project_state(workspace_path: String) -> Result<ProjectStateResult, String> {
    let (conn, workspace, db_path) = open_project_db(&workspace_path)?;
    let state_json = legacy_project::load_or_import(&conn, &workspace)?;

    Ok(ProjectStateResult {
        state_json,
        db_path: db_path.to_string_lossy().to_string(),
    })
}

pub fn save_project_state(
    workspace_path: String,
    state_json: String,
    purge_deleted_content: Option<bool>,
) -> Result<ProjectStateResult, String> {
    let mut parsed = validate_project_state_json(&state_json)?;
    let (mut conn, _, db_path) = open_project_db(&workspace_path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开启项目状态事务失败: {err}"))?;
    let old_len = read_project_state_value_len(&tx)?;
    let state_json = if session_cleanup::filter_snapshot(&tx, &mut parsed)? {
        parsed.to_string()
    } else {
        state_json
    };
    write_project_state_value(&tx, &state_json)?;
    tx.commit().map_err(|err| format!("提交项目状态失败: {err}"))?;
    if purge_deleted_content.unwrap_or(false) {
        purge_project_state_deleted_content(&conn)?;
    } else if should_compact_project_state(old_len, state_json.len()) {
        // Space reclamation is optional. A concurrent reader must not turn a
        // committed ordinary save into a reported failure or a long wait.
        if conn.busy_timeout(Duration::ZERO).is_ok() {
            let _ = purge_project_state_deleted_content(&conn);
        }
    }

    Ok(ProjectStateResult {
        state_json: Some(state_json),
        db_path: db_path.to_string_lossy().to_string(),
    })
}
