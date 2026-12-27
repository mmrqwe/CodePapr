pub mod chat;
pub mod doctor;
pub mod fs;
pub mod git;
mod input;
pub mod lsp;
pub mod ping;
pub mod run;
pub mod server;
pub mod shell;
pub mod status;

/// The host consumes supported tool requests before they reach the CLI.
/// Answer any future desktop-only request so its worker never hangs on IPC.
async fn reject_unhandled_tool(
    client: &crate::rpc_client::RpcClient,
    runtime_id: &str,
    message: &serde_json::Value,
) -> Result<(), Box<dyn std::error::Error>> {
    use serde_json::json;
    let name = message["toolName"].as_str().unwrap_or("unknown");
    let response = json!({
        "type": "tool-response",
        "payload": {
            "requestId": message["requestId"],
            "toolRequestId": message["toolRequestId"],
            "success": false,
            "error": format!("Tool {name} is not available in the CLI"),
        }
    });
    client.call("agent/send", json!({
        "runtimeId": runtime_id,
        "line": serde_json::to_string(&response)?,
    })).await?;
    Ok(())
}
