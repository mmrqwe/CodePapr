#![forbid(unsafe_code)]

use rmcp::{
    model::{CallToolRequestParams, Tool},
    object,
    service::RunningService,
    transport::{
        streamable_http_client::StreamableHttpClientTransportConfig, ConfigureCommandExt,
        TokioChildProcess,
    },
    RoleClient, ServiceExt,
};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::HashMap,
    env, fs,
    future::Future,
    path::{Path, PathBuf},
    sync::{Arc, OnceLock},
    time::Duration,
};
use crate::events::SharedEventSink;
use crate::mcp_sse;
use crate::shell::process_tree::background_command;
use tokio::{process::Command, sync::Mutex as AsyncMutex};
use futures_util::future::join_all;

mod connections;
mod session;
mod standalone;
pub use connections::disconnect_all_blocking;
pub use standalone::{
    call_tool, disconnect_all, disconnect_server, health_check, list_status, list_tools,
    resolve_confirmation, test_server, update_settings,
};
use standalone::default_session;

#[path = "mcp_duckduckgo.rs"]
mod mcp_duckduckgo;

const DEFAULT_RESULT_MAX_BYTES: usize = 200_000;
pub const MCP_CONFIRM_REQUEST_EVENT: &str = "mcp-confirm-request";
pub const MCP_CONFIRM_CANCEL_EVENT: &str = "mcp-confirm-cancel";

pub(crate) type McpRunningClient = RunningService<RoleClient, ()>;
pub(crate) type SharedMcpClient = Arc<McpRunningClient>;

static EXPANDED_PATH_CACHE: OnceLock<String> = OnceLock::new();

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpConfirmRequest {
    pub request_id: String,
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub arguments: Value,
}

struct Confirmation {
    server: Arc<McpServerConfig>,
    owner: SharedEventSink,
    sender: tokio::sync::oneshot::Sender<bool>,
}

type ConfirmationMap = HashMap<String, Confirmation>;

