use std::collections::{HashMap, HashSet};

use rusqlite::{params, Connection};
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::{
    commit_context_compaction_in_transaction, insert_session_message,
    read_context_surface_in_snapshot, CompactionCommitInput, ContextSurfaceNodeInput,
    ContextSurfaceResult,
};
use crate::shared::unix_millis;

const BOOTSTRAP_MESSAGE_ID: &str = "session-bootstrap";
const DEFAULT_RENDER_PARAMS: &str = r#"{"pruneParams":{"enabled":false,"protectRecentRounds":0,"minPrunableChars":0,"protectedTools":[],"placeholder":""},"renderVersion":1}"#;

pub(super) struct SessionContextSnapshot {
    pub(super) revision: String,
    pub(super) message_ids: Option<Vec<String>>,
    latest: Option<ContextSurfaceResult>,
    active_generation: Option<i64>,
    active_checkpoint: Option<String>,
}

fn message_id(message: &Value) -> Option<&str> {
    message["id"]
        .as_str()
        .filter(|id| *id != BOOTSTRAP_MESSAGE_ID)
}

fn checkpoint(message: &Value) -> Option<&Value> {
    message
        .get("contextCheckpoint")
        .filter(|value| value.is_object())
}

fn is_model_message(message: &Value) -> bool {
    // The desktop hides execution summaries in the transcript and explicitly
    // carries them into model history. A synthetic user/tool row never qualifies.
    let visible = if message["synthetic"] == true {
        message["role"] == "assistant" && message["carryForwardInContext"] == true
    } else {
        message["hidden"] != true
    };
    visible
        && message_id(message).is_some()
        && matches!(
            message["role"].as_str(),
            Some("user" | "assistant" | "tool")
        )
        && (message["role"] != "tool" || message["toolResult"].is_object())
        && checkpoint(message).is_none()
        && message["metadata"]["contextCheckpoint"] != true
}

pub(super) fn read_session_context(
    conn: &Connection,
    session_id: &str,
    messages: &[Value],
) -> Result<SessionContextSnapshot, String> {
    let latest = read_context_surface_in_snapshot(conn, session_id, None)?;
    let mut active_generation = None;
    let mut active_checkpoint = None;
    let message_ids = if let Some(surface) = &latest {
        let rows: HashMap<&str, (usize, &Value)> = messages
            .iter()
            .enumerate()
            .filter_map(|(index, message)| message_id(message).map(|id| (id, (index, message))))
            .collect();
        let mut projection = project_surface(surface, messages, &rows, false);
        if projection.is_none() {
            if let Some(parent_generation) = surface.parent_generation {
                if let Some(parent) =
                    read_context_surface_in_snapshot(conn, session_id, Some(parent_generation))?
                {
                    projection = project_surface(&parent, messages, &rows, false);
                }
            }
        }
        if projection.is_none() {
            // If only ordinary nodes are stale, the still-present checkpoint
            // remains sufficient to protect its folded prefix.
            projection = project_surface(surface, messages, &rows, true);
        }
        Some(if let Some((generation, checkpoint, ids)) = projection {
            active_generation = Some(generation);
            active_checkpoint = checkpoint;
            ids
        } else {
            // A reset can remove an old checkpoint before the desktop updates
            // the surface. No surviving committed anchor means no folded prefix.
            messages
                .iter()
                .filter(|message| is_model_message(message))
                .filter_map(message_id)
                .map(str::to_owned)
                .collect()
        })
    } else {
        None
    };

    // The transcript token does not change on a desktop projection-only commit.
    let encoded = serde_json::to_vec(&(&latest, &message_ids))
        .map_err(|error| format!("Could not encode session context: {error}"))?;
    let revision = format!("{:x}", Sha256::digest(encoded));
    Ok(SessionContextSnapshot {
        revision,
        message_ids,
        latest,
        active_generation,
        active_checkpoint,
    })
}

