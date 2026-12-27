//! Verify and extend the raw transcript independently of the compacted model input.
use super::{valid_hex_revision, RunState, SESSION_RPC_TIMEOUT};
use crate::commands::chat::ResolvedLlmConfig;
use crate::rpc_client::{JsonRpcError, RpcClient};
use serde_json::{json, Value};
use std::collections::HashSet;
use tokio::time::timeout;

pub(super) const BOOTSTRAP_MESSAGE_ID: &str = "session-bootstrap";

fn valid_session_message(message: &Value) -> bool {
    message["id"]
        .as_str()
        .is_some_and(|id| !id.trim().is_empty())
        && matches!(
            message["role"].as_str(),
            Some("system" | "user" | "assistant" | "tool" | "error")
        )
        && message["content"].is_string()
        && message["timestamp"].is_i64()
}

fn strip_bootstrap(messages: &mut Vec<Value>) {
    messages.retain(|item| item["id"].as_str() != Some(BOOTSTRAP_MESSAGE_ID));
}

fn read_context_message_ids(value: Option<&Value>) -> Result<Option<Vec<String>>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(ids)) => ids
            .iter()
            .map(|id| {
                id.as_str()
                    .map(str::to_owned)
                    .ok_or("Invalid context message id")
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        _ => Err("Invalid session context projection"),
    }
}

fn valid_context_projection(ids: &[String], archive_ids: &HashSet<&str>) -> bool {
    let mut seen = HashSet::with_capacity(ids.len());
    ids.iter()
        .all(|id| archive_ids.contains(id.as_str()) && seen.insert(id.as_str()))
}

fn place_session_checkpoints(archive: &mut Vec<Value>, ids: &[String], addition_start: usize) {
    let checkpoints: Vec<_> = archive[addition_start..]
        .iter()
        .filter(|row| {
            row["role"] == "assistant" && row["hidden"] == true && row["synthetic"] == true
        })
        .filter_map(|row| {
            let id = row["id"].as_str()?;
            let checkpoint = row["contextCheckpoint"].as_object()?;
            let next = ids
                .iter()
                .position(|active| active == id)
                .and_then(|index| ids.get(index + 1))
                .map(String::as_str)
                .or_else(|| {
                    checkpoint
                        .get("retainedTailStartMessageId")
                        .and_then(Value::as_str)
                })?;
            Some((id.to_owned(), next.to_owned()))
        })
        .collect();
    for (id, next) in checkpoints {
        let from = archive.iter().position(|row| row["id"] == id);
        let to = archive.iter().position(|row| row["id"] == next);
        if let (Some(from), Some(to)) = (from, to) {
            if to < from {
                let row = archive.remove(from);
                archive.insert(to, row);
            }
        }
    }
}

impl RunState {
    /// The runtime log can drop folded messages. Only raw additions can
    /// extend the saved transcript, while the projection selects model input.
    pub(super) fn absorb_result_messages(&mut self, message: &Value) {
        let compacted = message["compacted"].as_bool() == Some(true);
        let Ok(context_ids) = read_context_message_ids(message.get("contextMessageIds")) else {
            return;
        };
        if (compacted || self.context_message_ids.is_some()) && context_ids.is_none() {
            return;
        }
        let archive_delta = match message.get("archiveMessages") {
            Some(delta) => delta.as_array(),
            None if !compacted && context_ids.is_none() => message["deltaMessages"].as_array(),
            None => None,
        };
        let Some(messages) = archive_delta else {
            return;
        };
        if !messages.iter().all(valid_session_message) {
            return;
        }
        let mut messages = messages.clone();
        strip_bootstrap(&mut messages);
        if messages.is_empty() {
            return;
        }
        let mut archive_ids: HashSet<_> = self
            .session_mirror
            .iter()
            .filter_map(|row| row["id"].as_str())
            .collect();
        if !messages
            .iter()
            .all(|row| row["id"].as_str().is_some_and(|id| archive_ids.insert(id)))
        {
            return;
        }
        if context_ids
            .as_ref()
            .is_some_and(|ids| !valid_context_projection(ids, &archive_ids))
        {
            return;
        }
        let addition_start = self.session_mirror.len();
        self.session_mirror.extend(messages);
        if let Some(ids) = &context_ids {
            place_session_checkpoints(&mut self.session_mirror, ids, addition_start);
        }
        self.context_message_ids = context_ids;
        self.has_history_update = true;
    }
}