/// Each server connection owns its MCP state. Dropping the session releases
/// its remaining peers without affecting a different desktop or CLI client.
#[derive(Default)]
pub struct McpSession {
    settings: AsyncMutex<Option<McpSettings>>,
    pending: std::sync::Mutex<ConfirmationMap>,
    clients: std::sync::Mutex<connections::Clients>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpSettings {
    pub enabled: bool,
    pub expose_tools: bool,
    pub result_max_bytes: Option<usize>,
    pub servers: Vec<McpServerConfig>,
}

impl McpSettings {
    fn contains_active(&self, server: &McpServerConfig) -> bool {
        self.enabled && self.expose_tools && server.enabled && self.servers.contains(server)
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct McpServerConfig {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub category: String,
    pub transport: String,
    pub command: String,
    pub args: Vec<String>,
    pub url: String,
    pub env: HashMap<String, String>,
    pub headers: HashMap<String, String>,
    pub allowed_tools: Vec<String>,
    pub denied_tools: Vec<String>,
    #[serde(default)]
    pub force_mutating: Vec<String>,
    #[serde(default)]
    pub force_readonly: Vec<String>,
    pub permission_mode: String,
    pub require_confirmation: bool,
    pub timeout_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolInfo {
    pub server_id: String,
    pub server_name: String,
    pub tool_name: String,
    pub display_name: String,
    pub description: String,
    pub input_schema: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerError {
    pub server_id: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpListToolsResult {
    pub tools: Vec<McpToolInfo>,
    pub errors: Vec<McpServerError>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpCallToolResult {
    pub server_id: String,
    pub tool_name: String,
    pub result: Value,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpTestServerResult {
    pub server_id: String,
    pub server_name: String,
    pub success: bool,
    pub tool_count: usize,
    pub filtered_count: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpToolPreviewItem {
    pub name: String,
    pub description: String,
    pub input_schema: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpPreviewResult {
    pub success: bool,
    pub url: String,
    pub server_name: String,
    pub tool_count: usize,
    pub tools: Vec<McpToolPreviewItem>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerStatus {
    pub server_id: String,
    pub server_name: String,
    pub enabled: bool,
    pub connected: bool,
    pub transport: String,
    pub permission_mode: String,
}

fn sanitize_name_part(value: &str) -> String {
    let mut out = String::new();
    for ch in value.trim().chars() {
        if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
            out.push(ch);
        } else {
            out.push('_');
        }
    }
    let trimmed = out.trim_matches('_').to_string();
    if trimmed.is_empty() {
        "tool".to_string()
    } else {
        trimmed
    }
}

fn build_display_name(server_id: &str, tool_name: &str) -> String {
    format!(
        "mcp__{}__{}",
        sanitize_name_part(server_id),
        sanitize_name_part(tool_name)
    )
}

fn expanded_path() -> String {
    EXPANDED_PATH_CACHE
        .get_or_init(|| {
            #[cfg(target_os = "macos")]
            {
                if let Ok(output) = std::process::Command::new("/usr/libexec/path_helper")
                    .arg("-s")
                    .output()
                {
                    let stdout = String::from_utf8_lossy(&output.stdout);
                    if let Some(line) = stdout.lines().find(|line| line.starts_with("PATH=")) {
                        let shell_path = line
                            .strip_prefix("PATH=")
                            .unwrap_or("")
                            .trim_matches('"')
                            .trim_matches('\'');
                        if !shell_path.is_empty() {
                            let home = env::var("HOME").unwrap_or_default();
                            let mut paths: Vec<PathBuf> = env::split_paths(shell_path)
                                .map(|path| {
                                    let s = path.to_string_lossy().to_string();
                                    if s.starts_with('~') {
                                        PathBuf::from(s.replacen('~', &home, 1))
                                    } else {
                                        path
                                    }
                                })
                                .collect();
                            append_common_command_dirs(&mut paths);
                            return join_paths_or_current(paths);
                        }
                    }
                }
            }

            let mut paths: Vec<PathBuf> = env::var_os("PATH")
                .map(|value| env::split_paths(&value).collect())
                .unwrap_or_default();
            append_common_command_dirs(&mut paths);
            join_paths_or_current(paths)
        })
        .clone()
}

fn join_paths_or_current(paths: Vec<PathBuf>) -> String {
    env::join_paths(paths)
        .map(|value| value.to_string_lossy().to_string())
        .unwrap_or_else(|_| env::var("PATH").unwrap_or_default())
}

fn append_if_dir(paths: &mut Vec<PathBuf>, path: impl Into<PathBuf>) {
    let path = path.into();
    if path.is_dir() && !paths.iter().any(|existing| existing == &path) {
        paths.push(path);
    }
}

fn append_common_command_dirs(paths: &mut Vec<PathBuf>) {
    #[cfg(target_os = "macos")]
    {
        append_if_dir(paths, "/opt/homebrew/bin");
        append_if_dir(paths, "/usr/local/bin");
        append_if_dir(paths, "/usr/bin");
        append_if_dir(paths, "/bin");
    }
    if let Ok(home) = env::var("HOME").or_else(|_| env::var("USERPROFILE")) {
        let home = Path::new(&home);
        append_if_dir(paths, home.join(".volta/bin"));
        append_if_dir(paths, home.join(".fnm"));
        append_if_dir(paths, home.join(".local/bin"));
        append_if_dir(paths, home.join(".cargo/bin"));
        if let Ok(entries) = fs::read_dir(home.join(".nvm/versions/node")) {
            let mut node_bins: Vec<PathBuf> = entries
                .flatten()
                .map(|entry| entry.path().join("bin"))
                .filter(|path| path.is_dir())
                .collect();
            node_bins.sort();
            for path in node_bins.into_iter().rev() {
                append_if_dir(paths, path);
            }
        }
    }
}

fn resolve_command(command: &str) -> Result<String, String> {
    let trimmed = command.trim();
    if trimmed.contains('/') || trimmed.contains('\\') {
        return executable_at(Path::new(trimmed))
            .map(|path| path.to_string_lossy().into_owned())
            .ok_or_else(|| format!("MCP command not found at path: {trimmed}"));
    }
    for dir in env::split_paths(&expanded_path()) {
        if let Some(path) = executable_at(&dir.join(trimmed)) {
            return Ok(path.to_string_lossy().into_owned());
        }
    }
    Err(format!(
        "MCP command not found: '{trimmed}' is not installed or not in PATH"
    ))
}

#[cfg(not(windows))]
fn executable_at(path: &Path) -> Option<PathBuf> {
    path.is_file().then(|| path.to_path_buf())
}

#[cfg(windows)]
fn executable_at(path: &Path) -> Option<PathBuf> {
    use std::io::Read;

    const EXTENSIONS: &[&str] = &["exe", "com", "cmd", "bat"];
    if let Some(extension) = path.extension().and_then(|ext| ext.to_str()) {
        if EXTENSIONS
            .iter()
            .any(|ext| ext.eq_ignore_ascii_case(extension))
        {
            return path.is_file().then(|| path.to_path_buf());
        }
    }
    for ext in EXTENSIONS {
        let mut candidate = path.as_os_str().to_os_string();
        candidate.push(".");
        candidate.push(ext);
        let candidate = PathBuf::from(candidate);
        if candidate.is_file() {
            return Some(candidate);
        }
    }

    // npm installs a Bash script beside npx.cmd. Only a native executable can
    // be launched directly without a recognized Windows extension.
    let mut signature = [0; 2];
    fs::File::open(path).ok()?.read_exact(&mut signature).ok()?;
    (signature == *b"MZ").then(|| path.to_path_buf())
}

fn server_cache_key(server: &McpServerConfig) -> String {
    let mut env: Vec<_> = server.env.iter().collect();
    env.sort_by(|left, right| left.0.cmp(right.0));
    let env_key = env
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("\u{1f}");
    let mut headers: Vec<_> = server.headers.iter().collect();
    headers.sort_by(|left, right| left.0.cmp(right.0));
    let headers_key = headers
        .into_iter()
        .map(|(key, value)| format!("{key}={value}"))
        .collect::<Vec<_>>()
        .join("\u{1f}");
    format!(
        "{}\u{1e}{}\u{1e}{}\u{1e}{}\u{1e}{}\u{1e}{}\u{1e}{}",
        sanitize_name_part(&server.id),
        server.transport,
        server.command,
        server.args.join("\u{1f}"),
        server.url,
        env_key,
        headers_key,
    )
}

fn matches_pattern(pattern: &str, value: &str) -> bool {
    let pattern = pattern.trim();
    if pattern.is_empty() {
        return false;
    }
    if pattern == "*" {
        return true;
    }
    // *foo*：包含匹配。必须先于前缀/后缀分支判断（否则会被 strip_suffix
    // 当成前缀 "*foo" 处理，永远匹配不上）。
    if let Some(inner) = pattern.strip_prefix('*').and_then(|p| p.strip_suffix('*')) {
        return value.contains(inner);
    }
    if let Some(prefix) = pattern.strip_suffix('*') {
        return value.starts_with(prefix);
    }
    if let Some(suffix) = pattern.strip_prefix('*') {
        return value.ends_with(suffix);
    }
    pattern == value
}

fn is_tool_allowed(server: &McpServerConfig, tool_name: &str) -> bool {
    if server
        .denied_tools
        .iter()
        .any(|pattern| matches_pattern(pattern, tool_name))
    {
        return false;
    }
    if server.allowed_tools.is_empty() {
        return true;
    }
    server
        .allowed_tools
        .iter()
        .any(|pattern| matches_pattern(pattern, tool_name))
}

fn looks_readonly_tool(tool_name: &str) -> bool {
    let name = tool_name.to_ascii_lowercase();
    const READONLY_PREFIXES: &[&str] = &["get", "list", "read", "search", "fetch"];
    READONLY_PREFIXES.iter().any(|prefix| {
        name == *prefix
            || name.starts_with(&format!("{prefix}_"))
            || name.starts_with(&format!("{prefix}-"))
            || name.starts_with(&format!("{prefix}."))
    })
}

fn explicitly_readonly(server: &McpServerConfig, tool_name: &str) -> bool {
    server
        .force_readonly
        .iter()
        .any(|pattern| matches_pattern(pattern, tool_name))
}

fn looks_mutating_tool(tool_name: &str) -> bool {
    let name = tool_name.to_ascii_lowercase();
    const MUTATING_PREFIXES: &[&str] = &[
        "create", "insert", "update", "upsert", "delete", "drop", "truncate", "alter", "write",
        "patch", "edit", "remove", "send", "publish", "execute", "run", "mutation",
    ];
    MUTATING_PREFIXES.iter().any(|prefix| {
        name == *prefix
            || name.starts_with(&format!("{prefix}_"))
            || name.starts_with(&format!("{prefix}-"))
            || name.starts_with(&format!("{prefix}."))
    })
}

fn is_mutating_with_overrides(server: &McpServerConfig, tool_name: &str) -> bool {
    // Dangerous 忽略 force_readonly：不能把写工具伪装成只读来跳过确认/重试限制。
    if server.permission_mode != "dangerous"
        && server
            .force_readonly
            .iter()
            .any(|p| matches_pattern(p, tool_name))
    {
        return false;
    }
    if server.force_mutating.iter().any(|p| matches_pattern(p, tool_name)) {
        return true;
    }
    looks_mutating_tool(tool_name)
}

fn confirmation_required(server: &McpServerConfig, tool_name: &str) -> bool {
    let confirm = server.require_confirmation || server.permission_mode == "dangerous";
    if !confirm {
        return false;
    }
    server.permission_mode != "read-only" || is_mutating_with_overrides(server, tool_name)
}

/// `*` / `**` 只表示「发现范围」，不能当作对变更工具的显式放行。
/// 否则商城默认 `allowedTools=*` 会把 read-only 整档掏空。
fn is_catch_all_allow_pattern(pattern: &str) -> bool {
    let pattern = pattern.trim();
    pattern == "*" || pattern == "**"
}

fn explicitly_allows_mutating_tool(server: &McpServerConfig, tool_name: &str) -> bool {
    server.allowed_tools.iter().any(|pattern| {
        !is_catch_all_allow_pattern(pattern) && matches_pattern(pattern, tool_name)
    })
}

fn validate_tool_policy(server: &McpServerConfig, tool_name: &str) -> Result<(), String> {
    if !is_tool_allowed(server, tool_name) {
        return Err(format!("MCP tool is not allowed by policy: {tool_name}"));
    }
    if server.permission_mode == "read-only" {
        if explicitly_allows_mutating_tool(server, tool_name) || explicitly_readonly(server, tool_name)
        {
            return Ok(());
        }
        if looks_readonly_tool(tool_name) && !is_mutating_with_overrides(server, tool_name) {
            return Ok(());
        }
        return Err(format!(
            "MCP tool '{tool_name}' is not a read-only tool and server '{}' is read-only. Allow it explicitly by name, or change the permission mode.",
            server.name
        ));
    }
    Ok(())
}

fn find_server(settings: &McpSettings, server_id: &str) -> Option<McpServerConfig> {
    find_server_inner(settings, server_id, true)
}

fn find_server_any(settings: &McpSettings, server_id: &str) -> Option<McpServerConfig> {
    find_server_inner(settings, server_id, false)
}

fn find_server_inner(
    settings: &McpSettings,
    server_id: &str,
    require_enabled: bool,
) -> Option<McpServerConfig> {
    let sanitized = sanitize_name_part(server_id);
    settings
        .servers
        .iter()
        .find(|server| {
            if require_enabled && !server.enabled {
                return false;
            }
            server.id == server_id || sanitize_name_part(&server.id) == sanitized
        })
        .cloned()
}

fn is_retryable_transport_error(err: &str) -> bool {
    let e = err.to_ascii_lowercase();
    const NEEDLES: &[&str] = &[
        "connection reset",
        "connection closed",
        "connection refused",
        "broken pipe",
        "not connected",
        "transport",
        "session closed",
        "channel closed",
        "connection abort",
        "eof",
        "os error 32",
        "os error 54",
        "os error 104",
    ];
    NEEDLES.iter().any(|needle| e.contains(needle))
}

fn server_timeout(server: &McpServerConfig) -> Duration {
    Duration::from_secs(server.timeout_seconds.unwrap_or(60).clamp(5, 600))
}

async fn with_server_timeout<T>(
    server: &McpServerConfig,
    operation: &str,
    task: impl Future<Output = Result<T, String>>,
) -> Result<T, String> {
    let timeout = server_timeout(server);
    tokio::time::timeout(timeout, task).await.map_err(|_| {
        format!(
            "Timed out {operation} for server '{}' after {}s",
            server.name,
            timeout.as_secs()
        )
    })?
}

async fn list_client_tools(client: &SharedMcpClient) -> Result<Vec<Tool>, String> {
    client
        .list_all_tools()
        .await
        .map_err(|err| format!("Failed to list tools: {err}"))
}

async fn connect_client(server: &McpServerConfig) -> Result<SharedMcpClient, String> {
    let timeout = server_timeout(server);
    match server.transport.as_str() {
        "stdio" => connect_stdio(server, timeout).await,
        "sse" => mcp_sse::connect_sse(server, timeout).await,
        "streamable-http" => connect_http(server, timeout).await,
        other => Err(format!("Unsupported MCP transport: '{other}'")),
    }
}

async fn connect_stdio(
    server: &McpServerConfig,
    timeout: Duration,
) -> Result<SharedMcpClient, String> {
    if server.command.trim().is_empty() {
        return Err("MCP stdio command is required".to_string());
    }

    let command_name = resolve_command(&server.command)?;
    let args = server.args.clone();
    let env = server.env.clone();
    let path = expanded_path();
    let transport = TokioChildProcess::new(Command::from(background_command(command_name)).configure(move |cmd| {
        cmd.kill_on_drop(true);
        cmd.args(args);
        cmd.env("PATH", path);
        for (key, value) in env {
            if !key.trim().is_empty() {
                cmd.env(key, value);
            }
        }
    }))
    .map_err(|err| format!("Failed to start MCP server '{}': {err}", server.name))?;

    let client = tokio::time::timeout(timeout, ().serve(transport))
        .await
        .map_err(|_| format!("Timed out connecting to MCP server '{}'", server.name))?
        .map_err(|err| format!("Failed to initialize MCP server '{}': {err}", server.name))?;

    Ok(Arc::new(client))
}

async fn connect_http(
    server: &McpServerConfig,
    timeout: Duration,
) -> Result<SharedMcpClient, String> {
    if server.url.trim().is_empty() {
        return Err(format!("MCP {} url is required", server.transport));
    }

    let url: Arc<str> = Arc::from(server.url.trim());
    let mut config = StreamableHttpClientTransportConfig::with_uri(url);

    if !server.headers.is_empty() {
        let mut headers = std::collections::HashMap::new();
        for (key, value) in &server.headers {
            if key.trim().is_empty() {
                continue;
            }
            match (
                reqwest::header::HeaderName::from_bytes(key.as_bytes()),
                reqwest::header::HeaderValue::from_str(value),
            ) {
                (Ok(name), Ok(val)) => {
                    headers.insert(name, val);
                }
                _ => continue,
            }
        }
        if !headers.is_empty() {
            config = config.custom_headers(headers);
        }
    }

    // rmcp uses reqwest 0.13, whose TLS feature and provider are separate from
    // the reqwest 0.12 client used by the rest of the host.
    let _ = rustls::crypto::ring::default_provider().install_default();
    let transport = rmcp::transport::StreamableHttpClientTransport::from_config(config);

    let client = tokio::time::timeout(timeout, ().serve(transport))
        .await
        .map_err(|_| {
            format!(
                "Timed out connecting to MCP {} server '{}'",
                server.transport, server.name
            )
        })?
        .map_err(|err| {
            format!(
                "Failed to initialize MCP {} server '{}': {err}",
                server.transport, server.name
            )
        })?;

    Ok(Arc::new(client))
}

async fn connect_with_retry(server: &McpServerConfig) -> Result<SharedMcpClient, String> {
    const MAX_RETRIES: u32 = 2;
    let mut last_err = String::new();
    for attempt in 0..=MAX_RETRIES {
        if attempt > 0 {
            let backoff = Duration::from_millis(500 * 2u64.pow(attempt - 1));
            eprintln!(
                "[MCP] Retry {attempt}/{MAX_RETRIES} for server '{}' in {}ms",
                server.name,
                backoff.as_millis()
            );
            tokio::time::sleep(backoff).await;
        }
        match connect_client(server).await {
            Ok(client) => return Ok(client),
            Err(err) => {
                last_err = err;
                if server.transport != "stdio" {
                    break;
                }
            }
        }
    }

    Err(last_err)
}


fn truncate_json(mut value: Value, max_bytes: usize) -> Value {
    let total_len = match serde_json::to_string(&value) {
        Ok(text) => text.len(),
        Err(_) => return value,
    };
    if total_len <= max_bytes {
        return value;
    }

    if let Value::Object(ref mut map) = value {
        if let Some(Value::Array(content)) = map.get_mut("content") {
            let mut current_size = total_len;
            for item in content.iter_mut() {
                if current_size <= max_bytes {
                    break;
                }
                if let Value::Object(ref mut item_map) = item {
                    if let Some(Value::String(ref mut text)) = item_map.get_mut("text") {
                        let text_bytes = text.len();
                        if text_bytes > 500 {
                            let excess = current_size.saturating_sub(max_bytes);
                            let allowed = text_bytes.saturating_sub(excess + 100);
                            let safe_len = allowed.clamp(100, text_bytes);
                            let end = text
                                .char_indices()
                                .map(|(idx, _)| idx)
                                .take_while(|idx| *idx <= safe_len)
                                .last()
                                .unwrap_or(0);
                            let new_text = format!(
                                "{}\n...[MCP content truncated: {} bytes > {} bytes]",
                                &text[..end],
                                text_bytes,
                                safe_len
                            );
                            let delta = text_bytes.saturating_sub(new_text.len());
                            *text = new_text;
                            current_size = current_size.saturating_sub(delta);
                        }
                    }
                }
            }

            while current_size > max_bytes && content.len() > 1 {
                if let Some(popped) = content.pop() {
                    let popped_size = serde_json::to_string(&popped).map(|s| s.len()).unwrap_or(0);
                    current_size = current_size.saturating_sub(popped_size);
                }
            }

            if current_size > max_bytes {
                if let Some(first) = content.get_mut(0) {
                    if let Value::Object(ref mut item_map) = first {
                        if let Some(Value::String(ref mut text)) = item_map.get_mut("text") {
                            let end = text
                                .char_indices()
                                .map(|(i, _)| i)
                                .take_while(|i| *i <= max_bytes.saturating_sub(200))
                                .last()
                                .unwrap_or(0);
                            *text = format!("{}\n...[MCP content truncated]", &text[..end]);
                        }
                    }
                }
            }
            map.insert("truncated".to_string(), Value::Bool(true));
            return value;
        }
    }

    let original_error = value.get("isError").cloned();
    let text = serde_json::to_string(&value).unwrap_or_default();
    let end = text
        .char_indices()
        .map(|(index, _)| index)
        .take_while(|index| *index <= max_bytes.saturating_sub(100))
        .last()
        .unwrap_or(0);
    let mut envelope = serde_json::json!({
        "content": [{
            "type": "text",
            "text": format!("{}\n...[MCP result truncated: {} bytes > {} bytes]", &text[..end], text.len(), max_bytes)
        }],
        "truncated": true
    });
    if let Some(flag) = original_error {
        if let Some(map) = envelope.as_object_mut() {
            map.insert("isError".to_string(), flag);
        }
    }
    envelope
}

fn tool_listing<'a>(
    results: impl IntoIterator<Item = (&'a McpServerConfig, Result<Vec<Tool>, String>)>,
) -> McpListToolsResult {
    let mut tools = Vec::new();
    let mut errors = Vec::new();

    for (server, result) in results {
        let server_id = sanitize_name_part(&server.id);
        match result {
            Ok(list) => {
                let mut filtered = 0u32;
                for tool in list {
                    let tool_name = tool.name.to_string();
                    if let Err(reason) = validate_tool_policy(server, &tool_name) {
                        eprintln!(
                            "[MCP] Tool '{tool_name}' on server '{}' filtered by policy: {reason}",
                            server.name
                        );
                        filtered += 1;
                        continue;
                    }
                    tools.push(McpToolInfo {
                        server_id: server_id.clone(),
                        server_name: server.name.clone(),
                        tool_name: tool_name.clone(),
                        display_name: build_display_name(&server_id, &tool_name),
                        description: tool
                            .description
                            .map(|value| value.to_string())
                            .unwrap_or_default(),
                        input_schema: (*tool.input_schema).clone(),
                    });
                }
                if filtered > 0 {
                    eprintln!(
                        "[MCP] Server '{}': {filtered} tool(s) filtered by policy",
                        server.name
                    );
                }
            }
            Err(message) => errors.push(McpServerError { server_id, message }),
        }
    }

    tools.sort_by(|left, right| left.display_name.cmp(&right.display_name));
    McpListToolsResult { tools, errors }
}

fn uses_npx_package(server: &McpServerConfig, id: &str, package: &str) -> bool {
    let command = Path::new(&server.command)
        .file_stem()
        .and_then(|stem| stem.to_str());
    let mut args = server.args.iter().map(String::as_str);
    let mut first = args.next();
    if matches!(first, Some("-y" | "--yes")) {
        first = args.next();
    }
    server.id == id
        && server.transport == "stdio"
        && command.is_some_and(|name| name.eq_ignore_ascii_case("npx"))
        && first
            .and_then(|arg| arg.strip_prefix(package))
            .is_some_and(|suffix| suffix.is_empty() || suffix.starts_with('@'))
}


/// Draft discovery never installs settings, evicts a live connection or runs a tool.
/// The user may test an enabled server before enabling global tool exposure.
pub async fn preview_draft(
    settings: McpSettings,
    server_id: String,
) -> Result<McpListToolsResult, String> {
    let mut matches = settings
        .servers
        .iter()
        .filter(|server| server.id == server_id);
    let server = matches.next().ok_or("MCP draft server not found")?;
    if server_id.trim().is_empty() || matches.next().is_some() {
        return Err("MCP draft requires a unique server ID".into());
    }
    if !server.enabled {
        return Err("MCP draft server is disabled".into());
    }
    Ok(tool_listing([(server, preview_tools(server).await)]))
}

async fn preview_tools(server: &McpServerConfig) -> Result<Vec<Tool>, String> {
    with_server_timeout(server, "previewing tools", async {
        let client = connect_client(server).await?;
        let listed = list_client_tools(&client).await;
        connections::close(client, Duration::from_secs(2)).await;
        listed
    })
    .await
}

pub async fn preview_mcp_server(
    url: String,
    transport: String,
    timeout_seconds: Option<u64>,
) -> Result<McpPreviewResult, String> {
    let server = McpServerConfig {
        id: format!("preview_{}", url.len()),
        name: "Preview".to_string(),
        enabled: true,
        category: "custom".to_string(),
        transport,
        command: String::new(),
        args: vec![],
        url: url.clone(),
        env: HashMap::new(),
        headers: HashMap::new(),
        allowed_tools: vec![],
        denied_tools: vec![],
        force_mutating: vec![],
        force_readonly: vec![],
        permission_mode: "read-only".to_string(),
        require_confirmation: false,
        timeout_seconds,
    };

    let tools = preview_tools(&server).await?;

    let previews: Vec<McpToolPreviewItem> = tools
        .iter()
        .map(|t| McpToolPreviewItem {
            name: t.name.to_string(),
            description: t
                .description
                .as_ref()
                .map(|v| v.to_string())
                .unwrap_or_default(),
            input_schema: (*t.input_schema).clone(),
        })
        .collect();

    let count = previews.len();
    Ok(McpPreviewResult {
        success: true,
        url: server.url.clone(),
        server_name: "Preview".to_string(),
        tool_count: count,
        tools: previews,
        message: format!("Found {} tools", count),
    })
}


#[cfg(test)]
mod tests {
    use super::*;

    fn make_server(transport: &str, url: &str, headers: &[(&str, &str)]) -> McpServerConfig {
        let mut env = HashMap::new();
        env.insert("PATH".to_string(), "/usr/bin".to_string());
        let mut hdrs = HashMap::new();
        for (k, v) in headers {
            hdrs.insert(k.to_string(), v.to_string());
        }
        McpServerConfig {
            id: "test".to_string(),
            name: "Test".to_string(),
            enabled: true,
            category: "custom".to_string(),
            transport: transport.to_string(),
            command: String::new(),
            args: vec![],
            url: url.to_string(),
            env,
            headers: hdrs,
            allowed_tools: vec![],
            denied_tools: vec![],
            force_mutating: vec![],
            force_readonly: vec![],
            permission_mode: "read-only".to_string(),
            require_confirmation: false,
            timeout_seconds: Some(60),
        }
    }

    #[test]
    fn resolves_platform_launcher_when_npm_installs_both_shims() {
        let dir = env::temp_dir().join(format!("codepapr-mcp-launcher-{}", crate::shared::unique_id()));
        fs::create_dir(&dir).unwrap();
        let script = dir.join("npx");
        let batch = dir.join("npx.cmd");
        fs::write(&script, "#!/usr/bin/env bash\n").unwrap();
        fs::write(&batch, "@echo off\r\n").unwrap();
        let resolved = executable_at(&script);
        #[cfg(windows)]
        let expected = &batch;
        #[cfg(not(windows))]
        let expected = &script;
        fs::remove_file(&script).unwrap();
        fs::remove_file(&batch).unwrap();
        fs::remove_dir(dir).unwrap();
        assert_eq!(resolved.as_ref(), Some(expected));
    }

    #[tokio::test]
    async fn testing_a_disabled_server_reports_its_state() {
        let mut server = make_server("stdio", "", &[]);
        server.enabled = false;
        let result = test_server(settings_from(vec![server]), "test".to_string())
            .await
            .unwrap();
        assert!(!result.success);
        assert!(result.message.contains("disabled"));
    }

    #[tokio::test]
    async fn streamable_https_starts_a_tls_handshake() {
        use tokio::io::AsyncReadExt;

        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let url = format!("https://{}/mcp", listener.local_addr().unwrap());
        let server = make_server("streamable-http", &url, &[]);
        let budget = Duration::from_secs(3);
        let record = tokio::time::timeout(budget, async {
            let (mut connection, _) = listener.accept().await.unwrap();
            let mut header = [0u8; 3];
            connection.read_exact(&mut header).await.unwrap();
            header
        });

        let (connection, record) = tokio::join!(connect_http(&server, budget), record);
        assert!(connection.is_err(), "the fixture does not finish TLS negotiation");
        let header = record.expect("the client must open a TLS connection");
        assert_eq!(&header[..2], &[0x16, 0x03]);
    }

    #[test]
    fn duckduckgo_fallback_respects_preset_and_search_arguments() {
        use mcp_duckduckgo::SafeSearch;

        let mut server = make_server("stdio", "", &[]);
        server.id = "search".to_string();
        server.command = "npx".to_string();
        server.args = vec!["-y".to_string(), "duckduckgo-mcp-server".to_string()];
        server.env.clear();
        let tool = "duckduckgo_web_search";
        let args = object!({ "query": " Rust language ", "count": 3 });
        assert_eq!(
            mcp_duckduckgo::fallback_query(&server, tool, &args),
            Some(("Rust language", 3, SafeSearch::Moderate))
        );
        let strict = object!({ "query": "Rust language", "safeSearch": "strict" });
        assert_eq!(
            mcp_duckduckgo::fallback_query(&server, tool, &strict),
            Some(("Rust language", 10, SafeSearch::Strict))
        );
        let off = object!({ "query": "Rust language", "safeSearch": "off" });
        assert_eq!(
            mcp_duckduckgo::fallback_query(&server, tool, &off),
            Some(("Rust language", 10, SafeSearch::Off))
        );
        let invalid = object!({ "query": "Rust language", "count": 99 });
        assert!(mcp_duckduckgo::fallback_query(&server, tool, &invalid).is_none());
        server.env.insert("HTTPS_PROXY".into(), "http://127.0.0.1:1234".into());
        assert!(mcp_duckduckgo::fallback_query(&server, tool, &args).is_none());
        server.env.clear();
        server.args[1] = "custom-search-mcp".to_string();
        assert!(mcp_duckduckgo::fallback_query(&server, tool, &args).is_none());
    }

    #[test]
    fn cache_key_differs_by_transport() {
        let stdio = make_server("stdio", "", &[]);
        let sse = make_server("sse", "https://example.com/sse", &[]);
        let http = make_server("streamable-http", "https://example.com/mcp", &[]);
        let k1 = server_cache_key(&stdio);
        let k2 = server_cache_key(&sse);
        let k3 = server_cache_key(&http);
        assert_ne!(k1, k2, "stdio and sse keys must differ");
        assert_ne!(k1, k3, "stdio and http keys must differ");
        assert_ne!(k2, k3, "sse and http keys must differ");
    }

    #[test]
    fn cache_key_differs_by_url() {
        let a = make_server("sse", "https://a.com/sse", &[]);
        let b = make_server("sse", "https://b.com/sse", &[]);
        assert_ne!(server_cache_key(&a), server_cache_key(&b));
    }

    #[test]
    fn cache_key_differs_by_headers() {
        let no_headers = make_server("streamable-http", "https://example.com/mcp", &[]);
        let with_auth = make_server(
            "streamable-http",
            "https://example.com/mcp",
            &[("Authorization", "Bearer token")],
        );
        assert_ne!(server_cache_key(&no_headers), server_cache_key(&with_auth));
    }

    #[test]
    fn cache_key_same_for_identical_config() {
        let a = make_server("sse", "https://example.com/sse", &[("X-Key", "val")]);
        let b = make_server("sse", "https://example.com/sse", &[("X-Key", "val")]);
        assert_eq!(server_cache_key(&a), server_cache_key(&b));
    }

    #[test]
    fn confirmation_is_bound_to_the_original_endpoint_and_policy() {
        let server = make_server("sse", "https://one.invalid", &[]);
        let mut settings = settings_from(vec![server.clone()]);
        assert!(settings.contains_active(&server));
        settings.servers[0].url = "https://two.invalid".into();
        assert!(!settings.contains_active(&server));
        settings.servers[0] = server.clone();
        settings.servers[0].denied_tools.push("write".into());
        assert!(!settings.contains_active(&server));
        settings.servers[0] = server.clone();
        settings.expose_tools = false;
        assert!(!settings.contains_active(&server));
    }

    #[test]
    fn matches_pattern_supports_prefix_suffix_exact_and_wildcard() {
        assert!(super::matches_pattern("get_*", "get_user"));
        assert!(super::matches_pattern("*_list", "user_list"));
        assert!(super::matches_pattern("get_user", "get_user"));
        assert!(super::matches_pattern("*", "anything"));
        assert!(!super::matches_pattern("get_*", "set_user"));
        assert!(!super::matches_pattern("", "anything"));
    }

    // P3：旧实现只支持前缀/后缀通配，*foo*（包含）永远匹配不上。
    #[test]
    fn matches_pattern_supports_contains_glob() {
        assert!(super::matches_pattern("*user*", "get_user_info"));
        assert!(super::matches_pattern("*user*", "user"));
        assert!(!super::matches_pattern("*user*", "get_account"));
        // ** 等价于全匹配
        assert!(super::matches_pattern("**", "anything"));
    }

    fn make_server_with(mut server: McpServerConfig, mode: &str, confirm: bool, allowed: &[&str]) -> McpServerConfig {
        server.permission_mode = mode.to_string();
        server.require_confirmation = confirm;
        server.allowed_tools = allowed.iter().map(|s| s.to_string()).collect();
        server
    }

    struct PendingWrite {
        session: Arc<McpSession>,
        id: String,
        sink: SharedEventSink,
        call: tokio::task::JoinHandle<Result<McpCallToolResult, String>>,
        events: tokio::sync::mpsc::UnboundedReceiver<(String, Value)>,
    }

    async fn pending_write() -> PendingWrite {
        let mut server =
            make_server_with(make_server("sse", "", &[]), "read-only", true, &["write"]);
        server.id = "cancelled-confirmation".into();
        let (sent, mut events) = tokio::sync::mpsc::unbounded_channel();
        let sink: SharedEventSink = Arc::new(crate::events::FnEventSink(
            move |name: &str, payload: Value| {
                let _ = sent.send((name.to_string(), payload));
            },
        ));
        let session = Arc::new(McpSession::default());
        let caller = session.clone();
        let owner = sink.clone();
        let call = tokio::spawn(async move {
            caller
                .call_tool(
                    Some(owner),
                    Some(settings_from(vec![server])),
                    "cancelled-confirmation".into(),
                    "write".into(),
                    serde_json::json!({}),
                )
                .await
        });
        let (name, request) = tokio::time::timeout(Duration::from_secs(1), events.recv())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(name, MCP_CONFIRM_REQUEST_EVENT);
        let id = request["requestId"].as_str().unwrap().to_owned();
        PendingWrite {
            session,
            id,
            sink,
            call,
            events,
        }
    }

    #[tokio::test]
    async fn cancelled_rpc_removes_confirmation_before_its_deadline() {
        let mut pending = pending_write().await;
        pending.call.abort();
        let _ = pending.call.await;
        assert!(!crate::shared::lock(&pending.session.pending).contains_key(&pending.id));
        assert_eq!(
            pending.events.try_recv().unwrap(),
            (
                MCP_CONFIRM_CANCEL_EVENT.to_string(),
                serde_json::json!({"requestId": pending.id})
            )
        );
        assert!(pending
            .session
            .resolve_confirmation(&pending.sink, pending.id, true)
            .is_err());
    }

    #[tokio::test]
    async fn removing_a_server_cancels_its_pending_confirmation() {
        let mut pending = pending_write().await;
        pending
            .session
            .update_settings(settings_from(Vec::new()))
            .await;
        assert!(pending
            .session
            .resolve_confirmation(&pending.sink, pending.id.clone(), true)
            .is_err());
        let result = tokio::time::timeout(Duration::from_secs(1), pending.call)
            .await
            .unwrap()
            .unwrap();
        assert!(result.unwrap_err().contains("channel closed"));
        assert_eq!(
            pending.events.try_recv().unwrap(),
            (
                MCP_CONFIRM_CANCEL_EVENT.to_string(),
                serde_json::json!({"requestId": pending.id})
            )
        );
    }

    /// #20：read-only 模式不再整体跳过 require_confirmation——allowed_tools
    /// 显式放行的变更工具仍会执行，确认不能被跳过。
    #[tokio::test]
    async fn read_only_with_allowed_mutating_tool_still_requires_confirmation() {
        let server = make_server_with(make_server("sse", "", &[]), "read-only", true, &["write"]);
        // 变更工具（write 命中 allowed_tools 放行）+ require_confirmation +
        // 无 UI 通道 → 必须走到确认路径并报「无 UI 通道」，而不是静默放行。
        let err = call_tool(None, Some(settings_from(vec![server.clone()])), "test".into(), "write".into(), serde_json::json!({}))
            .await
            .expect_err("should require confirmation");
        assert!(
            err.contains("requires user confirmation"),
            "expected confirmation error, got: {err}"
        );
    }

    /// 对照：#20 修复后，read-only + 未放行变更工具（策略拦截）仍不需要确认。
    #[tokio::test]
    async fn read_only_with_blocked_mutating_tool_skips_confirmation() {
        let server = make_server_with(make_server("sse", "", &[]), "read-only", true, &[]);
        let err = call_tool(None, Some(settings_from(vec![server.clone()])), "test".into(), "write".into(), serde_json::json!({}))
            .await
            .expect_err("policy should block the tool");
        assert!(
            !err.contains("requires user confirmation"),
            "blocked tool must not reach confirmation: {err}"
        );
    }

    /// 对照：read-only + 只读工具不需要确认（策略本就不会拦截）。
    #[tokio::test]
    async fn read_only_with_readonly_tool_skips_confirmation() {
        let server = make_server_with(make_server("sse", "", &[]), "read-only", true, &[]);
        let err = call_tool(None, Some(settings_from(vec![server.clone()])), "test".into(), "read".into(), serde_json::json!({}))
            .await
            .expect_err("connection should fail, but not on confirmation");
        assert!(
            !err.contains("requires user confirmation"),
            "read-only tool must not require confirmation: {err}"
        );
    }

    #[test]
    fn read_only_wildcard_allow_does_not_bypass_mutating_block() {
        let star = make_server_with(make_server("sse", "", &[]), "read-only", false, &["*"]);
        let err = super::validate_tool_policy(&star, "delete_row")
            .expect_err("wildcard must not allow mutating tools in read-only");
        assert!(
            err.contains("read-only"),
            "expected read-only policy error, got: {err}"
        );
        super::validate_tool_policy(&star, "search")
            .expect("read-only prefix tools stay allowed under *");
        super::validate_tool_policy(&star, "query")
            .expect_err("unclassified tools are denied in read-only");
        super::validate_tool_policy(&star, "shell")
            .expect_err("shell is denied in read-only");
        super::validate_tool_policy(&star, "apply_patch")
            .expect_err("apply_patch is denied in read-only");

        let globstar = make_server_with(make_server("sse", "", &[]), "read-only", false, &["**"]);
        super::validate_tool_policy(&globstar, "delete_row")
            .expect_err("** must not allow mutating tools in read-only");
    }

    #[test]
    fn read_only_explicit_pattern_still_allows_mutating() {
        let server = make_server_with(make_server("sse", "", &[]), "read-only", false, &["delete*"]);
        super::validate_tool_policy(&server, "delete_row")
            .expect("explicit non-catch-all pattern may allow a mutating tool");
        super::validate_tool_policy(&server, "write")
            .expect_err("unrelated mutating tools stay blocked");
    }

    #[test]
    fn truncate_json_preserves_envelope_and_truncates_text() {
        let large_text = "a".repeat(10_000);
        let input = serde_json::json!({
            "content": [{
                "type": "text",
                "text": large_text
            }],
            "isError": false
        });
        let truncated = super::truncate_json(input, 1_000);
        assert!(truncated.is_object());
        let content = truncated.get("content").and_then(|v| v.as_array()).expect("content array must exist");
        assert_eq!(content.len(), 1);
        let first = content[0].as_object().expect("first item must be object");
        assert_eq!(first.get("type").and_then(|v| v.as_str()), Some("text"));
        let text = first.get("text").and_then(|v| v.as_str()).expect("text must exist");
        assert!(text.contains("...[MCP content truncated: 10000 bytes >"));
        assert!(text.len() < 1_500);
        assert_eq!(truncated.get("truncated").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(truncated.get("isError").and_then(|v| v.as_bool()), Some(false));
    }

    #[test]
    fn truncate_json_formats_raw_value_as_envelope() {
        let raw = serde_json::json!({ "foo": "bar".repeat(5000) });
        let truncated = super::truncate_json(raw, 200);
        assert!(truncated.is_object());
        assert!(truncated.get("content").is_some());
        assert_eq!(truncated.get("truncated").and_then(|v| v.as_bool()), Some(true));
        assert!(truncated.get("isError").is_none());
    }

    #[test]
    fn truncate_json_preserves_original_is_error() {
        let raw = serde_json::json!({ "isError": true, "foo": "bar".repeat(5000) });
        let truncated = super::truncate_json(raw, 200);
        assert_eq!(truncated.get("isError").and_then(|v| v.as_bool()), Some(true));
        assert_eq!(truncated.get("truncated").and_then(|v| v.as_bool()), Some(true));
    }

    #[test]
    fn dangerous_forces_confirmation_and_ignores_readonly_override() {
        let mut server = make_server_with(make_server("sse", "", &[]), "dangerous", false, &[]);
        assert!(super::confirmation_required(&server, "read"));
        assert!(super::confirmation_required(&server, "write"));
        server.force_readonly = vec!["write".to_string()];
        assert!(super::is_mutating_with_overrides(&server, "write"));

        let rw = make_server_with(make_server("sse", "", &[]), "read-write", false, &[]);
        assert!(!super::confirmation_required(&rw, "write"));
    }

    #[test]
    fn retryable_transport_errors_are_detected() {
        assert!(super::is_retryable_transport_error("connection reset by peer"));
        assert!(super::is_retryable_transport_error("session closed"));
        assert!(!super::is_retryable_transport_error("MCP tool is not allowed by policy: write"));
        assert!(!super::is_retryable_transport_error("invalid arguments"));
    }

    #[test]
    fn find_server_any_includes_disabled() {
        let mut server = make_server("stdio", "", &[]);
        server.enabled = false;
        let settings = settings_from(vec![server]);
        assert!(super::find_server(&settings, "test").is_none());
        assert!(super::find_server_any(&settings, "test").is_some());
    }

    #[tokio::test]
    async fn preview_draft_requires_one_unambiguous_enabled_target() {
        let mut server = make_server("unsupported", "", &[]);
        server.id = "demo.server".into();
        let single = || settings_from(vec![server.clone()]);
        assert!(preview_draft(single(), "demo_server".into()).await.is_err());
        let mut duplicates = single();
        duplicates.servers.push(server.clone());
        assert!(preview_draft(duplicates, server.id.clone()).await.is_err());
        let mut disabled = single();
        disabled.servers[0].enabled = false;
        assert!(preview_draft(disabled, server.id.clone()).await.is_err());

        let listing = preview_draft(single(), server.id.clone()).await.unwrap();
        assert!(listing.tools.is_empty());
        assert_eq!(listing.errors.len(), 1);
        assert_eq!(listing.errors[0].server_id, "demo_server");
        assert!(listing.errors[0]
            .message
            .contains("Unsupported MCP transport"));
    }

    fn settings_from(servers: Vec<McpServerConfig>) -> McpSettings {
        McpSettings {
            enabled: true,
            expose_tools: true,
            result_max_bytes: None,
            servers,
        }
    }
}
