//! Atomic compaction commits, failure records and history queries.

use super::session_snapshot::require_session_history_revision;
use super::{
    open_project_db, session_cleanup, unix_millis, ContextSurfaceNodeInput,
    SESSION_HISTORY_CONFLICT,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionCommitInput {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) trigger: String,
    pub(crate) source_generation: i64,
    pub(crate) target_generation: i64,
    #[serde(default)]
    pub(crate) expected_history_revision: Option<String>,
    pub(crate) checkpoint_message_id: Option<String>,
    pub(crate) parent_checkpoint_message_id: Option<String>,
    pub(crate) source_start_message_id: Option<String>,
    pub(crate) source_end_message_id: Option<String>,
    pub(crate) retained_tail_start_message_id: Option<String>,
    pub(crate) source_message_count: i64,
    pub(crate) retained_message_count: i64,
    pub(crate) estimated_tokens_before: Option<i64>,
    pub(crate) estimated_tokens_after: Option<i64>,
    pub(crate) source_tokens: Option<i64>,
    pub(crate) checkpoint_tokens: Option<i64>,
    pub(crate) summary_mode: String,
    pub(crate) summary_provider: Option<String>,
    pub(crate) summary_model: Option<String>,
    /// 压缩**成功提交**但摘要走了降级路径时的原因（写入 failure_code 供审计）：
    /// compactor_unavailable / empty_output / parse_failed /
    /// pinned_validation_failed / merge_failed / unspecified。None = 摘要质量正常。
    #[serde(default)]
    pub(crate) degraded_reason: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) nodes: Vec<ContextSurfaceNodeInput>,
    pub(crate) render_params_json: String,
}

