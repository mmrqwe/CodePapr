//! Transcript queries and the legacy full replacement command.

use super::{
    open_project_db, open_session_db, row_to_message_json, session_cleanup, session_messages,
};
use rusqlite::{params, Connection};
use serde::Serialize;

/// Legacy db/saveMessageBatch explicitly replaces the entire transcript without
/// a revision. The desktop and CLI use revision-checked snapshots instead.
pub fn save_message_batch(
    workspace_path: String,
    session_id: String,
    messages_json: String,
) -> Result<(), String> {
    let messages: Vec<serde_json::Value> = serde_json::from_str(&messages_json)
        .map_err(|err| format!("消息列表 JSON 不合法: {err}"))?;

    let (conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|err| format!("开启事务失败: {err}"))?;

    let cleared = replace_session_messages(&tx, &session_id, &messages)?;
    if cleared {
        session_cleanup::clear_legacy(&tx, &session_id)?;
    }
    tx.commit()
        .map_err(|err| format!("提交消息事务失败: {err}"))?;
    if cleared {
        session_cleanup::finish(&conn);
    }
    Ok(())
}

/// Returns true only for a transition from an existing history to an empty one.
pub(super) fn replace_session_messages(
    conn: &Connection,
    session_id: &str,
    messages: &[serde_json::Value],
) -> Result<bool, String> {
    session_messages::replace_tail(conn, session_id, messages, 0)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageListResult {
    pub(crate) messages_json: String,
}

pub fn load_session_messages(
    workspace_path: String,
    session_id: String,
) -> Result<MessageListResult, String> {
    let conn = open_session_db(&workspace_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, role, work_mode, content, reasoning_content, tool_invocations, extras, timestamp, message_index
             FROM messages WHERE session_id = ?1 ORDER BY message_index ASC",
        )
        .map_err(|err| format!("查询消息失败: {err}"))?;

    let messages: Vec<serde_json::Value> = stmt
        .query_map(params![session_id], row_to_message_json)
        .map_err(|err| format!("读取消息列表失败: {err}"))?
        .collect::<Result<_, _>>()
        .map_err(|err| format!("解析消息列表失败: {err}"))?;

    Ok(MessageListResult {
        messages_json: serde_json::to_string(&messages)
            .map_err(|err| format!("序列化消息列表失败: {err}"))?,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AllMessagesResult {
    pub(crate) messages_by_session_json: String,
}

/// Load every session's messages in a single query (one connection open), grouped
/// by session id. Replaces the previous N+1 per-session loads at workspace open.
pub fn load_all_session_messages(
    workspace_path: String,
) -> Result<AllMessagesResult, String> {
    let conn = open_session_db(&workspace_path)?;
    let mut stmt = conn
        .prepare(
            "SELECT id, role, work_mode, content, reasoning_content, tool_invocations, extras, timestamp, message_index, session_id
             FROM messages ORDER BY session_id ASC, message_index ASC",
        )
        .map_err(|err| format!("查询消息失败: {err}"))?;

    let mut grouped: std::collections::BTreeMap<String, Vec<serde_json::Value>> =
        std::collections::BTreeMap::new();
    let rows = stmt
        .query_map([], |row| {
            let session_id: String = row.get(9)?;
            let msg = row_to_message_json(row)?;
            Ok((session_id, msg))
        })
        .map_err(|err| format!("读取消息列表失败: {err}"))?;
    for row in rows {
        let (session_id, msg) = row.map_err(|err| format!("解析消息列表失败: {err}"))?;
        grouped.entry(session_id).or_default().push(msg);
    }

    Ok(AllMessagesResult {
        messages_by_session_json: serde_json::to_string(&grouped)
            .map_err(|err| format!("序列化消息列表失败: {err}"))?,
    })
}