pub(super) struct SessionHistorySnapshot {
    pub(super) messages: Vec<Value>,
    pub(super) revision: Option<String>,
    pub(super) context_message_ids: Option<Vec<String>>,
    pub(super) context_revision: Option<String>,
}

pub(super) async fn load_session_history(
    client: &RpcClient,
    workspace: &str,
    session_id: &str,
) -> Result<SessionHistorySnapshot, Box<dyn std::error::Error>> {
    if session_id.trim().is_empty() {
        return Err("Session id cannot be blank".into());
    }
    let response = timeout(
        SESSION_RPC_TIMEOUT,
        client.call(
            "db/loadSessionSnapshot",
            json!({ "workspacePath": workspace, "sessionId": session_id }),
        ),
    )
    .await
    .map_err(|_| "Timed out loading the session")??;
    Ok(parse_session_history(&response)?)
}

pub(super) fn parse_session_history(
    response: &Value,
) -> Result<SessionHistorySnapshot, &'static str> {
    let revision = match response.get("revision") {
        Some(Value::Null) => None,
        Some(Value::String(value)) if valid_hex_revision(value) => Some(value.clone()),
        _ => return Err("Host returned a missing or invalid session revision"),
    };
    let context_revision = match response.get("contextRevision") {
        None => None,
        Some(Value::String(value)) if valid_hex_revision(value) => Some(value.clone()),
        _ => return Err("Host returned an invalid session context revision"),
    };
    let raw = response["messagesJson"]
        .as_str()
        .ok_or("Host returned no session history document")?;
    let mut messages: Vec<Value> = serde_json::from_str(raw)
        .map_err(|_| "Host returned a malformed session history document")?;
    if (revision.is_none() && !messages.is_empty()) || !messages.iter().all(valid_session_message) {
        return Err("Host returned an inconsistent or malformed session history snapshot");
    }
    strip_bootstrap(&mut messages);
    let archive_ids: HashSet<_> = messages
        .iter()
        .filter_map(|row| row["id"].as_str())
        .collect();
    let context_message_ids = read_context_message_ids(response.get("contextMessageIds"))?;
    if archive_ids.len() != messages.len()
        || context_message_ids.as_ref().is_some_and(|ids| {
            revision.is_none()
                || context_revision.is_none()
                || !valid_context_projection(ids, &archive_ids)
        })
    {
        return Err("Host returned an inconsistent session context snapshot");
    }
    Ok(SessionHistorySnapshot {
        messages,
        revision,
        context_message_ids,
        context_revision,
    })
}

pub(super) enum SessionWriteError {
    Conflict,
    Failed(String),
}

pub(super) async fn persist_session_history(
    client: &RpcClient,
    workspace: &str,
    config: &ResolvedLlmConfig,
    session_id: &str,
    state: &RunState,
    expected_revision: Option<&str>,
    expected_context_revision: Option<&str>,
) -> Result<(), SessionWriteError> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let session = json!({
        "id": session_id,
        "name": session_id,
        "provider": config.provider,
        "model": config.model,
        "createdAt": now_ms,
        "updatedAt": now_ms,
    });
    let messages_json = serde_json::to_string(&state.session_mirror)
        .map_err(|error| SessionWriteError::Failed(error.to_string()))?;
    let mut params = json!({
        "workspacePath": workspace,
        "sessionId": session_id,
        "sessionJson": session.to_string(),
        "expectedRevision": expected_revision,
    });
    params["messagesJson"] = Value::String(messages_json);
    if let Some(revision) = expected_context_revision {
        params["expectedContextRevision"] = json!(revision);
    } else if state.context_message_ids.is_some() {
        return Err(SessionWriteError::Failed(
            "The host cannot save a session context projection".into(),
        ));
    }
    if let Some(ids) = &state.context_message_ids {
        params["contextMessageIds"] = json!(ids);
    }
    match timeout(
        SESSION_RPC_TIMEOUT,
        client.call("db/saveSessionSnapshot", params),
    )
    .await
    .map_err(|_| {
        SessionWriteError::Failed(
            "Timed out waiting for the host. The write outcome is unknown.".into(),
        )
    })? {
        Ok(response) if response["ok"].as_bool() == Some(true) => Ok(()),
        Ok(_) => Err(SessionWriteError::Failed(
            "Host did not confirm session save".into(),
        )),
        Err(error)
            if error
                .downcast_ref::<JsonRpcError>()
                .is_some_and(|rpc| rpc.message == "session-history-conflict") =>
        {
            Err(SessionWriteError::Conflict)
        }
        Err(error) => Err(SessionWriteError::Failed(error.to_string())),
    }
}
