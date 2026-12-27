//! Preserve the single-client API for callers outside the shared RPC host.
use super::*;

pub(super) fn default_session() -> &'static McpSession {
    static DEFAULT: OnceLock<McpSession> = OnceLock::new();
    DEFAULT.get_or_init(McpSession::default)
}

pub async fn update_settings(settings: McpSettings) {
    default_session().update_settings(settings).await
}
pub fn resolve_confirmation(
    owner: &SharedEventSink,
    request_id: String,
    approved: bool,
) -> Result<(), String> {
    default_session().resolve_confirmation(owner, request_id, approved)
}
pub async fn list_tools(
    settings: McpSettings,
    refresh: bool,
) -> Result<McpListToolsResult, String> {
    default_session().list_tools(settings, refresh).await
}
pub async fn call_tool(
    event_sink: Option<SharedEventSink>,
    settings: Option<McpSettings>,
    server_id: String,
    tool_name: String,
    arguments: Value,
) -> Result<McpCallToolResult, String> {
    default_session()
        .call_tool(event_sink, settings, server_id, tool_name, arguments)
        .await
}
pub async fn test_server(
    settings: McpSettings,
    server_id: String,
) -> Result<McpTestServerResult, String> {
    default_session().test_server(settings, server_id).await
}
pub async fn list_status(settings: McpSettings) -> Vec<McpServerStatus> {
    default_session().list_status(settings).await
}
pub async fn health_check() -> Vec<String> {
    default_session().health_check().await
}
pub async fn disconnect_server(settings: McpSettings, server_id: String) -> Result<usize, String> {
    default_session()
        .disconnect_server(settings, server_id)
        .await
}
pub async fn disconnect_all() -> Result<usize, String> {
    default_session().disconnect_all().await
}