fn project_surface(
    surface: &ContextSurfaceResult,
    messages: &[Value],
    rows: &HashMap<&str, (usize, &Value)>,
    allow_missing_with_checkpoint: bool,
) -> Option<(i64, Option<String>, Vec<String>)> {
    let checkpoint_node = surface
        .nodes
        .first()
        .filter(|node| node.node_kind == "checkpoint");
    if allow_missing_with_checkpoint && checkpoint_node.is_none() {
        return None;
    }
    let mut active_checkpoint = None;
    let mut projected = Vec::with_capacity(surface.nodes.len());
    let mut tail_start = 0;
    let mut seen = HashSet::new();
    for node in &surface.nodes {
        let Some((index, message)) = rows.get(node.message_id.as_str()) else {
            if allow_missing_with_checkpoint && active_checkpoint.is_some() {
                continue;
            }
            return None;
        };
        if !seen.insert(&node.message_id) {
            return None;
        }
        tail_start = tail_start.max(index + 1);
        if node.node_kind == "checkpoint" {
            if checkpoint_node.is_none_or(|first| first.message_id != node.message_id) {
                return None;
            }
            checkpoint(message)?;
            active_checkpoint = Some(node.message_id.clone());
            projected.push(node.message_id.clone());
        } else if is_model_message(message) {
            projected.push(node.message_id.clone());
        }
    }
    projected.extend(
        messages[tail_start..]
            .iter()
            .filter(|message| is_model_message(message))
            .filter_map(message_id)
            .map(str::to_owned),
    );
    Some((surface.generation, active_checkpoint, projected))
}

pub(super) fn require_preserved_archive(
    existing: &[Value],
    submitted: &[Value],
) -> Result<(), String> {
    let mut remaining = existing
        .iter()
        .filter(|message| message_id(message).is_some())
        .peekable();
    let mut seen = HashSet::new();
    for message in submitted {
        let id =
            message_id(message).ok_or("Session archive contains a reserved message identifier")?;
        if !seen.insert(id) {
            return Err("Session archive contains repeated message IDs".into());
        }
        if remaining.peek().is_some_and(|old| *old == message) {
            remaining.next();
        } else if remaining.peek().is_some() && checkpoint(message).is_none() {
            return Err("Session archive must preserve existing messages and their order".into());
        }
    }
    if remaining.peek().is_some() {
        return Err("Session archive must preserve existing messages and their order".into());
    }
    Ok(())
}

pub(super) fn extend_session_archive(
    conn: &Connection,
    session_id: &str,
    submitted: &[Value],
) -> Result<(), String> {
    conn.execute(
        "DELETE FROM messages WHERE session_id = ?1 AND id = ?2",
        params![session_id, BOOTSTRAP_MESSAGE_ID],
    )
    .map_err(|error| format!("Could not remove obsolete session bootstrap: {error}"))?;
    let existing = {
        let mut statement = conn
            .prepare("SELECT id, message_index FROM messages WHERE session_id = ?1")
            .map_err(|error| format!("Could not read session archive positions: {error}"))?;
        let rows = statement
            .query_map([session_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
            })
            .map_err(|error| format!("Could not read session archive positions: {error}"))?;
        rows.collect::<rusqlite::Result<HashMap<_, _>>>()
            .map_err(|error| format!("Could not read session archive positions: {error}"))?
    };
    let mut left = Vec::new();
    let mut right = Vec::new();
    let mut added = Vec::new();
    for (index, message) in submitted.iter().enumerate() {
        let id =
            message_id(message).ok_or("Session archive contains a reserved message identifier")?;
        let position = index as i64;
        match existing.get(id) {
            Some(&old) if old > position => left.push((id, position)),
            Some(&old) if old < position => right.push((id, position)),
            Some(_) => {}
            None => added.push((index, message)),
        }
    }
    // Existing relative order was checked before entry. Move each row away
    // from its neighbors first to keep UNIQUE(session_id, message_index) true.
    let mut move_row = conn
        .prepare_cached("UPDATE messages SET message_index = ?1 WHERE session_id = ?2 AND id = ?3")
        .map_err(|error| format!("Could not order session archive: {error}"))?;
    for (id, position) in left.into_iter().chain(right.into_iter().rev()) {
        move_row
            .execute(params![position, session_id, id])
            .map_err(|error| format!("Could not order session archive: {error}"))?;
    }
    for (index, message) in added {
        insert_session_message(conn, session_id, index, message)?;
    }
    Ok(())
}

