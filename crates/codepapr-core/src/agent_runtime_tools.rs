//! P1/P2: execute sidecar `tool-request`s in Rust so tools do not wait on WebView JS.
//!
//! UI-bound tools (todo, memory admission, MCP confirm, browser overlay, graph,
//! question, apps) still go to the page. Permission prompts wait on the UI.

use crate::events::SharedEventSink;
use crate::workspace_fs;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};

mod arguments;
mod clock;
mod commands;
mod dispatch;
mod edits;
mod file_versions;
mod git;
mod patch_recovery;
mod permissions;
mod skills;
#[cfg(test)]
mod tests;

#[cfg(test)]
pub(crate) use arguments::require_path;
use dispatch::dispatch_tool;
#[cfg(test)]
pub(crate) use edits::apply_search_replace;
pub(crate) use edits::read_for_patch;
use edits::verify_written_text;
pub(crate) use file_versions::{FileVersions, TurnFiles};
pub(crate) use patch_recovery::{commit_planned_patch_writes, PlannedPatchWrite};
use permissions::touches_memory_file;

pub const PERMISSION_EVENT: &str = "agent-runtime://permission-request";
pub const PERMISSION_CANCEL_EVENT: &str = "agent-runtime://permission-cancel";
pub const WORKSPACE_MUTATED_EVENT: &str = "agent-runtime://workspace-mutated";

const RUST_HOSTED_TOOLS: &[&str] = &[
    "read",
    "write",
    "edit",
    "patch",
    "grep",
    "glob",
    "list",
    "bash",
    "git",
    "workspace_read_file",
    "workspace_write_file",
    "workspace_apply_patch",
    "workspace_apply_diff",
    "workspace_search_text",
    "workspace_search_files",
    "workspace_list_files",
    "workspace_run_shell_command",
    "workspace_run_command",
    "workspace_start_shell_background_command",
    "workspace_start_background_command",
    "workspace_list_background_processes",
    "workspace_stop_background_process",
    "workspace_stop_all_background_processes",
    "workspace_git_status",
    "workspace_git_diff",
    "workspace_git_history",
    "workspace_git_branch_checkout",
    "workspace_git_stage",
    "workspace_git_commit",
    "workspace_git_restore",
    "workspace_git_reset",
    "workspace_restore_undo",
    "read_image",
    "workspace_read_image",
    "local_time_now",
    "lsp",
    "lsp_edit",
    "diagnostics",
    "workspace_lsp_diagnostics",
    "workspace_symbol_definition",
    "workspace_symbol_references",
    "workspace_symbol_hover",
    "workspace_document_symbol",
    "workspace_workspace_symbol",
    "workspace_implementation",
    "workspace_prepare_call_hierarchy",
    "workspace_incoming_calls",
    "workspace_outgoing_calls",
    "workspace_rename_symbol",
    "workspace_apply_code_action",
    "workspace_organize_imports",
    "workspace_fix_diagnostics",
    "workspace_format_files",
    "webfetch",
    "web_fetch_url",
    "web_download_file",
    "websearch",
    "skill",
    "skill_load",
    "shell_open_session",
    "shell_list_sessions",
    "shell_read_output",
    "shell_send_input",
    "shell_close_session",
    "workspace_start_preview_session",
];

#[derive(Clone)]
pub struct RuntimeSearxngSettings {
    pub enabled: bool,
    pub base_url: String,
    pub categories: String,
    pub time_range: String,
    pub language: String,
    pub safe_search: u8,
    pub engines: String,
}

impl Default for RuntimeSearxngSettings {
    fn default() -> Self {
        Self {
            enabled: false,
            base_url: String::new(),
            categories: String::new(),
            time_range: String::new(),
            language: String::new(),
            safe_search: 1,
            engines: String::new(),
        }
    }
}

#[derive(Clone, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct RuntimeSkillEntry {
    pub name: String,
    pub id: String,
    pub display_name: String,
    pub source_path: String,
    pub enabled: bool,
}

impl Default for RuntimeSkillEntry {
    fn default() -> Self {
        Self {
            name: String::new(),
            id: String::new(),
            display_name: String::new(),
            source_path: String::new(),
            enabled: true,
        }
    }
}

