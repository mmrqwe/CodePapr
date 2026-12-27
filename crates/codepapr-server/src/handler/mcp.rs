use super::{json_ok, opt_bool, opt_u64, optional, parse_mcp_settings, require_string};
use crate::client::ClientSession;
use codepapr_core::mcp_host;
use serde_json::{json, Value};

pub(super) async fn handle(
    client: &ClientSession,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    // A peer that disconnects while initializing, listing or waiting for a
    // confirmation must not leave a background request holding its session.
    tokio::select! {
        biased;
        _ = client.disconnected() => Err("MCP caller disconnected".into()),
        result = dispatch(client, method, params) => result,
    }
}

async fn dispatch(client: &ClientSession, method: &str, params: &Value) -> Result<Value, String> {
    let mcp = &client.mcp;
    let settings = || parse_mcp_settings(params);
    let id = || require_string(params, "serverId");
    match method {
        "mcp/listTools" => json_ok(
            mcp.list_tools(settings()?, opt_bool(params, "refresh").unwrap_or(false))
                .await?,
        ),
        "mcp/updateSettings" => {
            mcp.update_settings(settings()?).await;
            Ok(json!({ "ok": true }))
        }
        "mcp/callTool" => json_ok(
            mcp.call_tool(
                Some(client.event_sink()),
                optional(params, "settings")?,
                id()?,
                require_string(params, "toolName")?,
                params.get("arguments").cloned().unwrap_or(json!({})),
            )
            .await?,
        ),
        "mcp/listStatus" => json_ok(mcp.list_status(settings()?).await),
        "mcp/disconnectAll" => json_ok(mcp.disconnect_all().await?),
        "mcp/testServer" => json_ok(mcp.test_server(settings()?, id()?).await?),
        "mcp/previewDraft" => json_ok(mcp_host::preview_draft(settings()?, id()?).await?),
        "mcp/previewServer" => json_ok(
            mcp_host::preview_mcp_server(
                require_string(params, "url")?,
                require_string(params, "transport")?,
                opt_u64(params, "timeoutSeconds"),
            )
            .await?,
        ),
        "mcp/disconnectServer" => json_ok(mcp.disconnect_server(settings()?, id()?).await?),
        "mcp/confirmResponse" => {
            mcp.resolve_confirmation(
                &client.event_sink(),
                require_string(params, "requestId")?,
                opt_bool(params, "approved").unwrap_or(false),
            )?;
            Ok(json!({ "ok": true }))
        }
        "mcp/healthCheck" => json_ok(mcp.health_check().await),
        unknown => Err(format!("Unknown JSON-RPC method: {unknown}")),
    }
}
