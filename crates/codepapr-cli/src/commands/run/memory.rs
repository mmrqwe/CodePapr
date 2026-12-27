//! Project memory operations requested by the sidecar during a turn or after its result.
use super::{send_frame, valid_hex_revision};
use crate::rpc_client::{JsonRpcError, RpcClient};
use serde_json::{json, Value};
use std::time::Duration;

/// Read complete project memory through the host for the session bootstrap.
pub(super) async fn load_project_memory(
    client: &RpcClient,
    workspace: &str,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    let result = client
        .call("fs/readMemoryFile", json!({ "workspacePath": workspace }))
        .await?;
    match result {
        Value::Null => Ok(None),
        Value::String(content) => Ok(Some(content)),
        _ => Err("Invalid project memory response".into()),
    }
}

pub(super) fn latest_user_turn_is_roleplay(messages: &[Value]) -> bool {
    messages
        .iter()
        .rev()
        .find(|message| {
            message["role"].as_str() == Some("user")
                && message["synthetic"].as_bool() != Some(true)
                && message["hidden"].as_bool() != Some(true)
                && message["contextCheckpoint"].is_null()
                && message["metadata"]["contextCheckpoint"].is_null()
                && !is_tool_image_history_row(message)
        })
        .is_some_and(|message| message["projectMemoryScope"].as_str() == Some("roleplay"))
}

fn is_tool_image_history_row(message: &Value) -> bool {
    if message["metadata"]["toolImage"] == true {
        return true;
    }
    message["images"]
        .as_array()
        .is_some_and(|images| !images.is_empty())
        && message["content"]
            .as_str()
            .and_then(|text| text.strip_prefix("[Image from tool "))
            .and_then(|text| text.strip_suffix(']'))
            .is_some_and(|name| !name.is_empty() && !name.contains([']', '\r', '\n']))
}

pub(super) fn memory_read_reply(response: Value) -> Value {
    match response {
        // Older external hosts return just the project memory text.
        Value::Null | Value::String(_) => json!({ "ok": true, "content": response }),
        Value::Object(ref fields)
            if fields
                .get("content")
                .is_some_and(|value| value.is_null() || value.is_string())
                && fields
                    .get("revision")
                    .and_then(Value::as_str)
                    .is_some_and(valid_hex_revision) =>
        {
            json!({ "ok": true, "content": response["content"], "revision": response["revision"] })
        }
        _ => json!({ "ok": false, "reason": "unavailable" }),
    }
}

pub(super) async fn answer_memory_request(
    client: &RpcClient,
    runtime_id: &str,
    workspace: &str,
    request_id: &str,
    frame: &Value,
    rpc_timeout: Duration,
) -> Result<(), Box<dyn std::error::Error>> {
    let operation_id = frame
        .get("operationId")
        .and_then(Value::as_str)
        .ok_or("missing memory operation id")?;
    let operation = &frame["operation"];
    let reply = match operation["kind"].as_str() {
        Some("read") => match client
            .call(
                "fs/readMemoryFile",
                json!({
                    "workspacePath": workspace,
                    "withRevision": true,
                }),
            )
            .await
        {
            Ok(response) => memory_read_reply(response),
            Err(_) => json!({ "ok": false, "reason": "unavailable" }),
        },
        Some("write") => {
            let content = operation["content"]
                .as_str()
                .filter(|text| text.len() <= 64_000);
            let expected = operation.get("expectedContent").filter(|value| {
                value.is_null() || value.as_str().is_some_and(|text| text.len() <= 64_000)
            });
            let deadline = operation
                .get("deadlineUnixMs")
                .map(|value| value.as_i64().filter(|deadline| *deadline > 0).ok_or(()))
                .transpose();
            let revision = operation
                .get("expectedRevision")
                .map(|value| {
                    value
                        .as_str()
                        .filter(|revision| valid_hex_revision(revision))
                        .ok_or(())
                })
                .transpose();
            if let (Some(content), Some(expected), Ok(deadline), Ok(revision)) =
                (content, expected, deadline, revision)
            {
                // The host must abandon a queued write when this process stops waiting for it.
                let rpc_deadline = codepapr_core::shared::unix_millis()?
                    .saturating_add(rpc_timeout.as_millis() as i64);
                let mut expectation = json!({
                    "content": expected,
                    "deadlineUnixMs": deadline.map_or(rpc_deadline, |deadline| deadline.min(rpc_deadline)),
                });
                if let Some(revision) = revision {
                    expectation["revision"] = json!(revision);
                }
                match client
                    .call(
                        "fs/writeTextFile",
                        json!({
                            "workspacePath": workspace,
                            "relativePath": ".CodePapr/MEMORY.md",
                            "content": content,
                            "expectedMemory": expectation,
                        }),
                    )
                    .await
                {
                    Ok(_) => json!({ "ok": true }),
                    Err(error)
                        if error
                            .downcast_ref::<JsonRpcError>()
                            .is_some_and(|rpc| rpc.message == "memory-write-conflict") =>
                    {
                        json!({ "ok": false, "reason": "conflict" })
                    }
                    Err(error)
                        if error
                            .downcast_ref::<JsonRpcError>()
                            .is_some_and(|rpc| rpc.message == "memory-write-expired") =>
                    {
                        json!({ "ok": false, "reason": "expired" })
                    }
                    Err(_) => json!({ "ok": false, "reason": "unavailable" }),
                }
            } else {
                json!({ "ok": false, "reason": "unavailable" })
            }
        }
        _ => json!({ "ok": false, "reason": "unavailable" }),
    };
    send_frame(
        client,
        runtime_id,
        &json!({
            "type": "harness/memory-response",
            "requestId": request_id,
            "operationId": operation_id,
            "reply": reply,
        }),
    )
    .await
}
