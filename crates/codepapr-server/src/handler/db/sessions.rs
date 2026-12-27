//! Transactional session writes and reads run on the database worker.
use super::ack;
use crate::handler::{json_ok, params::*, ServerContext};
use codepapr_core::db;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) fn handle(
    ctx: &Arc<ServerContext>,
    method: &str,
    mut params: Value,
) -> Result<Value, String> {
    match method {
        "db/saveSession" => {
            db::save_session(
                require_workspace(ctx, &params)?,
                take_string(&mut params, "sessionJson")?,
            )?;
            ack()
        }
        "db/updateSession" => {
            let workspace = require_workspace(ctx, &params)?;
            let session_json = take_string(&mut params, "sessionJson")?;
            db::update_session(workspace, session_json)?;
            ack()
        }
        "db/loadSessions" => json_ok(db::load_sessions(require_workspace(ctx, &params)?)?),
        "db/loadArchivedSessions" => json_ok(db::load_archived_sessions(require_workspace(
            ctx, &params,
        )?)?),
        "db/setSessionCharacter" => {
            let workspace = require_workspace(ctx, &params)?;
            let session_id = require_string(&params, "sessionId")?;
            let expected_created_at = pget(&params, "expectedCreatedAt")
                .and_then(Value::as_i64)
                .ok_or("expectedCreatedAt must be an integer")?;
            let character_id = match pget(&params, "characterId") {
                Some(Value::String(id)) => Some(id.clone()),
                Some(Value::Null) => None,
                _ => return Err("characterId must be a string or null".into()),
            };
            db::set_session_character(workspace, session_id, expected_created_at, character_id)?;
            ack()
        }
        "db/clearSessionCharacterBindings" => {
            let workspace = require_workspace(ctx, &params)?;
            let character_id = require_string(&params, "characterId")?;
            db::clear_session_character_bindings(workspace, character_id)?;
            ack()
        }
        "db/archiveSession" => {
            db::archive_session(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
            )?;
            ack()
        }
        "db/restoreSession" => {
            db::restore_session(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
            )?;
            ack()
        }
        "db/deleteSession" => {
            db::delete_session(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
            )?;
            ack()
        }
        "db/deleteDesktopSession" => {
            let workspace = require_workspace(ctx, &params)?;
            let session = require_string(&params, "sessionId")?;
            let guard: db::DesktopDeleteGuard =
                serde::Deserialize::deserialize(&params["guard"])
                    .map_err(|err| format!("Invalid session deletion: {err}"))?;
            let restore_revision = db::delete_desktop_session(workspace, session, guard)?;
            Ok(json!({ "restoreRevision": restore_revision }))
        }
        "db/saveMessageBatch" => {
            db::save_message_batch(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
                take_string(&mut params, "messagesJson")?,
            )?;
            ack()
        }
        "db/loadSessionMessages" => json_ok(db::load_session_messages(
            require_workspace(ctx, &params)?,
            require_string(&params, "sessionId")?,
        )?),
        "db/loadSessionSnapshot" => {
            let workspace = require_workspace(ctx, &params)?;
            let session_id = require_string(&params, "sessionId")?;
            let snapshot = db::load_session_snapshot(workspace, session_id)?;
            json_ok(snapshot)
        }
        "db/saveSessionSnapshot" => {
            let expected_revision = parse_session_revision(&params, "expectedRevision", false)?;
            let expected_context_revision =
                parse_session_revision(&params, "expectedContextRevision", true)?;
            let context_message_ids = string_list(&params, "contextMessageIds")?;
            if context_message_ids.is_some() && expected_context_revision.is_none() {
                return Err(
                    "expectedContextRevision is required when saving session context".into(),
                );
            }
            let workspace = require_workspace(ctx, &params)?;
            let session_id = require_string(&params, "sessionId")?;
            let session_json = take_string(&mut params, "sessionJson")?;
            let messages_json = take_string(&mut params, "messagesJson")?;
            if let Some(expected_context_revision) = expected_context_revision {
                db::save_cli_session_snapshot(
                    workspace,
                    session_id,
                    session_json,
                    messages_json,
                    expected_revision,
                    expected_context_revision,
                    context_message_ids,
                )
            } else {
                db::save_session_snapshot(
                    workspace,
                    session_id,
                    session_json,
                    messages_json,
                    expected_revision,
                )
            }?;
            ack()
        }
        "db/saveDesktopSession" | "db/saveDesktopSessionWithRestore" => {
            let expected_revision = parse_session_revision(&params, "expectedRevision", false)?;
            let restore: Option<db::RestoreHistoryUpdate> =
                serde::Deserialize::deserialize(&params["restoreHistory"])
                    .map_err(|err| format!("Invalid restore history update: {err}"))?;
            if method == "db/saveDesktopSessionWithRestore" && restore.is_none() {
                return Err("Missing restore history update".into());
            }
            let workspace = require_workspace(ctx, &params)?;
            let session_id = require_string(&params, "sessionId")?;
            let session_json = take_string(&mut params, "sessionJson")?;
            let messages_json = take_string(&mut params, "messagesJson")?;
            let revision = db::save_desktop_session_with_restore(
                workspace,
                session_id,
                session_json,
                messages_json,
                expected_revision,
                restore,
            )?;
            Ok(json!({ "revision": revision }))
        }
        "db/saveRestoreHistory" => {
            let workspace = require_workspace(ctx, &params)?;
            let restore: db::RestoreHistoryUpdate =
                serde::Deserialize::deserialize(&params["restoreHistory"])
                    .map_err(|err| format!("Invalid restore history update: {err}"))?;
            restore.save(workspace)?;
            ack()
        }
        "db/loadAllSessionMessages" => json_ok(db::load_all_session_messages(require_workspace(
            ctx, &params,
        )?)?),
        "db/loadContextSurface" => json_ok(db::load_context_surface(
            require_workspace(ctx, &params)?,
            require_string(&params, "sessionId")?,
            opt_i64(&params, "generation"),
        )?),
        "db/saveContextSurface" => {
            let workspace = require_workspace(ctx, &params)?;
            let session_id = require_string(&params, "sessionId")?;
            let revision = parse_session_revision(&params, "expectedHistoryRevision", true)?;
            db::save_context_surface(
                workspace,
                session_id,
                require_generation(&params, "generation")?,
                opt_i64(&params, "parentGeneration"),
                opt_string(&params, "compactionId"),
                take_string(&mut params, "renderParamsJson")?,
                take_string(&mut params, "nodesJson")?,
                revision,
            )?;
            ack()
        }
        "db/discardContextSurfacesFromGeneration" => {
            db::discard_context_surfaces_from_generation(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
                require_generation(&params, "fromGeneration")?,
            )?;
            ack()
        }
        "db/commitContextCompaction" => {
            let workspace = require_workspace(ctx, &params)?;
            let request_json = take_string(&mut params, "requestJson")?;
            json_ok(db::commit_context_compaction(workspace, request_json)?)
        }
        "db/markContextCompactionFailed" => {
            db::mark_context_compaction_failed(
                require_workspace(ctx, &params)?,
                take_string(&mut params, "failureJson")?,
            )?;
            ack()
        }
        "db/loadContextCompactions" => json_ok(db::load_context_compactions(
            require_workspace(ctx, &params)?,
            require_string(&params, "sessionId")?,
            opt_i64(&params, "limit"),
        )?),
        "db/saveCheckpointRecord" => {
            db::save_checkpoint_record(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
                require_string(&params, "messageId")?,
                require_string(&params, "sha")?,
                require_string(&params, "label")?,
                opt_i64(&params, "fileCount").unwrap_or(0),
            )?;
            ack()
        }
        "db/loadCheckpointRecords" => json_ok(db::load_checkpoint_records(
            require_workspace(ctx, &params)?,
            opt_string(&params, "sessionId"),
        )?),
        "db/deleteCheckpointByMessage" => {
            db::delete_checkpoint_by_message(
                require_workspace(ctx, &params)?,
                require_string(&params, "messageId")?,
            )?;
            ack()
        }
        "db/deleteCheckpointsForSession" => {
            db::delete_checkpoints_for_session(
                require_workspace(ctx, &params)?,
                require_string(&params, "sessionId")?,
            )?;
            ack()
        }
        unknown => Err(format!("Unknown JSON-RPC method: {unknown}")),
    }
}
