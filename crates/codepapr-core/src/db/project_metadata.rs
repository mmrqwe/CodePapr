use super::{open_project_db, session_cleanup, unix_millis};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Serialize;
use serde_json::Value;

enum Condition {
    Any,
    Unchanged(Option<String>),
}

fn equivalent(stored: &str, proposed: &str) -> bool {
    stored == proposed
        || matches!(
            (serde_json::from_str::<Value>(stored), serde_json::from_str::<Value>(proposed)),
            (Ok(a), Ok(b)) if a == b
        )
}

pub fn save_project_meta(workspace_path: String, key: String, value: String) -> Result<(), String> {
    write(workspace_path, key, value, Condition::Any)
}

pub fn retry_project_meta(
    workspace_path: String,
    key: String,
    value: String,
    expected: Option<String>,
) -> Result<(), String> {
    if key == "pending_restore_undos" {
        return Err("Restore history requires its own revision".into());
    }
    write(workspace_path, key, value, Condition::Unchanged(expected))
}

fn write(
    workspace_path: String,
    key: String,
    value: String,
    condition: Condition,
) -> Result<(), String> {
    let (mut conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开启项目元数据事务失败: {err}"))?;
    let value = session_cleanup::filter_meta(&tx, &key, value)?;
    if let Condition::Unchanged(expected) = condition {
        let stored = get(&tx, &key)?;
        // A lost acknowledgement may have left exactly the intended value on disk.
        if stored
            .as_deref()
            .is_some_and(|text| equivalent(text, &value))
        {
            return Ok(());
        }
        let unchanged = match (stored, expected) {
            (None, None) => true,
            (Some(stored), Some(previous)) => {
                let previous = session_cleanup::filter_meta(&tx, &key, previous)?;
                equivalent(&stored, &previous)
            }
            _ => false,
        };
        if !unchanged {
            return Err("project-meta-conflict".into());
        }
    }
    tx.execute(
        "INSERT INTO project_meta (key, value, updated_at)
         VALUES (?1, ?2, ?3)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at",
        params![key, value, unix_millis()?],
    )
    .map_err(|err| format!("保存项目元数据失败: {err}"))?;
    tx.commit()
        .map_err(|err| format!("提交项目元数据失败: {err}"))
}

pub fn load_project_meta(workspace_path: String, key: String) -> Result<Option<String>, String> {
    let (conn, ..) = open_project_db(&workspace_path)?;
    get(&conn, &key)
}

fn get(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row(
        "SELECT value FROM project_meta WHERE key = ?1",
        params![key],
        |row| row.get::<_, String>(0),
    )
    .optional()
    .map_err(|err| format!("读取项目元数据失败: {err}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectMetaResult {
    pub(crate) meta_json: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    restore_workspace_path: Option<String>,
}

pub fn load_all_project_meta(workspace_path: String) -> Result<ProjectMetaResult, String> {
    let (conn, workspace, _) = open_project_db(&workspace_path)?;
    let mut stmt = conn
        .prepare("SELECT key, value FROM project_meta")
        .map_err(|err| format!("查询元数据失败: {err}"))?;

    let meta: std::collections::HashMap<String, String> = stmt
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })
        .map_err(|err| format!("读取元数据列表失败: {err}"))?
        .collect::<Result<_, _>>()
        .map_err(|err| format!("解析元数据列表失败: {err}"))?;

    Ok(ProjectMetaResult {
        restore_workspace_path: meta.get("pending_restore_undos")
            .filter(|stack| stack.as_str() != "[]")
            .and_then(|_| crate::snapshot::shadow::legacy_worktree(&workspace)),
        meta_json: serde_json::to_string(&meta)
            .map_err(|err| format!("序列化元数据失败: {err}"))?,
    })
}