pub(super) fn write_session_context(
    conn: &Connection,
    session_id: &str,
    previous: &SessionContextSnapshot,
    messages: &[Value],
    context_message_ids: &[String],
) -> Result<(), String> {
    let rows: HashMap<&str, &Value> = messages
        .iter()
        .filter_map(|message| message_id(message).map(|id| (id, message)))
        .collect();
    let mut seen = HashSet::new();
    let mut active_checkpoint = None;
    let mut nodes = Vec::with_capacity(context_message_ids.len());
    for (position, id) in context_message_ids.iter().enumerate() {
        let message = rows
            .get(id.as_str())
            .filter(|_| seen.insert(id))
            .ok_or("Session context contains missing or repeated message IDs")?;
        let node_kind = if let Some(payload) = checkpoint(message) {
            if position != 0
                || payload["renderedContent"]
                    .as_str()
                    .is_none_or(str::is_empty)
            {
                return Err("Session context contains an invalid checkpoint".into());
            }
            active_checkpoint = Some((id, payload));
            "checkpoint"
        } else if is_model_message(message) {
            "conversation"
        } else {
            return Err("Session context contains a hidden or non-model message".into());
        };
        nodes.push(ContextSurfaceNodeInput {
            position: position as i64,
            message_id: id.clone(),
            node_kind: node_kind.into(),
        });
    }

    let latest_generation = previous
        .latest
        .as_ref()
        .map(|surface| surface.generation)
        .unwrap_or(0);
    let render_params = previous
        .latest
        .as_ref()
        .map(|surface| surface.render_params_json.as_str())
        .unwrap_or(DEFAULT_RENDER_PARAMS);
    if let Some((checkpoint_id, payload)) = active_checkpoint {
        if Some(checkpoint_id.as_str()) != previous.active_checkpoint.as_deref() {
            return commit_cli_checkpoint(
                conn,
                session_id,
                previous.active_checkpoint.clone(),
                (checkpoint_id, payload),
                latest_generation,
                nodes,
                render_params,
            );
        }
    } else if previous.active_checkpoint.is_some() {
        return Err(
            "Session context must retain its committed checkpoint or supply a new one".into(),
        );
    }

    let generation = previous.active_generation.unwrap_or(latest_generation);
    let now = unix_millis()?;
    if previous.latest.is_none() {
        conn.execute(
            "INSERT INTO context_surfaces (session_id, generation, render_params, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![session_id, generation, render_params, now],
        ).map_err(|error| format!("Could not create session context: {error}"))?;
    }
    conn.execute(
        "DELETE FROM context_surface_nodes WHERE session_id = ?1 AND generation = ?2",
        params![session_id, generation],
    )
    .map_err(|error| format!("Could not replace session context: {error}"))?;
    for node in nodes {
        conn.execute(
            "INSERT INTO context_surface_nodes (session_id, generation, position, message_id, node_kind, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![session_id, generation, node.position, node.message_id, node.node_kind, now],
        ).map_err(|error| format!("Could not save session context node: {error}"))?;
    }
    Ok(())
}

fn commit_cli_checkpoint(
    conn: &Connection,
    session_id: &str,
    parent_checkpoint_message_id: Option<String>,
    checkpoint: (&str, &Value),
    source_generation: i64,
    nodes: Vec<ContextSurfaceNodeInput>,
    render_params: &str,
) -> Result<(), String> {
    let (checkpoint_id, payload) = checkpoint;
    let text = |name: &str| payload[name].as_str().map(str::to_owned);
    let summary = &payload["summaryInfo"];
    let token_stats = &payload["tokenStats"];
    let generation = source_generation
        .checked_add(1)
        .ok_or("Session context generation overflow")?;
    let id = text("compactionId")
        .filter(|id| !id.is_empty())
        .unwrap_or_else(|| format!("cli:{checkpoint_id}"));
    let already_used: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM context_compactions WHERE id = ?1)",
            [&id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Could not check checkpoint identity: {error}"))?;
    if already_used {
        return Err("Session checkpoint identity has already been committed".into());
    }
    commit_context_compaction_in_transaction(
        conn,
        CompactionCommitInput {
            id,
            session_id: session_id.into(),
            trigger: text("trigger").unwrap_or_else(|| "token-limit".into()),
            source_generation,
            target_generation: generation,
            expected_history_revision: None,
            checkpoint_message_id: Some(checkpoint_id.into()),
            parent_checkpoint_message_id,
            source_start_message_id: text("sourceStartMessageId"),
            source_end_message_id: text("sourceEndMessageId"),
            retained_tail_start_message_id: text("retainedTailStartMessageId"),
            source_message_count: payload["sourceMessageCount"].as_i64().unwrap_or(0),
            retained_message_count: payload["retainedMessageCount"]
                .as_i64()
                .unwrap_or_else(|| nodes.len().saturating_sub(1) as i64),
            estimated_tokens_before: token_stats["estimatedTokensBefore"].as_i64(),
            estimated_tokens_after: token_stats["estimatedTokensAfter"].as_i64(),
            source_tokens: token_stats["sourceTokens"].as_i64(),
            checkpoint_tokens: token_stats["checkpointTokens"].as_i64(),
            summary_mode: summary["kind"].as_str().unwrap_or("local-fallback").into(),
            summary_provider: summary["provider"].as_str().map(str::to_owned),
            summary_model: summary["model"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| text("modelName")),
            degraded_reason: summary["failureCode"].as_str().map(str::to_owned),
            created_at: payload["generatedAt"].as_i64().unwrap_or(unix_millis()?),
            nodes,
            render_params_json: render_params.into(),
        },
    )?;
    Ok(())
}