/// 压缩提交（ADR-005）：单事务内 started 行 → surface generation + nodes →
/// completed 行一步提交。任何一步失败整个事务回滚，之前 completed 的
/// generation 保持 active。
pub fn commit_context_compaction(
    workspace_path: String,
    request_json: String,
) -> Result<serde_json::Value, String> {
    let input: CompactionCommitInput = serde_json::from_str(&request_json)
        .map_err(|err| format!("压缩提交 JSON 不合法: {err}"))?;

    let (mut conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开启事务失败: {err}"))?;
    let result = commit_context_compaction_in_transaction(&tx, input)?;
    tx.commit()
        .map_err(|err| format!("提交压缩事务失败: {err}"))?;
    Ok(result)
}

pub(super) fn commit_context_compaction_in_transaction(
    tx: &Connection,
    input: CompactionCommitInput,
) -> Result<serde_json::Value, String> {
    if let Some(expected) = input.expected_history_revision.as_deref() {
        require_session_history_revision(tx, &input.session_id, expected)?;
        let checkpoint_id = input.checkpoint_message_id.as_deref().ok_or(SESSION_HISTORY_CONFLICT)?;
        let has_checkpoint: bool = tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM messages WHERE id = ?1 AND session_id = ?2)",
                params![checkpoint_id, input.session_id],
                |row| row.get(0),
            )
            .map_err(|err| format!("Could not verify the saved checkpoint: {err}"))?;
        if !has_checkpoint {
            return Err(SESSION_HISTORY_CONFLICT.into());
        }
    } else {
        session_cleanup::check_unversioned_write(
            tx, &input.session_id, input.checkpoint_message_id.as_deref(),
        )?;
    }

    // 幂等：同一 compaction id 已 completed（IPC 响应丢失后的重试）直接成功。
    let existing: Option<(String, Option<i64>)> = tx
        .query_row(
            "SELECT status, target_generation FROM context_compactions WHERE id = ?1",
            params![input.id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .map_err(|err| format!("查询压缩记录失败: {err}"))?;
    if let Some((status, target_gen)) = existing {
        if status == "completed" {
            return Ok(serde_json::json!({
                "compactionId": input.id,
                "generation": target_gen.unwrap_or(input.target_generation),
            }));
        }
        return Err(format!(
            "压缩提交冲突：compaction {} 状态为 {status}，拒绝覆盖",
            input.id
        ));
    }

    // 乐观并发：最新 generation 必须等于 source_generation，否则是陈旧缓存提交。
    let latest: Option<i64> = tx
        .query_row(
            "SELECT MAX(generation) FROM context_surfaces WHERE session_id = ?1",
            params![input.session_id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .map_err(|err| format!("读取最新 surface generation 失败: {err}"))?;
    let expected_source = latest.unwrap_or(0);
    if expected_source != input.source_generation {
        return Err(format!(
            "压缩提交冲突：期望 source_generation={expected_source}，收到 {}",
            input.source_generation
        ));
    }

    tx.execute(
        "INSERT INTO context_compactions
           (id, session_id, status, trigger, source_generation, target_generation,
            checkpoint_message_id, parent_checkpoint_message_id,
            source_start_message_id, source_end_message_id,
            retained_tail_start_message_id, source_message_count, retained_message_count,
            estimated_tokens_before, estimated_tokens_after, source_tokens, checkpoint_tokens,
            summary_mode, summary_provider, summary_model, created_at, failure_code)
         VALUES (?1, ?2, 'started', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
                 ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)",
        params![
            input.id,
            input.session_id,
            input.trigger,
            input.source_generation,
            input.target_generation,
            input.checkpoint_message_id,
            input.parent_checkpoint_message_id,
            input.source_start_message_id,
            input.source_end_message_id,
            input.retained_tail_start_message_id,
            input.source_message_count,
            input.retained_message_count,
            input.estimated_tokens_before,
            input.estimated_tokens_after,
            input.source_tokens,
            input.checkpoint_tokens,
            input.summary_mode,
            input.summary_provider,
            input.summary_model,
            input.created_at,
            input.degraded_reason,
        ],
    )
    .map_err(|err| format!("插入压缩记录失败: {err}"))?;

    // 禁止 ON CONFLICT DO UPDATE：同一 generation 被陈旧提交静默覆盖会破坏
    // parent/compaction/nodes 身份（乐观并发的写侧）。UNIQUE 冲突视为并发失败。
    tx.execute(
        "INSERT INTO context_surfaces
           (session_id, generation, parent_generation, compaction_id, render_params, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
        params![
            input.session_id,
            input.target_generation,
            input.source_generation,
            input.id,
            input.render_params_json,
            unix_millis()?
        ],
    )
    .map_err(|err| {
        if err.sqlite_error_code() == Some(rusqlite::ErrorCode::ConstraintViolation) {
            format!(
                "压缩提交冲突：generation {} 已存在",
                input.target_generation
            )
        } else {
            format!("插入新 surface generation 失败: {err}")
        }
    })?;

    tx.execute(
        "DELETE FROM context_surface_nodes WHERE session_id = ?1 AND generation = ?2",
        params![input.session_id, input.target_generation],
    )
    .map_err(|err| format!("清理新 generation 节点失败: {err}"))?;

    for node in &input.nodes {
        tx.execute(
            "INSERT INTO context_surface_nodes
               (session_id, generation, position, message_id, node_kind, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                input.session_id,
                input.target_generation,
                node.position,
                node.message_id,
                node.node_kind,
                unix_millis()?
            ],
        )
        .map_err(|err| format!("保存新 generation 节点失败: {err}"))?;
    }

    tx.execute(
        "UPDATE context_compactions
         SET status = 'completed', completed_at = ?1
         WHERE id = ?2",
        params![unix_millis()?, input.id],
    )
    .map_err(|err| format!("标记压缩完成失败: {err}"))?;

    Ok(serde_json::json!({
        "compactionId": input.id,
        "generation": input.target_generation,
    }))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompactionFailureInput {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) trigger: String,
    pub(crate) source_generation: i64,
    pub(crate) summary_mode: String,
    pub(crate) created_at: i64,
    pub(crate) failure_code: String,
    pub(crate) failure_message: String,
}

/// 失败压缩的溯源记录（不变式 5：失败不得破坏上一个 completed surface，
/// 只新增 failed 行供审计）。若事务内已写过 started 行则更新，否则插入。
pub fn mark_context_compaction_failed(
    workspace_path: String,
    failure_json: String,
) -> Result<(), String> {
    let input: CompactionFailureInput = serde_json::from_str(&failure_json)
        .map_err(|err| format!("失败记录 JSON 不合法: {err}"))?;

    let (mut conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("无法开始记录压缩错误: {err}"))?;
    session_cleanup::check_unversioned_write(&tx, &input.session_id, None)?;
    // 不得把 completed 行翻成 failed：IPC 响应丢失时提交可能已落库，
    // 审计必须与 active surface 一致（WHERE 使 UPSERT 在 completed 上成为空操作）。
    tx.execute(
        "INSERT INTO context_compactions
           (id, session_id, status, trigger, source_generation,
            summary_mode, created_at, failure_code, failure_message)
         VALUES (?1, ?2, 'failed', ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
           status = 'failed',
           failure_code = excluded.failure_code,
           failure_message = excluded.failure_message
         WHERE context_compactions.status != 'completed'",
        params![
            input.id,
            input.session_id,
            input.trigger,
            input.source_generation,
            input.summary_mode,
            input.created_at,
            input.failure_code,
            input.failure_message,
        ],
    )
    .map_err(|err| format!("无法记录压缩错误: {err}"))?;
    tx.commit().map_err(|err| format!("无法提交压缩错误记录: {err}"))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextCompactionResult {
    pub(crate) id: String,
    pub(crate) session_id: String,
    pub(crate) status: String,
    pub(crate) trigger: String,
    pub(crate) source_generation: i64,
    pub(crate) target_generation: Option<i64>,
    pub(crate) checkpoint_message_id: Option<String>,
    pub(crate) source_start_message_id: Option<String>,
    pub(crate) source_end_message_id: Option<String>,
    pub(crate) retained_tail_start_message_id: Option<String>,
    pub(crate) source_message_count: i64,
    pub(crate) retained_message_count: i64,
    pub(crate) estimated_tokens_before: Option<i64>,
    pub(crate) estimated_tokens_after: Option<i64>,
    pub(crate) summary_mode: String,
    pub(crate) summary_model: Option<String>,
    pub(crate) failure_code: Option<String>,
    pub(crate) failure_message: Option<String>,
    pub(crate) created_at: i64,
    pub(crate) completed_at: Option<i64>,
}

pub fn load_context_compactions(
    workspace_path: String,
    session_id: String,
    limit: Option<i64>,
) -> Result<Vec<ContextCompactionResult>, String> {
    let (conn, ..) = open_project_db(&workspace_path)?;
    let limit = limit.unwrap_or(50).clamp(1, 500);

    let mut stmt = conn
        .prepare(
            "SELECT id, session_id, status, trigger, source_generation, target_generation,
                    checkpoint_message_id, source_start_message_id, source_end_message_id,
                    retained_tail_start_message_id, source_message_count, retained_message_count,
                    estimated_tokens_before, estimated_tokens_after, summary_mode, summary_model,
                    failure_code, failure_message, created_at, completed_at
             FROM context_compactions
             WHERE session_id = ?1
             ORDER BY created_at DESC LIMIT ?2",
        )
        .map_err(|err| format!("准备压缩记录查询失败: {err}"))?;

    let rows = stmt
        .query_map(params![session_id, limit], |row| {
            Ok(ContextCompactionResult {
                id: row.get(0)?,
                session_id: row.get(1)?,
                status: row.get(2)?,
                trigger: row.get(3)?,
                source_generation: row.get(4)?,
                target_generation: row.get(5)?,
                checkpoint_message_id: row.get(6)?,
                source_start_message_id: row.get(7)?,
                source_end_message_id: row.get(8)?,
                retained_tail_start_message_id: row.get(9)?,
                source_message_count: row.get(10)?,
                retained_message_count: row.get(11)?,
                estimated_tokens_before: row.get(12)?,
                estimated_tokens_after: row.get(13)?,
                summary_mode: row.get(14)?,
                summary_model: row.get(15)?,
                failure_code: row.get(16)?,
                failure_message: row.get(17)?,
                created_at: row.get(18)?,
                completed_at: row.get(19)?,
            })
        })
        .map_err(|err| format!("读取压缩记录失败: {err}"))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| format!("收集压缩记录失败: {err}"))?;

    Ok(rows)
}
