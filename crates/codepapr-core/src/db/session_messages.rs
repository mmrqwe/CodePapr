//! Storage shape shared by desktop, CLI, and legacy transcript writes.

use rusqlite::{params, types::ValueRef, Connection, Row};
use serde_json::Value;

pub(super) const SELECT_HISTORY: &str =
    "SELECT id, role, work_mode, content, reasoning_content, tool_invocations, extras, timestamp, message_index
     FROM messages WHERE session_id = ?1 ORDER BY message_index ASC";

/// Compare the exact columns we would insert, ignoring UI-only fields such as
/// agentStep. Keep at most one row's encoded tools and extras in memory.
struct MessageColumns<'a> {
    msg_id: &'a str,
    role: &'a str,
    work_mode: Option<&'a str>,
    content: &'a str,
    reasoning_content: Option<&'a str>,
    tool_invocations: Option<String>,
    extras: Option<String>,
    timestamp: i64,
}

impl<'a> MessageColumns<'a> {
    fn encode(session_id: &str, index: usize, msg: &'a Value) -> Result<Self, String> {
        let msg_id = msg.get("id").and_then(|v| v.as_str()).unwrap_or("");
        if msg_id.is_empty() {
            return Err(format!(
                "会话 {session_id} 的第 {} 条消息缺少 ID",
                index + 1
            ));
        }
        if msg
            .get("toolInvocations")
            .is_some_and(|v| !v.is_null() && !v.is_array())
        {
            return Err(format!("消息 {msg_id} 的 toolInvocations 必须是数组"));
        }
        let role = msg.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let work_mode = msg.get("workMode").and_then(|v| v.as_str());
        let content = msg.get("content").and_then(|v| v.as_str()).unwrap_or("");
        let reasoning_content = msg.get("reasoningContent").and_then(|v| v.as_str());
        let tool_invocations_raw = msg.get("toolInvocations");
        let tool_invocations = tool_invocations_raw
            .filter(|v| !v.is_null())
            .and_then(|v| serde_json::to_string(v).ok());
        // extras：恢复上下文所需的非核心字段，整体存为 JSON。缺失这些会导致重启后
        // 压缩状态（contextCheckpoint）与成员资格标志（synthetic/hidden/
        // carryForwardInContext）丢失，使已压缩会话重新展开并击穿前缀缓存。
        // images 存的是落盘引用（{mediaType, data:"", path}，base64 在
        // .CodePapr/chat-images/ 文件中），前端加载后按 path 回填。
        let mut extras_map = std::collections::BTreeMap::new();
        for key in [
            "promptContent",
            "synthetic",
            "hidden",
            "carryForwardInContext",
            "contextCheckpoint",
            "question",
            "questionAnswered",
            "durationMs",
            "modelTier",
            "modelName",
            "relatedFilePaths",
            "attachedFiles",
            "images",
            "toolCalls",
            "toolResult",
            "metadata",
        ] {
            if let Some(val) = msg.get(key) {
                if !val.is_null() {
                    extras_map.insert(key, val);
                }
            }
        }
        if let Some(scope) = msg
            .get("projectMemoryScope")
            .filter(|scope| valid_project_memory_scope(scope))
        {
            extras_map.insert("projectMemoryScope", scope);
        }
        let extras = if extras_map.is_empty() {
            None
        } else {
            serde_json::to_string(&extras_map).ok()
        };
        let timestamp = msg.get("timestamp").and_then(|v| v.as_i64()).unwrap_or(0);
        Ok(Self {
            msg_id,
            role,
            work_mode,
            content,
            reasoning_content,
            tool_invocations,
            extras,
            timestamp,
        })
    }

    fn matches(&self, row: &Row<'_>) -> rusqlite::Result<bool> {
        use ValueRef::{Integer, Null, Text};
        fn text(value: Option<&str>) -> ValueRef<'_> {
            value.map_or(Null, |s| Text(s.as_bytes()))
        }
        Ok(row.get_ref(0)? == Text(self.msg_id.as_bytes())
            && row.get_ref(1)? == Text(self.role.as_bytes())
            && row.get_ref(2)? == text(self.work_mode)
            && row.get_ref(3)? == Text(self.content.as_bytes())
            && row.get_ref(4)? == text(self.reasoning_content)
            && row.get_ref(5)? == text(self.tool_invocations.as_deref())
            && row.get_ref(6)? == text(self.extras.as_deref())
            && row.get_ref(7)? == Integer(self.timestamp))
    }
}

pub(super) fn insert_session_message(
    conn: &Connection,
    session_id: &str,
    index: usize,
    msg: &Value,
) -> Result<(), String> {
    let MessageColumns {
        msg_id,
        role,
        work_mode,
        content,
        reasoning_content,
        tool_invocations,
        extras,
        timestamp,
    } = MessageColumns::encode(session_id, index, msg)?;
    // A duplicate ID (in the prefix or any session) must abort the transaction.
    let inserted = conn.prepare_cached(
        "INSERT OR IGNORE INTO messages (id, session_id, message_index, role, work_mode, content, reasoning_content, tool_invocations, extras, timestamp)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
    ).and_then(|mut statement| statement.execute(params![
        msg_id, session_id, index as i64, role, work_mode, content,
        reasoning_content, tool_invocations, extras, timestamp,
    ])).map_err(|err| format!("保存消息 {msg_id} 失败: {err}"))?;
    if inserted == 0 {
        return Err(format!(
            "保存消息 {msg_id} 失败: 主键冲突（INSERT OR IGNORE 跳过），已中止本批写入"
        ));
    }
    Ok(())
}

