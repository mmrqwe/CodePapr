//! Pre-SQLite workspace snapshots. Only retire files whose contents were committed.
use super::{
    insert_session_message, read_project_state_value, session_cleanup, session_metadata,
    unix_millis, write_project_state_value, LEGACY_PROJECT_FILE, LEGACY_STATE_FILE,
    MAX_LEGACY_STATE_FILE_BYTES, PROJECT_STATE_KEY,
};
use rusqlite::{params, Connection, Transaction};
use serde_json::Value;
use std::{collections::HashSet, fs, io::Read, path::Path};

#[cfg(test)]
mod recovery_tests;
#[cfg(test)]
mod tests;
mod upgrade;
pub(super) use upgrade::prepare;

pub(super) fn read_file(path: &Path) -> Result<Option<String>, String> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match options.open(path) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("读取旧项目状态 {} 失败: {error}", path.display())),
    };
    if !file.metadata().map_err(|e| e.to_string())?.is_file() {
        return Err(format!("旧项目状态 {} 必须是普通文件", path.display()));
    }
    let mut bytes = Vec::new();
    file.take(MAX_LEGACY_STATE_FILE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("读取旧项目状态 {} 失败: {error}", path.display()))?;
    if bytes.len() > MAX_LEGACY_STATE_FILE_BYTES {
        return Err(format!(
            "旧项目状态 {} 超过 {MAX_LEGACY_STATE_FILE_BYTES} bytes，原文件已保留",
            path.display()
        ));
    }
    String::from_utf8(bytes)
        .map(Some)
        .map_err(|error| format!("旧项目状态 {} 不是 UTF-8: {error}", path.display()))
}

fn read_source(workspace: &Path) -> Result<Option<(String, Value)>, String> {
    let mut empty = None;
    for relative in [LEGACY_STATE_FILE, LEGACY_PROJECT_FILE] {
        let Some(raw) = read_file(&workspace.join(relative))? else {
            continue;
        };
        let parsed: Value = serde_json::from_str(&raw)
            .map_err(|error| format!("解析 {relative} 失败，原文件已保留: {error}"))?;
        let object = parsed
            .as_object()
            .ok_or_else(|| format!("{relative} 必须是 JSON 对象"))?;
        if object.is_empty() {
            empty = Some((raw, parsed));
            continue;
        }
        // Some older project.json files only contain project metadata. They
        // are not session snapshots and must not be removed on the next save.
        if relative == LEGACY_PROJECT_FILE
            && !object.contains_key("sessions")
            && !object.contains_key("sessionMessages")
        {
            continue;
        }
        return Ok(Some((raw, parsed)));
    }
    Ok(empty)
}

pub(super) fn cleanup(workspace: &Path, imported: &str) {
    for relative in [LEGACY_STATE_FILE, LEGACY_PROJECT_FILE] {
        let path = workspace.join(relative);
        if let Ok(Some(raw)) = read_file(&path) {
            if raw == imported || raw.trim() == "{}" {
                let _ = fs::remove_file(path);
            }
        }
    }
}

/// Workspaces already upgraded by an older release may still contain a snapshot.
pub(super) fn load_or_import(
    conn: &Connection,
    workspace: &Path,
) -> Result<Option<String>, String> {
    if let Some(json) = read_project_state_value(conn)? {
        return Ok(Some(json));
    }
    let Some((json, mut parsed)) = read_source(workspace)? else {
        return Ok(None);
    };
    let tx = Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| format!("无法开始导入旧项目状态: {e}"))?;
    // A concurrent save always wins. It did not commit this file, so retain it.
    if let Some(saved) = read_project_state_value(&tx)? {
        return Ok(Some(saved));
    }
    let filtered = session_cleanup::filter_snapshot(&tx, &mut parsed)?.then(|| parsed.to_string());
    write_project_state_value(&tx, filtered.as_deref().unwrap_or(&json))?;
    tx.commit()
        .map_err(|e| format!("导入旧项目状态失败: {e}"))?;
    cleanup(workspace, &json);
    Ok(Some(filtered.unwrap_or(json)))
}

