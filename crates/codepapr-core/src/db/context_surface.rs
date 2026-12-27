//! Context surface generations and ordered message nodes.

use super::session_snapshot::require_session_history_revision;
use super::{open_project_db, session_cleanup, unix_millis};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};

// ── Context Surface / Compaction（ADR-001~007，PR1）────────────────────
//
// 设计约束（docs/adr/）：
// - 不对 messages 建外键：save_message_batch 是全量替换（DELETE+INSERT），
//   级联会每次保存清空 surface 节点；
// - 压缩提交是单事务：started → surface → completed 一步提交，正常不残留
//   started 行（open_project_db 有防御性清理）。

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextSurfaceNodeResult {
    pub(crate) position: i64,
    pub(crate) message_id: String,
    pub(crate) node_kind: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextSurfaceResult {
    pub(crate) session_id: String,
    pub(crate) generation: i64,
    pub(crate) parent_generation: Option<i64>,
    pub(crate) compaction_id: Option<String>,
    pub(crate) render_params_json: String,
    pub(crate) created_at: i64,
    pub(crate) nodes: Vec<ContextSurfaceNodeResult>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextSurfaceNodeInput {
    pub(crate) position: i64,
    pub(crate) message_id: String,
    pub(crate) node_kind: String,
}

fn read_context_surface(
    conn: &Connection,
    session_id: &str,
    generation: Option<i64>,
) -> Result<Option<ContextSurfaceResult>, String> {
    // 两段读（header + nodes）必须在同一读事务内，避免多窗口并发提交
    // 时读到混合 generation 的 header/nodes。
    let tx = conn
        .unchecked_transaction()
        .map_err(|err| format!("开启 surface 读事务失败: {err}"))?;
    let result = read_context_surface_in_snapshot(&tx, session_id, generation)?;
    tx.commit()
        .map_err(|err| format!("提交 surface 读事务失败: {err}"))?;
    Ok(result)
}

pub(super) fn read_context_surface_in_snapshot(
    conn: &Connection,
    session_id: &str,
    generation: Option<i64>,
) -> Result<Option<ContextSurfaceResult>, String> {
    let surface = if let Some(target) = generation {
        conn.query_row(
            "SELECT generation, parent_generation, compaction_id, render_params, created_at
             FROM context_surfaces
             WHERE session_id = ?1 AND generation = ?2",
            params![session_id, target],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|err| format!("读取 context surface 失败: {err}"))?
    } else {
        conn.query_row(
            "SELECT generation, parent_generation, compaction_id, render_params, created_at
             FROM context_surfaces
             WHERE session_id = ?1
             ORDER BY generation DESC LIMIT 1",
            params![session_id],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, Option<i64>>(1)?,
                    row.get::<_, Option<String>>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, i64>(4)?,
                ))
            },
        )
        .optional()
        .map_err(|err| format!("读取 context surface 失败: {err}"))?
    };

    let Some((generation, parent_generation, compaction_id, render_params, created_at)) = surface
    else {
        return Ok(None);
    };

    let mut stmt = conn
        .prepare(
            "SELECT position, message_id, node_kind
             FROM context_surface_nodes
             WHERE session_id = ?1 AND generation = ?2
             ORDER BY position ASC",
        )
        .map_err(|err| format!("准备 surface 节点查询失败: {err}"))?;
    let nodes = stmt
        .query_map(params![session_id, generation], |row| {
            Ok(ContextSurfaceNodeResult {
                position: row.get(0)?,
                message_id: row.get(1)?,
                node_kind: row.get(2)?,
            })
        })
        .map_err(|err| format!("读取 surface 节点失败: {err}"))?
        .collect::<rusqlite::Result<Vec<_>>>()
        .map_err(|err| format!("收集 surface 节点失败: {err}"))?;
    Ok(Some(ContextSurfaceResult {
        session_id: session_id.to_string(),
        generation,
        parent_generation,
        compaction_id,
        render_params_json: render_params,
        created_at,
        nodes,
    }))
}