#[test]
fn cli_session_context_preserves_desktop_execution_evidence_only() {
    use super::{
        load_session_snapshot, save_cli_session_snapshot, save_context_surface,
        save_desktop_session,
    };
    use crate::test_helpers::TestWorkspace;
    use serde_json::json;

    let workspace = TestWorkspace::new("cli-carry-forward");
    let ws = workspace.workspace_arg();
    let id = "history".to_owned();
    let metadata = json!({"id": id}).to_string();
    let archive = json!([
        {"id":"user","role":"user","content":"Run tests","timestamp":1},
        {"id":"evidence","role":"assistant","content":"npm test passed","timestamp":2,
         "hidden":true,"synthetic":true,"carryForwardInContext":true},
        {"id":"notice","role":"assistant","content":"Not sent","timestamp":3,
         "hidden":true,"synthetic":true,"carryForwardInContext":false},
        {"id":"hidden","role":"user","content":"Hidden","timestamp":4,"hidden":true},
        {"id":"synthetic-user","role":"user","content":"Internal","timestamp":5,
         "synthetic":true,"carryForwardInContext":true},
        {"id":"orphan","role":"assistant","content":"Old checkpoint","timestamp":6,
         "hidden":true,"synthetic":true,"carryForwardInContext":true,
         "contextCheckpoint":{"renderedContent":"Old checkpoint"}},
    ]);
    let revision = save_desktop_session(
        ws.clone(),
        id.clone(),
        metadata.clone(),
        archive.to_string(),
        None,
    )
    .unwrap();
    let nodes = json!([
        {"position":0,"nodeKind":"conversation","messageId":"user"},
        {"position":1,"nodeKind":"conversation","messageId":"evidence"}
    ]);
    save_context_surface(
        ws.clone(),
        id.clone(),
        0,
        None,
        None,
        "{}".into(),
        nodes.to_string(),
        Some(revision),
    )
    .unwrap();
    let restored = load_session_snapshot(ws.clone(), id.clone()).unwrap();
    let mut ids = vec!["user".to_owned(), "evidence".to_owned()];
    assert_eq!(restored.context_message_ids.as_ref(), Some(&ids));
    let mut archive = archive;
    archive.as_array_mut().unwrap().extend([
        json!({"id":"img","role":"user","content":"[Image from tool read_image]","timestamp":7,
            "metadata":{"toolImage":true},"images":[{"mediaType":"image/png","data":"YWJj"}]}),
        json!({"id":"answer","role":"assistant","content":"Image read","timestamp":8}),
    ]);
    ids.extend(["img".to_owned(), "answer".to_owned()]);
    save_cli_session_snapshot(
        ws.clone(),
        id.clone(),
        metadata,
        archive.to_string(),
        restored.revision,
        restored.context_revision,
        Some(ids.clone()),
    )
    .unwrap();
    let reopened = load_session_snapshot(ws, id).unwrap();
    assert_eq!(reopened.context_message_ids, Some(ids));
    assert_eq!(
        serde_json::from_str::<Value>(&reopened.messages_json).unwrap(),
        archive
    );
}