fn read_error(error: rusqlite::Error) -> String {
    format!("Could not read session history: {error}")
}

/// The caller holds the revision-checked write transaction. Equal rows are
/// byte-identical to valid encodings. Validate the *entire* remainder before
/// deleting anything, even on clear or undo, to protect damaged old archives.
pub(super) fn desktop_prefix(
    conn: &Connection,
    session_id: &str,
    has_session: bool,
    submitted: &[Value],
) -> Result<usize, String> {
    let mut stmt = conn.prepare(SELECT_HISTORY).map_err(read_error)?;
    let mut rows = stmt.query([session_id]).map_err(read_error)?;
    let mut prefix = 0;
    let mut count = 0;
    while let Some(row) = rows.next().map_err(read_error)? {
        if !has_session {
            return Err("Session messages exist without session metadata".into());
        }
        let index = count;
        count += 1;
        if row.get_ref(8).map_err(read_error)? != ValueRef::Integer(index as i64) {
            // A legacy gap, duplicate, or negative index needs a full reindex.
            prefix = 0;
        } else if prefix == index
            && index < submitted.len()
            && MessageColumns::encode(session_id, index, &submitted[index])?
                .matches(row)
                .map_err(read_error)?
        {
            prefix += 1;
            continue;
        }
        row_to_message_json(row)
            .map_err(|err| format!("Could not decode session history: {err}"))?;
    }
    // Repeated nonempty desktop saves used to refresh history_revision too.
    // Leave one row to the existing triggers when no other row would change.
    if count == submitted.len() && prefix == count {
        prefix = prefix.saturating_sub(1);
    }
    Ok(prefix)
}

/// True only when an existing transcript was cleared.
pub(super) fn replace_tail(
    conn: &Connection,
    session_id: &str,
    messages: &[Value],
    prefix: usize,
) -> Result<bool, String> {
    let removed = if prefix == 0 {
        conn.execute("DELETE FROM messages WHERE session_id = ?1", [session_id])
    } else {
        conn.execute(
            "DELETE FROM messages WHERE session_id = ?1 AND message_index >= ?2",
            params![session_id, prefix as i64],
        )
    }
    .map_err(|err| format!("清理旧消息失败: {err}"))?;
    for (index, msg) in messages.iter().enumerate().skip(prefix) {
        insert_session_message(conn, session_id, index, msg)?;
    }
    Ok(removed > 0 && messages.is_empty())
}

/// Map a `messages` row (columns: id, role, work_mode, content, reasoning_content,
/// tool_invocations, extras, timestamp at indices 0..=7) into its JSON form,
/// restoring the extras fields. Shared by single-session and batch loads so both
/// stay byte-identical.
pub(super) fn row_to_message_json(row: &rusqlite::Row) -> rusqlite::Result<serde_json::Value> {
    decode_message_row(row, true)
}

pub(super) fn decode_message_row(row: &rusqlite::Row, strict: bool) -> rusqlite::Result<serde_json::Value> {
    let tool_invocations = read_message_json(row, 5, strict, serde_json::Value::is_array)?;
    let extras = read_message_json(row, 6, strict, serde_json::Value::is_object)?;
    let work_mode: Option<String> = row.get(2)?;
    let reasoning: Option<String> = row.get(4)?;

    let mut obj = serde_json::json!({
        "id": row.get::<_, String>(0)?,
        "role": row.get::<_, String>(1)?,
        "content": row.get::<_, String>(3)?,
        "timestamp": row.get::<_, i64>(7)?,
    });

    if let Some(wm) = work_mode {
        obj["workMode"] = serde_json::Value::String(wm);
    }
    if let Some(rc) = reasoning {
        obj["reasoningContent"] = serde_json::Value::String(rc);
    }
    if let Some(tool_invocations) = tool_invocations {
        obj["toolInvocations"] = tool_invocations;
    }
    // 还原 extras（promptContent / synthetic / hidden / carryForwardInContext /
    // contextCheckpoint / question / questionAnswered / durationMs /
    // modelTier / modelName / relatedFilePaths / attachedFiles / images / projectMemoryScope）。
    if let Some(serde_json::Value::Object(map)) = extras {
        for (key, value) in map {
            if key != "projectMemoryScope" || valid_project_memory_scope(&value) {
                obj[key] = value;
            }
        }
    }

    Ok(obj)
}

fn valid_project_memory_scope(value: &serde_json::Value) -> bool {
    matches!(value.as_str(), Some("project" | "roleplay"))
}

fn read_message_json(
    row: &rusqlite::Row,
    column: usize,
    strict: bool,
    valid_shape: fn(&serde_json::Value) -> bool,
) -> rusqlite::Result<Option<serde_json::Value>> {
    let Some(raw) = row.get::<_, Option<String>>(column)? else {
        return Ok(None);
    };
    match serde_json::from_str::<serde_json::Value>(&raw) {
        Ok(serde_json::Value::Null) => Ok(None),
        Ok(value) if !strict || valid_shape(&value) => Ok(Some(value)),
        Err(_) | Ok(_) if !strict => Ok(None),
        Err(err) => Err(rusqlite::Error::FromSqlConversionFailure(
            column, rusqlite::types::Type::Text, Box::new(err),
        )),
        Ok(_) => Err(rusqlite::Error::FromSqlConversionFailure(
            column,
            rusqlite::types::Type::Text,
            Box::new(std::io::Error::other("Unexpected session message metadata")),
        )),
    }
}