/// Return the original file contents for cleanup only after the caller commits.
pub(super) fn migrate(tx: &Transaction<'_>, workspace: &Path) -> Result<Option<String>, String> {
    let (mut parsed, imported) = match read_project_state_value(tx)? {
        Some(json) => {
            let parsed = serde_json::from_str(&json)
                .map_err(|err| format!("解析旧项目状态 JSON 失败: {err}"))?;
            (parsed, None)
        }
        None => {
            let Some((json, parsed)) = read_source(workspace)? else {
                return Ok(None);
            };
            (parsed, Some(json))
        }
    };
    if !parsed.is_object() {
        return Err("旧项目状态必须是 JSON 对象".into());
    }
    if session_cleanup::filter_snapshot(tx, &mut parsed)? {
        write_project_state_value(tx, &parsed.to_string())?;
    } else if let Some(json) = &imported {
        write_project_state_value(tx, json)?;
    }
    let mut ids = HashSet::new();
    if let Some(sessions) = parsed.get("sessions").filter(|v| !v.is_null()) {
        for session in sessions.as_array().ok_or("旧项目会话列表必须是数组")? {
            let id = session
                .get("id")
                .and_then(Value::as_str)
                .filter(|id| !id.is_empty())
                .ok_or("旧项目会话缺少 ID")?;
            let (name, provider, model, created, updated) = session_metadata(session);
            let archived = match session.get("archivedAt") {
                None | Some(Value::Null) => None,
                Some(time) => Some(time.as_i64().ok_or("旧项目会话归档时间必须是整数")?),
            };
            tx.execute(
                "INSERT INTO sessions (id, name, provider, model, created_at, updated_at, archived_at)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![id, name, provider, model, created, updated, archived],
            )
            .map_err(|err| format!("迁移会话 {id} 失败: {err}"))?;
            ids.insert(id);
        }
    }
    if let Some(groups) = parsed.get("sessionMessages").filter(|v| !v.is_null()) {
        for (session_id, messages) in groups.as_object().ok_or("旧项目消息列表必须是对象")?
        {
            // 已删除会话的历史不重新创建。
            if !ids.contains(session_id.as_str()) {
                continue;
            }
            let messages = messages.as_array().ok_or("旧项目会话消息必须是数组")?;
            for (index, message) in messages.iter().enumerate() {
                insert_session_message(tx, session_id, index, message)?;
            }
        }
    }

    let meta_keys: &[(&str, &str)] = &[
        ("activeSessionId", "active_session_id"),
        ("conversationStats", "conversation_stats"),
        ("sessionConversationStats", "session_conversation_stats"),
        ("sessionTodoLists", "session_todo_lists"),
        ("skillEnabledById", "skill_enabled_by_id"),
        ("projectDiagnosticsReport", "project_diagnostics_report"),
        ("messageCheckpoints", "message_checkpoints"),
        ("cumulativeStats", "cumulative_stats"),
        ("sessionCumulativeStats", "session_cumulative_stats"),
    ];

    let now = unix_millis()?;
    for (json_key, meta_key) in meta_keys {
        if let Some(val) = parsed.get(json_key) {
            if val.is_null() {
                continue;
            }
            let val_str = serde_json::to_string(val)
                .map_err(|err| format!("序列化 {json_key} 失败: {err}"))?;
            tx.execute(
                "INSERT OR IGNORE INTO project_meta (key, value, updated_at)
                 VALUES (?1, ?2, ?3)",
                params![meta_key, val_str, now],
            )
            .map_err(|err| format!("迁移元数据 {json_key} 失败: {err}"))?;
        }
    }
    if !ids.is_empty() {
        // A completed import must stay completed even if every session is later
        // deleted before another desktop state save.
        tx.execute(
            "INSERT OR IGNORE INTO project_meta (key,value,updated_at) VALUES ('active_session_id','null',?1)",
            [now],
        ).map_err(|err| format!("记录会话迁移状态失败: {err}"))?;
    }
    Ok(imported)
}
