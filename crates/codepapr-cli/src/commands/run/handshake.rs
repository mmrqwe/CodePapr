//! Capability negotiation has its own timeout, independent of the user's run budget.
use super::memory::load_project_memory;
use super::{runtime_exit_error, send_frame, turn, HOST_RPC_TIMEOUT, MEMORY_RPC_TIMEOUT};
use crate::commands::chat::ResolvedLlmConfig;
use crate::rpc_client::{JsonRpcNotification, RpcClient};
use serde_json::{json, Value};
use std::time::Duration;
use tokio::sync::mpsc;
use tokio::time::timeout;

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);

pub(super) async fn start(
    client: &RpcClient,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    workspace: &str,
    payload: Value,
    allow_project_memory: bool,
) -> Result<(String, Vec<String>, bool), String> {
    let reply = timeout(HOST_RPC_TIMEOUT, client.call("agent/start", json!({})))
        .await
        .map_err(|_| "Timed out starting the agent")?
        .map_err(|err| err.to_string())?;
    let runtime_id = reply["runtimeId"]
        .as_str()
        .ok_or("agent/start returned no runtimeId")?;
    match initialize(
        client,
        runtime_id,
        event_rx,
        workspace,
        payload,
        allow_project_memory,
    )
    .await
    {
        Ok((names, memory)) => Ok((runtime_id.to_owned(), names, memory)),
        Err(error) => {
            turn::stop(client, runtime_id).await;
            Err(error)
        }
    }
}

async fn initialize(
    client: &RpcClient,
    runtime_id: &str,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    workspace: &str,
    mut payload: Value,
    allow_project_memory: bool,
) -> Result<(Vec<String>, bool), String> {
    exchange(client, event_rx, runtime_id, &json!({"type":"harness/ping"}), "harness-pong")
        .await
        .map_err(|err| format!(
            "{err}: sidecar lacks harness capability. Build it first: npm run build:sidecar (and upgrade codepapr-server). NOT falling back to the legacy tool table."
        ))?;

    if allow_project_memory
        && payload["settingsOverride"]["agentToolProfile"].as_str() != Some("minimal")
    {
        match timeout(MEMORY_RPC_TIMEOUT, load_project_memory(client, workspace)).await {
            Ok(Ok(content)) => payload["memorySection"] = json!(content),
            _ => eprintln!(
                "warning: project memory could not be read; continuing with the available context"
            ),
        }
    }
    payload["memoryMaintenance"] = json!(allow_project_memory);
    let ready = exchange(
        client,
        event_rx,
        runtime_id,
        &json!({"type":"harness/init", "payload":payload}),
        "harness-ready",
    )
    .await
    .map_err(|err| format!("harness/init handshake failed: {err}"))?;
    let names = ready["toolNames"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect();
    Ok((
        names,
        allow_project_memory && ready["memoryMaintenance"] == true,
    ))
}

async fn exchange(
    client: &RpcClient,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    runtime_id: &str,
    frame: &Value,
    expected: &str,
) -> Result<Value, String> {
    timeout(HANDSHAKE_TIMEOUT, async {
        send_frame(client, runtime_id, frame)
            .await
            .map_err(|err| err.to_string())?;
        wait_for_frame(event_rx, runtime_id, expected).await
    })
    .await
    .map_err(|_| format!("timed out waiting for {expected}"))?
}

pub(super) async fn wait_for_frame(
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    runtime_id: &str,
    expected: &str,
) -> Result<Value, String> {
    while let Some(mut notif) = event_rx.recv().await {
        if notif.method != "event" {
            continue;
        }
        let event_name = notif.params["event"].as_str().unwrap_or("");
        let payload = &notif.params["payload"];
        if payload["runtimeId"]
            .as_str()
            .is_some_and(|id| !id.is_empty() && id != runtime_id)
        {
            continue;
        }
        if let Some(error) = runtime_exit_error(event_name, payload, runtime_id) {
            return Err(error);
        }
        if event_name != "agent-runtime://frame" {
            continue;
        }
        let Some(message) = notif
            .params
            .get_mut("payload")
            .and_then(|p| p.get_mut("message"))
        else {
            continue;
        };
        if message["type"] == expected {
            return Ok(message.take());
        }
        if message["type"] == "error" {
            let error = message["error"].as_str().unwrap_or("unknown");
            return Err(format!("sidecar error during handshake: {error}"));
        }
    }
    Err("server disconnected during harness handshake".into())
}

/// settingsOverride = desktop's saved settings as the base (same object the
/// desktop agent runtime boots from), with provider resolution applied on
/// top. Without this the harness would start from stock defaults whose
/// thinking/tool-round settings may not match the user's model (real-world
/// 4xx seen with `thinking` on response-format endpoints).
pub(super) fn harness_settings_override(
    config: &ResolvedLlmConfig,
    saved: Option<&Value>,
) -> Value {
    let mut base = match saved {
        Some(Value::Object(map)) => map.clone(),
        _ => serde_json::Map::new(),
    };
    if !config.matches_saved_route(saved) {
        base.remove("extraHeaders");
        base.remove("requestBodyOverrides");
    }
    config.apply_model_options(saved, &mut base);
    config.apply_route_overrides(saved, &mut base);
    Value::Object(base)
}

/// CLI explicit `--tools-preset` wins over the saved desktop `agentToolProfile`
/// (evaluation convenience); when omitted the saved/default value flows through.
pub(super) fn apply_tools_preset(mut override_: Value, preset: Option<&str>) -> Value {
    if let Some(preset) = preset {
        override_["agentToolProfile"] = json!(preset);
    }
    override_
}