#[derive(Clone)]
pub struct RuntimeToolContext {
    pub workspace_path: String,
    pub mode: String,
    pub searxng: RuntimeSearxngSettings,
    pub skill_catalog: Vec<RuntimeSkillEntry>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppAccess {
    network: Option<bool>,
    workspace_write: Option<bool>,
    allow_codepapr_apps: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ToolRequest {
    request_id: String,
    tool_request_id: String,
    tool_name: String,
    #[serde(default)]
    arguments: Value,
    app_access: Option<AppAccess>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PermissionRequestEvent {
    runtime_id: String,
    request_id: String,
    path: String,
    operation: String,
    tool_name: String,
    workspace_path: String,
    exists: bool,
    allow_file: bool,
    /// 缺省 = "externalPath"（历史客户端按 operation/path 渲染）；
    /// "dangerousCommand" = 高危命令一次性确认，UI 须展示 command/reason。
    #[serde(skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reason: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceMutatedEvent {
    runtime_id: String,
    request_id: String,
    paths: Vec<String>,
}

struct PermissionDecision {
    approved: bool,
    scope: String,
}

struct HostedOutcome {
    result: Result<Value, String>,
    mutated: Vec<String>,
}

static PERMISSION_WAITERS: OnceLock<Mutex<HashMap<String, Sender<PermissionDecision>>>> =
    OnceLock::new();

fn permission_waiters() -> &'static Mutex<HashMap<String, Sender<PermissionDecision>>> {
    PERMISSION_WAITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) struct HostedTools {
    lsp: Arc<crate::lsp::LspSession>,
    pub(crate) contexts: crate::agent_runtime::ToolContexts,
    requests: Mutex<Option<HashMap<String, Arc<HostedToolCancellation>>>>,
}

impl HostedTools {
    pub(crate) fn new() -> Self {
        Self {
            lsp: crate::lsp::LspSession::current(),
            contexts: crate::agent_runtime::ToolContexts::new(),
            requests: Mutex::new(Some(HashMap::new())),
        }
    }

    fn register(self: &Arc<Self>, id: &str) -> Option<HostedToolRegistration> {
        let mut requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        let requests = requests.as_mut()?;
        if requests.contains_key(id) {
            return None;
        }
        let cancellation = Arc::new(HostedToolCancellation::default());
        requests.insert(id.to_string(), cancellation.clone());
        Some(HostedToolRegistration {
            tools: self.clone(),
            id: id.to_string(),
            cancellation,
        })
    }

    pub(crate) fn cancel(&self, message: &Value) {
        let Some(id) = message.get("toolRequestId").and_then(Value::as_str) else {
            return;
        };
        let requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(request) = requests.as_ref().and_then(|requests| requests.get(id)) {
            request.cancel();
        }
    }

    pub(crate) fn close(&self) {
        self.contexts.close();
        let mut requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(requests) = requests.take() {
            for request in requests.values() {
                request.cancel();
            }
            // A stdio host can exit immediately after close. Give in-flight
            // publishers a bounded chance to drop staged files and roll back.
            let start = std::time::Instant::now();
            while requests.values().any(|r| {
                matches!(
                    r.publishing.try_lock(),
                    Err(std::sync::TryLockError::WouldBlock)
                )
            }) && start.elapsed() < std::time::Duration::from_millis(250)
            {
                std::thread::sleep(std::time::Duration::from_millis(2));
            }
        }
    }
}

struct HostedToolRegistration {
    tools: Arc<HostedTools>,
    id: String,
    cancellation: Arc<HostedToolCancellation>,
}

impl Drop for HostedToolRegistration {
    fn drop(&mut self) {
        let mut requests = self
            .tools
            .requests
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(requests) = requests.as_mut() {
            requests.remove(&self.id);
        }
        self.cancellation.clear_permission();
    }
}

#[derive(Default)]
pub(crate) struct HostedToolCancellation {
    flag: Arc<AtomicBool>,
    permission: Mutex<Option<String>>,
    publishing: Mutex<()>,
}

impl HostedToolCancellation {
    // Recheck after the workspace lock. Once started, finish the Git transaction.
    fn publish_git<T>(&self, workspace: &Path, write: impl FnOnce() -> T) -> Result<T, String> {
        crate::shared::with_workspace_git_write_lock(workspace, || self.publish(|_| Ok(write())))
    }

    fn publish<T>(
        &self,
        write: impl FnOnce(&AtomicBool) -> Result<T, String>,
    ) -> Result<T, String> {
        let _guard = self
            .publishing
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        self.check()?;
        write(&self.flag)
    }

    pub(crate) fn check(&self) -> Result<(), String> {
        if self.flag.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        Ok(())
    }

    pub(crate) fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.clear_permission();
    }

    fn begin_permission(&self) -> Result<(String, Receiver<PermissionDecision>), String> {
        let mut permission = self
            .permission
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        self.check()?;
        let id = format!("perm-{}", crate::shared::unique_id());
        let (sender, receiver) = mpsc::channel();
        permission_waiters()
            .lock()
            .map_err(|_| "permission lock poisoned".to_string())?
            .insert(id.clone(), sender);
        *permission = Some(id.clone());
        Ok((id, receiver))
    }

    fn clear_permission(&self) {
        let mut permission = self
            .permission
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(id) = permission.take() {
            permission_waiters()
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .remove(&id);
        }
    }
}

pub fn should_host_in_rust(message: &Value) -> bool {
    let Some(name) = message.get("toolName").and_then(Value::as_str) else {
        return false;
    };
    if !RUST_HOSTED_TOOLS.contains(&name) {
        return false;
    }
    if name == "diagnostics" && message.pointer("/arguments/project") == Some(&Value::Bool(true)) {
        return false;
    }
    let args = message.get("arguments").cloned().unwrap_or(Value::Null);
    !touches_memory_file(name, &args)
}

pub fn agent_runtime_permission_respond(
    request_id: String,
    approved: bool,
    scope: String,
) -> Result<(), String> {
    let sender = permission_waiters()
        .lock()
        .map_err(|_| "permission lock poisoned".to_string())?
        .remove(&request_id);
    if let Some(sender) = sender {
        let _ = sender.send(PermissionDecision { approved, scope });
    }
    Ok(())
}

pub(crate) fn spawn_hosted_tool_request(
    tools: &Arc<HostedTools>,
    sink: SharedEventSink,
    runtime_id: String,
    message: Value,
) {
    let parsed: ToolRequest = match serde_json::from_value(message) {
        Ok(value) => value,
        Err(err) => {
            eprintln!("[agent-sidecar] tool-request parse failed: {err}");
            return;
        }
    };
    // Register on the stdout reader before it can observe a cancellation frame.
    let Some(registration) = tools.register(&parsed.tool_request_id) else {
        return;
    };
    let context = tools.contexts.get(&parsed.request_id);
    std::thread::spawn(move || {
        registration.tools.lsp.run(|| {
            handle_hosted_tool_request(sink, runtime_id, parsed, context, &registration);
        });
    });
}

fn handle_hosted_tool_request(
    sink: SharedEventSink,
    runtime_id: String,
    parsed: ToolRequest,
    context: Option<Arc<crate::agent_runtime::TurnContext>>,
    registration: &HostedToolRegistration,
) {
    let activity_start = json!({
        "type": "tool-host-activity",
        "requestId": parsed.request_id,
        "toolRequestId": parsed.tool_request_id,
        "phase": "start",
    });
    sink.emit(
        crate::agent_runtime::FRAME_EVENT,
        json!({
            "runtimeId": runtime_id,
            "message": activity_start,
        }),
    );

    let turn = match context {
        Some(turn) if !turn.tools.workspace_path.is_empty() => turn,
        _ => {
            finish_hosted_tool(
                &sink,
                &runtime_id,
                &parsed,
                Err("agent sidecar 请求已结束或尚未收到工作区信息".to_string()),
                Vec::new(),
            );
            return;
        }
    };

    // "once" grants are scoped to a single tool request; worker threads are
    // reused, so scrub both ends defensively.
    crate::shared::clear_once_grants();
    let outcome = dispatch_tool(
        &sink,
        &runtime_id,
        &turn.tools,
        &parsed,
        &registration.cancellation,
        &turn.versions,
    );
    crate::shared::clear_once_grants();
    finish_hosted_tool(&sink, &runtime_id, &parsed, outcome.result, outcome.mutated);
}

fn finish_hosted_tool(
    sink: &SharedEventSink,
    runtime_id: &str,
    parsed: &ToolRequest,
    result: Result<Value, String>,
    mutated: Vec<String>,
) {
    let response = match result {
        Ok(value) => json!({
            "type": "tool-response",
            "payload": {
                "requestId": parsed.request_id,
                "toolRequestId": parsed.tool_request_id,
                "success": true,
                "result": value,
            }
        }),
        Err(error) => json!({
            "type": "tool-response",
            "payload": {
                "requestId": parsed.request_id,
                "toolRequestId": parsed.tool_request_id,
                "success": false,
                "error": error,
            }
        }),
    };
    // Notify the owning request before the tool response can finish its run.
    if !mutated.is_empty() {
        sink.emit(
            WORKSPACE_MUTATED_EVENT,
            serde_json::to_value(WorkspaceMutatedEvent {
                runtime_id: runtime_id.to_string(),
                request_id: parsed.request_id.clone(),
                paths: mutated,
            })
            .unwrap_or_default(),
        );
    }

    if let Err(err) =
        crate::agent_runtime::write_sidecar_stdin(runtime_id, &format!("{response}\n"))
    {
        eprintln!("[agent-sidecar] write tool-response failed: {err}");
    }

    let activity_end = json!({
        "type": "tool-host-activity",
        "requestId": parsed.request_id,
        "toolRequestId": parsed.tool_request_id,
        "phase": "end",
    });
    sink.emit(
        crate::agent_runtime::FRAME_EVENT,
        json!({
            "runtimeId": runtime_id,
            "message": activity_end,
        }),
    );
}

fn ok_result<T: Serialize>(value: T, mutated: Vec<String>) -> HostedOutcome {
    HostedOutcome {
        result: serde_json::to_value(value).map_err(|err| err.to_string()),
        mutated,
    }
}