pub fn load_context_surface(
    workspace_path: String,
    session_id: String,
    generation: Option<i64>,
) -> Result<Option<ContextSurfaceResult>, String> {
    let (conn, ..) = open_project_db(&workspace_path)?;
    read_context_surface(&conn, &session_id, generation)
}

/// ADR-002：degraded generation 回退 parent / 重建 gen 0 时丢弃
/// `generation >= from_generation` 的 surface 行与节点。
pub fn discard_context_surfaces_from_generation(
    workspace_path: String,
    session_id: String,
    from_generation: i64,
) -> Result<(), String> {
    let (conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn
        .unchecked_transaction()
        .map_err(|err| format!("开启事务失败: {err}"))?;
    tx.execute(
        "DELETE FROM context_surface_nodes WHERE session_id = ?1 AND generation >= ?2",
        params![session_id, from_generation],
    )
    .map_err(|err| format!("丢弃 surface 节点失败: {err}"))?;
    tx.execute(
        "DELETE FROM context_surfaces WHERE session_id = ?1 AND generation >= ?2",
        params![session_id, from_generation],
    )
    .map_err(|err| format!("丢弃 surface generation 失败: {err}"))?;
    tx.commit()
        .map_err(|err| format!("提交丢弃 surface 事务失败: {err}"))?;
    Ok(())
}

/// 维护路径：按当前 model-visible 投影整体替换某一 generation 的节点
/// （全量替换保存语义下，重算比增量 append 更稳）。generation 0 = legacy
/// 引导；compaction 提交应走 commit_context_compaction（单事务）。
pub fn save_context_surface(
    workspace_path: String,
    session_id: String,
    generation: i64,
    parent_generation: Option<i64>,
    compaction_id: Option<String>,
    render_params_json: String,
    nodes_json: String,
    expected_history_revision: Option<String>,
) -> Result<(), String> {
    let nodes: Vec<ContextSurfaceNodeInput> = serde_json::from_str(&nodes_json)
        .map_err(|err| format!("surface 节点 JSON 不合法: {err}"))?;

    let (mut conn, ..) = open_project_db(&workspace_path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开启事务失败: {err}"))?;
    if let Some(expected) = expected_history_revision.as_deref() {
        require_session_history_revision(&tx, &session_id, expected)?;
    } else {
        session_cleanup::check_unversioned_write(&tx, &session_id, None)?;
    }

    // 维护路径只允许更新节点与 render_params（PR3 prune-first）。
    // compaction_id / parent_generation 是 generation 身份，禁止在此覆写
    // （ADR-002：degraded 自愈不得破坏 generation 语义；压缩提交走
    // commit_context_compaction）。
    tx.execute(
        "INSERT INTO context_surfaces
           (session_id, generation, parent_generation, compaction_id, render_params, created_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(session_id, generation) DO UPDATE SET
           render_params = excluded.render_params",
        params![
            session_id,
            generation,
            parent_generation,
            compaction_id,
            render_params_json,
            unix_millis()?
        ],
    )
    .map_err(|err| format!("保存 context surface 失败: {err}"))?;

    tx.execute(
        "DELETE FROM context_surface_nodes WHERE session_id = ?1 AND generation = ?2",
        params![session_id, generation],
    )
    .map_err(|err| format!("清理旧 surface 节点失败: {err}"))?;

    for node in &nodes {
        tx.execute(
            "INSERT INTO context_surface_nodes
               (session_id, generation, position, message_id, node_kind, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![
                session_id,
                generation,
                node.position,
                node.message_id,
                node.node_kind,
                unix_millis()?
            ],
        )
        .map_err(|err| format!("保存 surface 节点失败: {err}"))?;
    }

    tx.commit()
        .map_err(|err| format!("提交 surface 事务失败: {err}"))?;
    Ok(())
}
