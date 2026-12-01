//! P1/P2: execute sidecar `tool-request`s in Rust so tools do not wait on WebView JS.
//!
//! UI-bound tools (todo, memory admission, MCP confirm, browser overlay, graph,
//! question, apps) still go to the page. Permission prompts wait on the UI.

use crate::git_operations;
use crate::shell::background;
use crate::shell::sandbox::SandboxAccessArgs;
use crate::shell::session;
use crate::web::fetch as web_fetch;
use crate::web::search as web_search;
use crate::workspace_fs::{self, access::check_external_path};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use crate::events::SharedEventSink;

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

#[derive(Clone)]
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

static NEXT_PERMISSION_ID: AtomicU64 = AtomicU64::new(1);
static PERMISSION_WAITERS: OnceLock<Mutex<HashMap<String, Sender<PermissionDecision>>>> =
    OnceLock::new();

fn permission_waiters() -> &'static Mutex<HashMap<String, Sender<PermissionDecision>>> {
    PERMISSION_WAITERS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) struct HostedTools {
    requests: Mutex<Option<HashMap<String, Arc<HostedToolCancellation>>>>,
}

impl HostedTools {
    pub(crate) fn new() -> Self {
        Self {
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
        let mut requests = self.requests.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(requests) = requests.take() {
            for request in requests.into_values() {
                request.cancel();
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
        let mut requests = self.tools.requests.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(requests) = requests.as_mut() {
            requests.remove(&self.id);
        }
        self.cancellation.clear_permission();
    }
}

#[derive(Default)]
struct HostedToolCancellation {
    flag: Arc<AtomicBool>,
    permission: Mutex<Option<String>>,
}

impl HostedToolCancellation {
    fn check(&self) -> Result<(), String> {
        if self.flag.load(Ordering::SeqCst) {
            return Err("已取消".to_string());
        }
        Ok(())
    }

    fn cancel(&self) {
        self.flag.store(true, Ordering::SeqCst);
        self.clear_permission();
    }

    fn begin_permission(&self) -> Result<(String, Receiver<PermissionDecision>), String> {
        let mut permission = self.permission.lock().unwrap_or_else(|err| err.into_inner());
        self.check()?;
        let id = format!("perm-{}", NEXT_PERMISSION_ID.fetch_add(1, Ordering::Relaxed));
        let (sender, receiver) = mpsc::channel();
        permission_waiters()
            .lock()
            .map_err(|_| "permission lock poisoned".to_string())?
            .insert(id.clone(), sender);
        *permission = Some(id.clone());
        Ok((id, receiver))
    }

    fn clear_permission(&self) {
        let mut permission = self.permission.lock().unwrap_or_else(|err| err.into_inner());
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
    let context = crate::agent_runtime::runtime_tool_context(&runtime_id);
    std::thread::spawn(move || {
        handle_hosted_tool_request(sink, runtime_id, parsed, context, &registration.cancellation);
    });
}

fn handle_hosted_tool_request(
    sink: SharedEventSink,
    runtime_id: String,
    parsed: ToolRequest,
    context: Option<RuntimeToolContext>,
    cancellation: &HostedToolCancellation,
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

    let ctx = match context {
        Some(ctx) if !ctx.workspace_path.is_empty() => ctx,
        _ => {
            finish_hosted_tool(
                &sink,
                &runtime_id,
                &parsed,
                Err("agent sidecar 尚未收到 workspacePath（等 init）".to_string()),
                Vec::new(),
            );
            return;
        }
    };

    // "once" grants are scoped to a single tool request; worker threads are
    // reused, so scrub both ends defensively.
    crate::shared::clear_once_grants();
    let outcome = dispatch_tool(&sink, &runtime_id, &ctx, &parsed, cancellation);
    crate::shared::clear_once_grants();
    finish_hosted_tool(
        &sink,
        &runtime_id,
        &parsed,
        outcome.result,
        outcome.mutated,
    );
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
    if let Err(err) = crate::agent_runtime::write_sidecar_stdin(runtime_id, &format!("{response}\n")) {
        eprintln!("[agent-sidecar] write tool-response failed: {err}");
    }

    if !mutated.is_empty() {
        sink.emit(
            WORKSPACE_MUTATED_EVENT,
            serde_json::to_value(WorkspaceMutatedEvent {
                runtime_id: runtime_id.to_string(),
                paths: mutated,
            })
            .unwrap_or_default(),
        );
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

fn dispatch_tool(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
) -> HostedOutcome {
    match dispatch_tool_inner(sink, runtime_id, ctx, req, cancel) {
        Ok(outcome) => outcome,
        Err(error) => HostedOutcome {
            result: Err(error),
            mutated: Vec::new(),
        },
    }
}

fn dispatch_tool_inner(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
) -> Result<HostedOutcome, String> {
    let name = req.tool_name.as_str();
    let args = &req.arguments;
    let include_apps = allow_codepapr_apps(ctx, req);

    cancel.check()?;

    match name {
        "read" | "workspace_read_file" => {
            let path = require_path(args)?;
            ensure_codepapr_access(&path, "read", &ctx.mode, include_apps)?;
            ensure_external_allowed(sink, runtime_id, ctx, req, &path, "read", cancel)?;
            let result = workspace_fs::read::read_text_file_impl(
                ctx.workspace_path.clone(),
                path,
                arg_usize(args, "maxBytes"),
                arg_usize(args, "startLine"),
                arg_usize(args, "endLine"),
                arg_usize(args, "aroundLine"),
                arg_usize(args, "contextLines"),
            )?;
            Ok(ok_result(result, Vec::new()))
        }
        "list" | "workspace_list_files" => {
            let path = extract_path(args, false)?;
            if let Some(path) = path.as_ref() {
                ensure_codepapr_access(path, "list", &ctx.mode, include_apps)?;
                ensure_external_allowed(sink, runtime_id, ctx, req, path, "list", cancel)?;
            }
            let result = workspace_fs::list::list_workspace_files_impl(
                ctx.workspace_path.clone(),
                path,
                arg_usize(args, "maxDepth"),
                Some(include_apps),
            )?;
            Ok(ok_result(result, Vec::new()))
        }
        "write" | "workspace_write_file" => {
            let path = require_path(args)?;
            let content = arg_string_req(args, &["content"])?;
            ensure_codepapr_access(&path, "write", &ctx.mode, include_apps)?;
            ensure_external_allowed(sink, runtime_id, ctx, req, &path, "write", cancel)?;
            // 前置 AST 语法预检（对齐 TS write handler）：新建文件 before=""；
            // 读取既有内容失败按空处理（只影响预检强度，不阻断写入本身）。
            let before = workspace_fs::read::read_text_file_impl(
                ctx.workspace_path.clone(),
                path.clone(),
                Some(20_000_000),
                None,
                None,
                None,
                None,
            )
            .map(|current| current.content)
            .unwrap_or_default();
            let mut notes: Vec<String> = Vec::new();
            let (rejected, ast_note) = ast_pre_check(&path, &before, &content);
            if let Some(rejected) = rejected {
                return Err(rejected);
            }
            if let Some(ast_note) = ast_note {
                notes.push(ast_note);
            }
            cancel.check()?;
            let result = workspace_fs::write::write_text_file_impl(
                ctx.workspace_path.clone(),
                path.clone(),
                content.clone(),
            )?;
            if let Some(verify_note) = verify_written_text(&ctx.workspace_path, &path, &content)? {
                notes.push(verify_note);
            }
            let (diag_note, diagnostics) = lsp_diagnostics_feedback(sink, &ctx.workspace_path, &path);
            notes.push(diag_note);
            let mutated = vec![result.path.clone()];
            let mut value = serde_json::to_value(result).map_err(|err| err.to_string())?;
            value["notes"] = json!(notes);
            if let Some(diagnostics) = diagnostics {
                value["diagnostics"] = diagnostics;
            }
            Ok(HostedOutcome {
                result: Ok(value),
                mutated,
            })
        }
        "edit" | "workspace_apply_patch" => {
            let path = require_path(args)?;
            ensure_codepapr_access(&path, "write", &ctx.mode, include_apps)?;
            ensure_external_allowed(sink, runtime_id, ctx, req, &path, "write", cancel)?;
            let current = workspace_fs::read::read_text_file_impl(
                ctx.workspace_path.clone(),
                path.clone(),
                Some(20_000_000),
                None,
                None,
                None,
                None,
            )?;
            if current.truncated_by_bytes {
                return Err(format!(
                    "文件 {path} 超过 20MB 上限，请改用 write 工具重写整个文件"
                ));
            }
            let patched = apply_patch_args(&path, &current.content, args)
                .map_err(|err| format!("{path}: {err}"))?;
            let mut notes: Vec<String> = Vec::new();
            let (rejected, ast_note) = ast_pre_check(&path, &current.content, &patched.content);
            if let Some(rejected) = rejected {
                return Err(rejected);
            }
            if let Some(ast_note) = ast_note {
                notes.push(ast_note);
            }
            cancel.check()?;
            let result = workspace_fs::write::write_text_file_impl(
                ctx.workspace_path.clone(),
                path.clone(),
                patched.content.clone(),
            )?;
            if let Some(verify_note) =
                verify_written_text(&ctx.workspace_path, &path, &patched.content)?
            {
                notes.push(verify_note);
            }
            let (diag_note, diagnostics) = lsp_diagnostics_feedback(sink, &ctx.workspace_path, &path);
            notes.push(diag_note);
            let mutated = vec![result.path.clone()];
            let mut value = json!({
                "path": result.path,
                "replacements": patched.replacements,
                "bytes": result.bytes,
                "change": result.change,
                "notes": notes,
            });
            if let Some(diagnostics) = diagnostics {
                value["diagnostics"] = diagnostics;
            }
            Ok(HostedOutcome {
                result: Ok(value),
                mutated,
            })
        }
        "patch" | "workspace_apply_diff" => {
            apply_multi_patch(sink, runtime_id, ctx, req, cancel)
        }
        "grep" | "workspace_search_text" => {
            let query = if name == "grep" {
                arg_string_req(args, &["query"])?
            } else {
                arg_string_req(args, &["query", "pattern"])?
            };
            let is_regexp = arg_bool(args, "isRegexp") == Some(true);
            let result = workspace_fs::search::search_workspace_text_impl_full(
                ctx.workspace_path.clone(),
                query,
                arg_bool(args, "caseSensitive"),
                Some(is_regexp),
                arg_usize(args, "contextLines"),
                arg_usize(args, "maxResults"),
                arg_usize(args, "maxMatchesPerFile"),
                arg_usize(args, "maxBytesPerFile"),
                Some(include_apps),
                arg_bool(args, "includeIgnoredDirs"),
                arg_string_vec(args, "includeGlobs"),
                arg_string_vec(args, "excludeGlobs"),
            )?;
            let mut value = serde_json::to_value(result).unwrap_or(Value::Null);
            if args.get("semantic") == Some(&Value::Bool(true)) {
                if let Some(obj) = value.as_object_mut() {
                    obj.insert("degraded".to_string(), json!(true));
                    let note = if is_regexp {
                        "语义搜索在 sidecar 宿主中降级为正则搜索。"
                    } else {
                        "语义搜索在 sidecar 宿主中降级为字面量搜索。"
                    };
                    match obj.get("note").and_then(Value::as_str) {
                        Some(existing) if !existing.is_empty() => {
                            obj.insert("note".to_string(), json!(format!("{note} {existing}")));
                        }
                        _ => {
                            obj.insert("note".to_string(), json!(note));
                        }
                    }
                }
            }
            Ok(HostedOutcome {
                result: Ok(value),
                mutated: Vec::new(),
            })
        }
        "glob" | "workspace_search_files" => {
            let raw_query = arg_string_req(args, &["query"])?;
            let query = if name == "glob" {
                glob_to_regex(&raw_query)
            } else if arg_bool(args, "isRegexp") == Some(true) {
                raw_query
            } else {
                glob_to_regex(&raw_query)
            };
            let result = workspace_fs::search::search_workspace_paths_impl_full(
                ctx.workspace_path.clone(),
                query,
                arg_bool(args, "caseSensitive"),
                Some(true),
                arg_usize(args, "maxResults"),
                Some(include_apps),
                arg_bool(args, "includeIgnoredDirs"),
                arg_string_vec(args, "includeGlobs"),
                arg_string_vec(args, "excludeGlobs"),
            )?;
            Ok(ok_result(result, Vec::new()))
        }
        "bash"
        | "workspace_run_shell_command"
        | "workspace_run_command"
        | "workspace_start_shell_background_command"
        | "workspace_start_background_command"
        | "workspace_start_preview_session"
        | "workspace_list_background_processes"
        | "workspace_stop_background_process"
        | "workspace_stop_all_background_processes" => {
            dispatch_bash(sink, runtime_id, ctx, req, cancel)
        }
        "git"
        | "workspace_git_status"
        | "workspace_git_diff"
        | "workspace_git_history"
        | "workspace_git_branch_checkout"
        | "workspace_git_stage"
        | "workspace_git_commit"
        | "workspace_git_restore"
        | "workspace_git_reset"
        | "workspace_restore_undo" => dispatch_git(ctx, name, args),
        "read_image" | "workspace_read_image" => dispatch_read_image(sink, runtime_id, ctx, req, cancel),
        "local_time_now" => Ok(ok_result(local_time_now(), Vec::new())),
        "lsp"
        | "lsp_edit"
        | "diagnostics"
        | "workspace_lsp_diagnostics"
        | "workspace_symbol_definition"
        | "workspace_symbol_references"
        | "workspace_symbol_hover"
        | "workspace_document_symbol"
        | "workspace_workspace_symbol"
        | "workspace_implementation"
        | "workspace_prepare_call_hierarchy"
        | "workspace_incoming_calls"
        | "workspace_outgoing_calls"
        | "workspace_rename_symbol"
        | "workspace_apply_code_action"
        | "workspace_organize_imports"
        | "workspace_fix_diagnostics"
        | "workspace_format_files" => {
            if let Some(path) = extract_path(args, false)? {
                ensure_codepapr_access(&path, "read", &ctx.mode, include_apps)?;
                ensure_external_allowed(sink, runtime_id, ctx, req, &path, "read", cancel)?;
            }
            cancel.check()?;
            let (value, mutated) =
                crate::agent_runtime_lsp::dispatch(Some(&**sink), &ctx.workspace_path, name, args)?;
            Ok(HostedOutcome {
                result: Ok(value),
                mutated,
            })
        }
        "webfetch" | "web_fetch_url" | "web_download_file" => {
            dispatch_webfetch(ctx, req)
        }
        "websearch" => dispatch_websearch(ctx, args),
        "skill" | "skill_load" => dispatch_skill(ctx, args),
        "shell_open_session"
        | "shell_list_sessions"
        | "shell_read_output"
        | "shell_send_input"
        | "shell_close_session" => dispatch_shell(sink, runtime_id, ctx, req, cancel),
        other => Err(format!("sidecar 宿主未实现工具: {other}")),
    }
}

/// AST 语法预检（对齐 TS workspaceToolContext.astPreCheck）：仅当修改「增加」
/// 语法错误数时拒绝落盘；无 tree-sitter 支持的语言降级为 note，绝不阻断。
/// 返回 (rejected 原因, 降级 note)。
fn ast_pre_check(relative_path: &str, before: &str, after: &str) -> (Option<String>, Option<String>) {
    let Some(language_id) = crate::agent_runtime_lsp::lsp_language_from_path(relative_path) else {
        return (
            None,
            Some(format!("AST 语法预检跳过：无法识别 {relative_path} 的语言类型。")),
        );
    };
    let before_check = crate::symbol_provider::check_syntax_for_language(language_id, before);
    let after_check = crate::symbol_provider::check_syntax_for_language(language_id, after);
    if !before_check.supported || !after_check.supported {
        return (
            None,
            Some(format!("AST 语法预检跳过：{language_id} 无 tree-sitter 语法支持。")),
        );
    }
    if after_check.error_count > before_check.error_count {
        let sample: Vec<String> = after_check
            .errors
            .iter()
            .take(5)
            .map(|e| format!("L{}:{}({})", e.line, e.column, e.kind))
            .collect();
        let sample = if sample.is_empty() {
            "未定位到具体位置".to_string()
        } else {
            sample.join("、")
        };
        return (
            Some(format!(
                "AST 语法预检拦截：修改后语法错误从 {} 增至 {}（{sample}）。修改已取消，请检查括号/引号闭合后重试。",
                before_check.error_count, after_check.error_count
            )),
            None,
        );
    }
    (None, None)
}

/// search 在（LF 归一化）content 中各次匹配的 1-based 行号。
fn search_occurrence_lines(content: &str, search: &str) -> Vec<usize> {
    if search.is_empty() {
        return Vec::new();
    }
    let file_has_crlf = content.contains("\r\n");
    let search_lf = search.replace("\r\n", "\n");
    let content_lf = if file_has_crlf {
        content.replace("\r\n", "\n")
    } else {
        content.to_string()
    };
    let mut lines = Vec::new();
    let mut from = 0usize;
    while let Some(offset) = content_lf[from..].find(&search_lf) {
        let start = from + offset;
        lines.push(1 + content_lf[..start].matches('\n').count());
        from = start + search_lf.len();
    }
    lines
}

/// 多处匹配消歧预检（对齐 TS describeAmbiguousMatches）：报出前 8 处行号与所在
/// 符号，并澄清 expectedOccurrences 不能消歧。None = 无歧义（交给通用报错）。
fn describe_ambiguous_matches(relative_path: &str, content: &str, search: &str) -> Option<String> {
    let lines = search_occurrence_lines(content, search);
    if lines.len() <= 1 {
        return None;
    }
    let mut symbols: Vec<(usize, String)> =
        crate::agent_runtime_lsp::lsp_language_from_path(relative_path)
            .map(|language_id| {
                let mut syms: Vec<(usize, String)> =
                    crate::symbol_provider::extract_file_symbols_for_language(language_id, content)
                        .into_iter()
                        .map(|s| (s.line, format!("{} {}", s.kind, s.name)))
                        .collect();
                syms.sort_by_key(|(line, _)| *line);
                syms
            })
            .unwrap_or_default();
    symbols.dedup_by_key(|(line, _)| *line);
    let limit = lines.len().min(8);
    let details: Vec<String> = lines[..limit]
        .iter()
        .map(|line| match symbols.iter().filter(|(l, _)| l <= line).last() {
            Some((_, sym)) => format!("  L{line}（位于 {sym}）"),
            None => format!("  L{line}"),
        })
        .collect();
    let omitted = if lines.len() > limit {
        format!("\n  …其余 {} 处省略", lines.len() - limit)
    } else {
        String::new()
    };
    Some(format!(
        "匹配到 {} 处相同文本块，无法确定修改目标。请加长 search 纳入上下唯一内容，或设置 replaceAll=true（expectedOccurrences 只能校验数量，不能消歧）：\n{}{}",
        lines.len(),
        details.join("\n"),
        omitted
    ))
}

/// 写后验证回读：Ok(None)=字节一致确认；Ok(Some(note))=回读本身失败（外部路径
/// once 授权被消费等场景），降级为提示而非误报回滚；Err=内容不一致（需回滚）。
fn verify_written_text(
    workspace_path: &str,
    relative_path: &str,
    expected: &str,
) -> Result<Option<String>, String> {
    let max_bytes = expected.len().saturating_add(1024).max(16_384);
    let verified = match workspace_fs::read::read_text_file_impl(
        workspace_path.to_string(),
        relative_path.to_string(),
        Some(max_bytes),
        None,
        None,
        None,
        None,
    ) {
        Ok(verified) => verified,
        Err(err) => {
            // 刚获批的外部路径可能携带 only-once 读权限；验证回读失败不应
            // 否决一次已成功落盘的重命名写入（rename 本身是原子的）。
            return Ok(Some(format!(
                "{relative_path} 写后验证回读失败（{err}），内容未逐字节确认。"
            )));
        }
    };
    // 回读被字节上限截断时（读写上限一致，理论不发生）降级为前缀比对，避免误报失败
    let matches = if verified.truncated_by_bytes {
        expected.starts_with(&verified.content)
    } else {
        verified.content == expected
    };
    if !matches {
        return Err(format!(
            "文件写入验证失败：{relative_path} 写入后内容与预期不一致。可能由云同步锁或文件系统问题导致，请重试。"
        ));
    }
    Ok(None)
}

/// 写后 LSP 诊断钩子（对齐 TS lspDiagnosticsHook 文案）：best-effort，
/// 诊断失败绝不阻断已成功的写入，只降级为 note。返回 (note, diagnostics?)。
fn lsp_diagnostics_feedback(
    sink: &SharedEventSink,
    workspace_path: &str,
    relative_path: &str,
) -> (String, Option<Value>) {
    let Some(language_id) = crate::agent_runtime_lsp::lsp_language_from_path(relative_path) else {
        return (
            format!("LSP 诊断跳过：无法识别 {relative_path} 的语言类型。"),
            None,
        );
    };
    match crate::agent_runtime_lsp::dispatch(
        Some(&**sink),
        workspace_path,
        "workspace_lsp_diagnostics",
        &json!({ "relativePath": relative_path }),
    ) {
        Ok((value, _)) => {
            let count = value
                .get("totalCount")
                .and_then(Value::as_u64)
                .unwrap_or(0) as usize;
            let diagnostics = value.get("diagnostics").cloned().unwrap_or_else(|| json!([]));
            if count == 0 {
                ("LSP 检查通过，无编译错误。".to_string(), Some(diagnostics))
            } else {
                (
                    format!("修改已应用，但触发 {count} 个编译诊断，请检查并继续修复。"),
                    Some(diagnostics),
                )
            }
        }
        Err(_) => (
            format!("LSP 诊断跳过：{language_id} 文档同步失败或无可用 LSP，诊断可能不是最新。如需确证请运行 diagnostics。"),
            None,
        ),
    }
}

fn apply_multi_patch(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
) -> Result<HostedOutcome, String> {
    let patches = req
        .arguments
        .get("patches")
        .and_then(Value::as_array)
        .filter(|patches| !patches.is_empty())
        .ok_or_else(|| "patches 必须是非空数组".to_string())?;
    let mut planned: Vec<PlannedPatchWrite> = Vec::new();
    for (index, patch) in patches.iter().enumerate() {
        let path = require_path(patch)?;
        let file_index = match planned.iter().position(|entry| entry.path == path) {
            Some(file_index) => file_index,
            None => {
                ensure_codepapr_access(&path, "write", &ctx.mode, allow_codepapr_apps(ctx, req))?;
                ensure_external_allowed(sink, runtime_id, ctx, req, &path, "write", cancel)?;
                let current = workspace_fs::read::read_text_file_impl(
                    ctx.workspace_path.clone(), path.clone(), Some(20_000_000),
                    None, None, None, None,
                )?;
                if current.truncated_by_bytes {
                    return Err(format!("文件 {path} 超过 20MB 上限，无法打补丁"));
                }
                planned.push(PlannedPatchWrite {
                    path: path.clone(),
                    before: Some(current.content.clone()),
                    after: current.content,
                });
                planned.len() - 1
            }
        };
        let entry = &mut planned[file_index];
        let patched = apply_patch_args(&path, &entry.after, patch)
            .map_err(|err| format!("补丁 {} ({path}) 应用失败: {err}", index + 1))?;
        entry.after = patched.content;
    }
    // 前置 AST 语法预检：任一文件引入新语法错误则整体拦截、全部不落盘（对齐 TS #25）
    let mut notes: Vec<String> = Vec::new();
    for entry in &planned {
        let Some(before) = entry.before.as_deref() else {
            continue;
        };
        let (rejected, note) = ast_pre_check(&entry.path, before, &entry.after);
        if let Some(rejected) = rejected {
            return Err(format!("{}: {rejected}", entry.path));
        }
        if let Some(note) = note {
            notes.push(format!("{}: {note}", entry.path));
        }
    }
    cancel.check()?;
    let results = commit_planned_patch_writes(&ctx.workspace_path, &planned)?;
    let mut files: Vec<Value> = Vec::new();
    let mut mutated: Vec<String> = Vec::new();
    for ((result, verify_note), entry) in results.into_iter().zip(&planned) {
        if let Some(verify_note) = verify_note {
            notes.push(format!("{}: {verify_note}", entry.path));
        }
        // 后置 LSP 诊断钩子：返回编译诊断供模型继续修复（无 LSP 则降级 note）
        let (diag_note, diagnostics) = lsp_diagnostics_feedback(sink, &ctx.workspace_path, &entry.path);
        notes.push(format!("{}: {diag_note}", entry.path));
        let mut file = json!({
            "path": result.path,
            "bytes": result.bytes,
            "change": result.change,
        });
        if let Some(diagnostics) = diagnostics {
            file["diagnostics"] = diagnostics;
        }
        mutated.push(result.path.clone());
        files.push(file);
    }
    Ok(HostedOutcome {
        result: Ok(json!({
            "files": files,
            "totalFiles": files.len(),
            "totalPatches": patches.len(),
            "notes": notes,
        })),
        mutated,
    })
}

/// 多文件 patch 的写盘条目：before = 写前原文（None 理论上仅防御性存在——
/// 规划阶段读取失败即整体报错，patch 不创建新文件），after = 拟落盘内容。
pub(crate) struct PlannedPatchWrite {
    pub(crate) path: String,
    pub(crate) before: Option<String>,
    pub(crate) after: String,
}

/// 写盘阶段原子化（对齐 TS 侧 workspaceFileTools.ts #25 的回滚语义）：
/// 逐文件「写入 + 写后验证」，任一文件失败则逆序回滚所有已落盘文件
/// （新建文件删除、旧文件恢复原文），整体报错。规划阶段已全量校验过
/// patch 匹配，走到这里的残余失败窗口只有 IO/文件系统层。
/// 返回 (写结果, 验证降级 note?)。
pub(crate) fn commit_planned_patch_writes(
    workspace_path: &str,
    planned: &[PlannedPatchWrite],
) -> Result<Vec<(workspace_fs::types::WriteFileResult, Option<String>)>, String> {
    let total = planned.len();
    let mut results: Vec<(workspace_fs::types::WriteFileResult, Option<String>)> =
        Vec::with_capacity(total);
    let mut applied: Vec<&PlannedPatchWrite> = Vec::new();
    for (index, entry) in planned.iter().enumerate() {
        match write_and_verify_patch_file(workspace_path, entry) {
            Ok(pair) => {
                results.push(pair);
                applied.push(entry);
            }
            Err(failure) => {
                let (rolled_back, backup_failures) = rollback_written_patch_files(workspace_path, &applied);
                let mut message = format!(
                    "patch 第 {}/{} 个文件 ({}) 写入失败: {failure}",
                    index + 1,
                    total,
                    entry.path
                );
                if rolled_back > 0 {
                    message.push_str(&format!("；已自动回滚前 {rolled_back} 个文件"));
                }
                if !backup_failures.is_empty() {
                    message.push_str(&format!(
                        "；{} 个文件回滚失败：{}。请手动恢复或从对话检查点回滚",
                        backup_failures.len(),
                        backup_failures.join("，")
                    ));
                }
                return Err(message);
            }
        }
    }
    Ok(results)
}

/// 写入并回读验证。内容不一致视为写失败（触发回滚）：可能云同步/竞态吞掉了
/// 写入，若信任"写成功"返回，模型后续基于错误前提继续改代码（TS 侧同理）。
/// 回读本身失败则降级为 note（rename 已原子落盘，不必因瞬时读失败而回滚）。
fn write_and_verify_patch_file(
    workspace_path: &str,
    entry: &PlannedPatchWrite,
) -> Result<(workspace_fs::types::WriteFileResult, Option<String>), String> {
    let result = workspace_fs::write::write_text_file_impl(
        workspace_path.to_string(),
        entry.path.clone(),
        entry.after.clone(),
    )?;
    let verify_note = verify_written_text(workspace_path, &entry.path, &entry.after)?;
    Ok((result, verify_note))
}

/// 逆序回滚已写入的文件；返回 (成功回滚数, 失败说明列表)。
/// 回滚 best-effort，但失败不静默：旧内容转储到 tool-output 供手动恢复。
fn rollback_written_patch_files(
    workspace_path: &str,
    applied: &[&PlannedPatchWrite],
) -> (usize, Vec<String>) {
    let mut rolled_back = 0usize;
    let mut failures: Vec<String> = Vec::new();
    for entry in applied.iter().rev() {
        let restore = match &entry.before {
            Some(before) => workspace_fs::write::write_text_file_impl(
                workspace_path.to_string(),
                entry.path.clone(),
                before.clone(),
            )
            .map(|_| ()),
            None => {
                let raw = std::path::PathBuf::from(&entry.path);
                let target = if raw.is_absolute() {
                    raw
                } else {
                    std::path::Path::new(workspace_path).join(raw)
                };
                std::fs::remove_file(&target)
                    .map_err(|err| format!("删除新建文件 {} 失败: {err}", target.display()))
            }
        };
        match restore {
            Ok(()) => rolled_back += 1,
            Err(err) => {
                let backup_note = match dump_rollback_backup(
                    workspace_path,
                    &entry.path,
                    entry.before.as_deref().unwrap_or_default(),
                ) {
                    Ok(rel) => format!("（旧内容已备份到 {rel}）"),
                    Err(dump_err) => format!("（旧内容备份也失败: {dump_err}）"),
                };
                failures.push(format!("{} 回滚失败: {err}{backup_note}", entry.path));
            }
        }
    }
    (rolled_back, failures)
}

/// 回滚失败时把旧内容转储为 UTF-8 备份副本，落在 artifact 目录内
/// （模型可用 read 直接回读），文件名压平路径分隔符防目录逃逸。
pub(crate) fn dump_rollback_backup(
    workspace_path: &str,
    relative_path: &str,
    content: &str,
) -> Result<String, String> {
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0);
    let safe_name: String = relative_path
        .chars()
        .map(|ch| if matches!(ch, '/' | '\\' | ':') { '_' } else { ch })
        .collect();
    let safe_name = if safe_name.trim_matches('.').is_empty() {
        "backup".to_string()
    } else {
        safe_name
    };
    let dir_rel = format!(".CodePapr/tool-output/rollback-failed-{stamp}");
    let file_rel = format!("{dir_rel}/{safe_name}");
    let dir = std::path::Path::new(workspace_path).join(&dir_rel);
    std::fs::create_dir_all(&dir).map_err(|err| format!("创建备份目录失败: {err}"))?;
    std::fs::write(dir.join(&safe_name), content.as_bytes())
        .map_err(|err| format!("写入备份文件失败: {err}"))?;
    Ok(file_rel)
}

fn dispatch_bash(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
) -> Result<HostedOutcome, String> {
    let args = &req.arguments;
    let action = arg_string(args, &["action"]).unwrap_or_else(|| "run".to_string());
    if req.tool_name == "workspace_list_background_processes" || action == "list" {
        let result = background::list_background_processes(Some(ctx.workspace_path.clone()))?;
        return Ok(ok_result(result, Vec::new()));
    }
    if req.tool_name == "workspace_stop_background_process" || action == "stop" {
        let pid = arg_u32(args, "pid").ok_or_else(|| "pid 必须是数字".to_string())?;
        let result = background::stop_background_process(pid, Some("sidecar-tool".to_string()))?;
        return Ok(ok_result(result, Vec::new()));
    }
    if req.tool_name == "workspace_stop_all_background_processes" || action == "stop_all" {
        let result = background::stop_all_background_processes(
            Some(ctx.workspace_path.clone()),
            Some("sidecar-tool".to_string()),
        )?;
        return Ok(ok_result(result, Vec::new()));
    }

    let command = arg_string_req(args, &["command"])?;
    let workdir = arg_string(args, &["workdir"]);
    if let Some(dir) = workdir.as_deref() {
        ensure_codepapr_access(dir, "execute", &ctx.mode, allow_codepapr_apps(ctx, req))?;
        ensure_external_allowed(sink, runtime_id, ctx, req, dir, "execute", cancel)?;
    }
    ensure_shell_codepapr(&command, workdir.as_deref(), &ctx.mode, allow_codepapr_apps(ctx, req))?;
    for candidate in extract_absolute_command_paths(&command) {
        ensure_external_allowed(sink, runtime_id, ctx, req, &candidate, "execute", cancel)?;
    }
    let command_line = match arg_string_vec(args, "args") {
        Some(extra) if !extra.is_empty() => format!("{command} {}", extra.join(" ")),
        _ => command.clone(),
    };
    ensure_dangerous_command_allowed(sink, runtime_id, ctx, req, &command_line, cancel)?;

    let sandbox = sandbox_from_access(&ctx.mode, req.app_access.as_ref());
    let timeout = arg_u64(args, "timeoutSeconds").or_else(|| arg_u64(args, "timeout"));
    let background_run = arg_bool(args, "background") == Some(true)
        || req.tool_name == "workspace_start_shell_background_command"
        || req.tool_name == "workspace_start_background_command"
        || req.tool_name == "workspace_start_preview_session";

    cancel.check()?;
    if background_run {
        let result = if req.tool_name == "workspace_start_background_command"
            || req.tool_name == "workspace_start_preview_session"
        {
            background::start_workspace_background_command(
                ctx.workspace_path.clone(),
                command,
                arg_string_vec(args, "args"),
                workdir,
                arg_string(args, &["previewUrl"]),
                Some(sandbox),
                None,
            )?
        } else {
            background::start_workspace_shell_background_command(
                ctx.workspace_path.clone(),
                command,
                workdir,
                arg_string(args, &["previewUrl"]),
                Some(sandbox),
            )?
        };
        return Ok(ok_result(result, Vec::new()));
    }

    if req.tool_name == "workspace_run_command" {
        let result = background::run_workspace_command_impl(
            ctx.workspace_path.clone(),
            command,
            arg_string_vec(args, "args"),
            timeout,
            workdir,
            Some(cancel.flag.clone()),
        )?;
        return Ok(ok_result(result, Vec::new()));
    }

    let result = background::run_workspace_shell_command_impl(
        ctx.workspace_path.clone(),
        command,
        workdir,
        timeout,
        Some(sandbox),
        Some(cancel.flag.clone()),
    )?;
    Ok(ok_result(result, Vec::new()))
}

fn dispatch_git(ctx: &RuntimeToolContext, name: &str, args: &Value) -> Result<HostedOutcome, String> {
    let workspace = Path::new(&ctx.workspace_path);
    let action = if name == "git" {
        arg_string_req(args, &["action"])?
    } else {
        name.trim_start_matches("workspace_git_").to_string()
    };
    let mapped = match action.as_str() {
        "status" | "workspace_git_status" => {
            let status = crate::shared::with_workspace_git_read_lock(workspace, || {
                git_operations::status::git_status_impl(workspace)
            });
            json!({
                "available": status.available,
                "isRepo": status.is_repo,
                "files": status.entries.iter().map(|entry| json!({
                    "path": entry.path,
                    "originalPath": entry.old_path,
                    "indexStatus": entry.index_status,
                    "worktreeStatus": entry.worktree_status,
                    "isUntracked": entry.is_untracked,
                })).collect::<Vec<_>>(),
                "raw": "",
                "branch": status.branch,
                "headShort": status.head_short,
                "message": status.message,
            })
        }
        "diff" | "workspace_git_diff" => {
            let staged = arg_bool(args, "staged").unwrap_or(false);
            let pathspecs = arg_string_vec(args, "pathspecs").unwrap_or_default();
            let diff = crate::shared::with_workspace_git_read_lock(workspace, || {
                git_operations::diff::git_diff_impl(workspace, staged, &pathspecs)
            });
            json!({
                "available": diff.available,
                "isRepo": true,
                "staged": staged,
                "pathspecs": pathspecs,
                "stat": diff.stat,
                "diff": diff.diff,
                "truncated": diff.truncated,
                "message": diff.message,
            })
        }
        "log" | "history" | "workspace_git_history" => {
            let limit = arg_usize(args, "limit").unwrap_or(20).min(100);
            let entries = crate::shared::with_workspace_git_read_lock(workspace, || {
                git_operations::log::git_log_impl(workspace, limit)
            });
            json!({
                "available": true,
                "isRepo": true,
                "entries": entries.iter().map(|entry| json!({
                    "hash": entry.sha,
                    "shortHash": entry.short_hash,
                    "committedAt": chrono_like_iso(entry.timestamp),
                    "authorName": entry.author,
                    "refNames": entry.refs,
                    "subject": entry.message,
                    "isHead": entry.is_head,
                })).collect::<Vec<_>>(),
                "raw": "",
            })
        }
        "branch" | "workspace_git_branch_checkout" => {
            let branch_name = arg_string_req(args, &["branchName"])?;
            git_operations::validate_git_ref(&branch_name, "branchName")?;
            if let Some(start) = arg_string(args, &["startPoint"]) {
                git_operations::validate_git_ref(&start, "startPoint")?;
            }
            let result = crate::shared::with_workspace_git_write_lock(workspace, || {
                git_operations::branch::git_branch_checkout_impl(
                    workspace,
                    &branch_name,
                    arg_bool(args, "create").unwrap_or(false),
                    arg_bool(args, "createIfMissing").unwrap_or(true),
                    arg_string(args, &["startPoint"]).as_deref(),
                )
            });
            git_op_json("branch_checkout", result)
        }
        "stage" | "workspace_git_stage" => {
            let pathspecs = arg_string_vec(args, "pathspecs").unwrap_or_default();
            let stage_all = arg_bool(args, "all").unwrap_or(pathspecs.is_empty());
            let result = crate::shared::with_workspace_git_write_lock(workspace, || {
                git_operations::stage::git_stage_impl(workspace, stage_all, &pathspecs)
            });
            git_op_json("stage", result)
        }
        "commit" | "workspace_git_commit" => {
            let message = arg_string_req(args, &["message"])?;
            let pathspecs = arg_string_vec(args, "pathspecs").unwrap_or_default();
            let result = crate::shared::with_workspace_git_write_lock(workspace, || {
                git_operations::commit::git_commit_impl(
                    workspace,
                    &message,
                    arg_bool(args, "stageAll").unwrap_or(false),
                    &pathspecs,
                    arg_bool(args, "allowEmpty").unwrap_or(false),
                )
            });
            git_op_json("commit", result)
        }
        "restore" | "workspace_git_restore" => {
            if let Some(source) = arg_string(args, &["source"]) {
                git_operations::validate_git_ref(&source, "source")?;
            }
            let pathspecs = arg_string_vec(args, "pathspecs").unwrap_or_default();
            let result = crate::shared::with_workspace_git_write_lock(workspace, || {
                git_operations::restore_files::git_restore_files_impl(
                    workspace,
                    &pathspecs,
                    arg_string(args, &["source"]).as_deref(),
                    arg_bool(args, "includeUntracked"),
                )
            });
            git_op_json("restore", result)
        }
        "reset" | "workspace_git_reset" => {
            let target = arg_string_req(args, &["target"])?;
            git_operations::validate_git_ref(&target, "target")?;
            let result = crate::shared::with_workspace_git_write_lock(workspace, || {
                crate::snapshot::RestoreEngine::new(workspace).execute(&target)
            })?;
            let message = if result.ok {
                format!(
                    "已回退到 {target}，备份引用 {}，恢复 {} 个文件。",
                    result.backup_ref.as_deref().unwrap_or("N/A"),
                    result.files_restored
                )
            } else {
                result.error.clone().unwrap_or_else(|| "回退失败。".to_string())
            };
            return Ok(HostedOutcome {
                result: Ok(json!({
                    "available": true,
                    "isRepo": true,
                    "ok": result.ok,
                    "raw": "",
                    "action": "reset",
                    "message": message,
                    "backupBranch": result.backup_ref,
                    "target": target,
                })),
                mutated: vec![".".to_string()],
            });
        }
        "undo" | "workspace_restore_undo" => {
            crate::shared::with_workspace_git_write_lock(workspace, || {
                crate::snapshot::RestoreEngine::new(workspace).undo(None)
            })?;
            return Ok(HostedOutcome {
                result: Ok(json!({
                    "available": true,
                    "isRepo": true,
                    "ok": true,
                    "raw": "",
                    "action": "undo",
                    "message": "已撤销上一次恢复操作。",
                })),
                mutated: vec![".".to_string()],
            });
        }
        other => return Err(format!("未知的 git action: {other}")),
    };
    Ok(HostedOutcome {
        result: Ok(mapped),
        mutated: Vec::new(),
    })
}

fn dispatch_read_image(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
) -> Result<HostedOutcome, String> {
    let path = require_path(&req.arguments)?;
    ensure_codepapr_access(&path, "read", &ctx.mode, allow_codepapr_apps(ctx, req))?;
    ensure_external_allowed(sink, runtime_id, ctx, req, &path, "read", cancel)?;
    let result = workspace_fs::read::read_image_file_impl(
        ctx.workspace_path.clone(),
        path,
        arg_usize(&req.arguments, "maxBytes"),
    )?;
    Ok(HostedOutcome {
        result: Ok(json!({
            "path": result.path,
            "mediaType": result.media_type,
            "bytes": result.bytes,
            "__images": [{
                "mediaType": result.media_type,
                "data": result.data,
            }],
        })),
        mutated: Vec::new(),
    })
}

fn local_time_now() -> Value {
    let unix_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let (year, month, day, hour, min, sec, wday, offset_minutes, zone) = local_civil_clock();
    let sign = if offset_minutes >= 0 { '+' } else { '-' };
    let abs = offset_minutes.abs();
    let offset_hours = abs / 60;
    let offset_remain = abs % 60;
    let weekday = [
        "Sunday",
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
    ]
    .get(wday as usize)
    .copied()
    .unwrap_or("Sunday");
    json!({
        "iso": format!("{year:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}{sign}{offset_hours:02}:{offset_remain:02}"),
        "local": format!("{year:04}-{month:02}-{day:02} {hour:02}:{min:02}:{sec:02}"),
        "date": format!("{year:04}-{month:02}-{day:02}"),
        "time": format!("{hour:02}:{min:02}:{sec:02}"),
        "weekday": weekday,
        "timeZone": zone,
        "offsetMinutes": offset_minutes,
        "unixMs": unix_ms,
    })
}

fn local_civil_clock() -> (i32, i32, i32, i32, i32, i32, i32, i32, String) {
    #[cfg(unix)]
    {
        unsafe {
            let mut t: libc::time_t = 0;
            if libc::time(&mut t) == -1 {
                return (1970, 1, 1, 0, 0, 0, 4, 0, "UTC".to_string());
            }
            let mut tm = std::mem::zeroed::<libc::tm>();
            if libc::localtime_r(&t, &mut tm).is_null() {
                return (1970, 1, 1, 0, 0, 0, 4, 0, "UTC".to_string());
            }
            let offset_minutes = (tm.tm_gmtoff / 60) as i32;
            let zone = if tm.tm_zone.is_null() {
                "local".to_string()
            } else {
                std::ffi::CStr::from_ptr(tm.tm_zone)
                    .to_string_lossy()
                    .into_owned()
            };
            (
                tm.tm_year + 1900,
                tm.tm_mon + 1,
                tm.tm_mday,
                tm.tm_hour,
                tm.tm_min,
                tm.tm_sec,
                tm.tm_wday,
                offset_minutes,
                zone,
            )
        }
    }
    #[cfg(not(unix))]
    {
        (1970, 1, 1, 0, 0, 0, 4, 0, "UTC".to_string())
    }
}

fn dispatch_webfetch(ctx: &RuntimeToolContext, req: &ToolRequest) -> Result<HostedOutcome, String> {
    let args = &req.arguments;
    let access = req.app_access.as_ref();
    if access.is_some_and(|access| access.network != Some(true)) {
        return Err("当前 App 无网络权限，不能调用 webfetch。".to_string());
    }
    let url = arg_string_req(args, &["url"])?;
    let save = req.tool_name == "web_download_file" || arg_bool(args, "save") == Some(true);
    if save {
        if ctx.mode == "ask" || access.is_some_and(|access| access.workspace_write != Some(true)) {
            return Err("当前为只读模式，webfetch 不能保存文件（save 不可用）。".to_string());
        }
        let path = arg_string(args, &["relativePath"]);
        if let Some(path) = &path {
            ensure_codepapr_access(path, "write", &ctx.mode, allow_codepapr_apps(ctx, req))?;
        }
        let result = web_fetch::download_web_file_impl(ctx.workspace_path.clone(), url, path)?;
        let mutated = vec![result.path.clone()];
        return Ok(ok_result(result, mutated));
    }
    let max_bytes = arg_usize(args, "maxBytes")
        .unwrap_or(20_000)
        .clamp(1_000, 100_000);
    let result = web_fetch::fetch_web_url_impl(url, Some(max_bytes))?;
    Ok(ok_result(result, Vec::new()))
}

fn dispatch_websearch(ctx: &RuntimeToolContext, args: &Value) -> Result<HostedOutcome, String> {
    let query = arg_string_req(args, &["query"])?;
    let max_results = arg_usize(args, "maxResults").unwrap_or(5).clamp(1, 10);
    // 设置里的分类/时间/语言只在 SearXNG 启用时作为默认值注入；
    // 未启用时若还从 settings 兜底，会让每次内置搜索都误报「参数被忽略」。
    let settings_default = |value: &str| {
        if ctx.searxng.enabled {
            value.to_string()
        } else {
            String::new()
        }
    };
    let categories = arg_string(args, &["searxngCategory", "searxngCategories"])
        .unwrap_or_else(|| settings_default(&ctx.searxng.categories));
    let time_range = arg_string(args, &["searxngTimeRange"])
        .unwrap_or_else(|| settings_default(&ctx.searxng.time_range));
    let language = arg_string(args, &["searxngLanguage"])
        .unwrap_or_else(|| settings_default(&ctx.searxng.language));
    let safe_search = arg_u8(args, "searxngSafeSearch")
        .or_else(|| ctx.searxng.enabled.then_some(ctx.searxng.safe_search))
        .unwrap_or(1);
    let result = web_search::search_web_impl(
        query,
        Some(max_results),
        Some(ctx.searxng.enabled),
        Some(ctx.searxng.base_url.clone()),
        Some(categories),
        Some(time_range),
        Some(language),
        Some(safe_search),
        Some(ctx.searxng.engines.clone()),
    )?;
    Ok(ok_result(result, Vec::new()))
}

fn dispatch_skill(ctx: &RuntimeToolContext, args: &Value) -> Result<HostedOutcome, String> {
    let name = arg_string_req(args, &["name"])?;
    if !is_safe_skill_id(&name) {
        return Err("name 只能包含安全的 skill 路径片段".to_string());
    }
    let relative_path = resolve_skill_file_path(&ctx.workspace_path, &name)
        .ok_or_else(|| format!("Skill 不存在: {name}"))?;
    // 停用的 Skill 对 Agent 完全不可见：报「不存在」而非「已停用」，
    // 避免把停用状态（即文件的存在性）泄漏给模型。
    if !skill_available_to_load(&name, &ctx.skill_catalog)
        || !skill_available_to_load(&relative_path, &ctx.skill_catalog)
    {
        return Err(format!("Skill 不存在: {name}"));
    }
    let result = workspace_fs::read::read_text_file_impl(
        ctx.workspace_path.clone(),
        relative_path.clone(),
        Some(500_000),
        None,
        None,
        None,
        None,
    )?;
    let skill_root = skill_root_from_path(&relative_path);
    Ok(HostedOutcome {
        result: Ok(json!({
            "path": result.path,
            "content": result.content,
            "bytes": result.bytes,
            "startLine": result.start_line,
            "endLine": result.end_line,
            "totalLines": result.total_lines,
            "truncatedByRange": result.truncated_by_range,
            "truncatedByBytes": result.truncated_by_bytes,
            "locationLine": result.location_line,
            "locationColumn": result.location_column,
            "skillPath": relative_path,
            "skillRoot": skill_root,
        })),
        mutated: Vec::new(),
    })
}

fn dispatch_shell(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
) -> Result<HostedOutcome, String> {
    let args = &req.arguments;
    match req.tool_name.as_str() {
        "shell_open_session" => {
            let result = session::open_shell_session(
                ctx.workspace_path.clone(),
                arg_string(args, &["shell"]),
            )?;
            Ok(ok_result(result, Vec::new()))
        }
        "shell_list_sessions" => {
            let result = session::list_shell_sessions(Some(ctx.workspace_path.clone()))?;
            Ok(ok_result(result, Vec::new()))
        }
        "shell_read_output" => {
            let session_id = arg_string_req(args, &["sessionId"])?;
            let result = session::read_shell_output(session_id)?;
            Ok(ok_result(result, Vec::new()))
        }
        "shell_close_session" => {
            let session_id = arg_string_req(args, &["sessionId"])?;
            let result = session::close_shell_session(session_id)?;
            Ok(ok_result(result, Vec::new()))
        }
        "shell_send_input" => {
            let session_id = arg_string_req(args, &["sessionId"])?;
            let input = arg_string(args, &["input"]);
            let command = arg_string(args, &["command"]);
            if command.is_some() && input.is_some() {
                return Err("shell_send_input 不能同时传 input 和 command".to_string());
            }
            if let Some(command) = command {
                let command_args = arg_string_vec(args, "args").unwrap_or_default();
                let joined = std::iter::once(command.clone())
                    .chain(command_args.iter().cloned())
                    .collect::<Vec<_>>()
                    .join(" ");
                ensure_shell_codepapr(&joined, None, &ctx.mode, allow_codepapr_apps(ctx, req))?;
                for candidate in extract_absolute_command_paths(&joined) {
                    ensure_external_allowed(sink, runtime_id, ctx, req, &candidate, "execute", cancel)?;
                }
                ensure_dangerous_command_allowed(sink, runtime_id, ctx, req, &joined, cancel)?;
                cancel.check()?;
                let result = session::send_shell_command(session_id, command, Some(command_args))?;
                return Ok(ok_result(result, Vec::new()));
            }
            let input = input.ok_or_else(|| "shell_send_input 必须提供 input 或 command".to_string())?;
            ensure_shell_codepapr(&input, None, &ctx.mode, allow_codepapr_apps(ctx, req))?;
            for candidate in extract_absolute_command_paths(&input) {
                ensure_external_allowed(sink, runtime_id, ctx, req, &candidate, "execute", cancel)?;
            }
            ensure_dangerous_command_allowed(sink, runtime_id, ctx, req, &input, cancel)?;
            cancel.check()?;
            let result = session::send_shell_input(session_id, input)?;
            Ok(ok_result(result, Vec::new()))
        }
        other => Err(format!("sidecar 宿主未实现工具: {other}")),
    }
}

fn is_safe_skill_id(name: &str) -> bool {
    !name.is_empty()
        && !name.contains("..")
        && name
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '/' | '-'))
}

fn is_resource_nested_skill_id(skill_id: &str) -> bool {
    let segments: Vec<&str> = skill_id.split('/').filter(|part| !part.is_empty()).collect();
    if segments.is_empty() {
        return true;
    }
    for (index, segment) in segments.iter().enumerate() {
        let lower = segment.to_ascii_lowercase();
        if !matches!(
            lower.as_str(),
            "agents" | "references" | "templates" | "commands" | "scripts"
        ) {
            continue;
        }
        if index == 0 && segments.len() == 1 {
            continue;
        }
        return true;
    }
    false
}

fn collect_skill_entry_refs(entries: &[workspace_fs::types::FileEntry]) -> Vec<(String, String, String)> {
    let mut refs: HashMap<String, (String, String)> = HashMap::new();
    for entry in entries {
        if entry.is_dir {
            continue;
        }
        let normalized = entry.path.replace('\\', "/");
        let Some(rest) = normalized.strip_prefix(".CodePapr/skills/") else {
            continue;
        };
        if rest.is_empty() || rest.ends_with('/') {
            continue;
        }
        let rest_lower = rest.to_ascii_lowercase();
        if let Some(prefix) = rest_lower.strip_suffix("/skill.md") {
            let skill_id = rest[..prefix.len()].to_string();
            if is_resource_nested_skill_id(&skill_id) {
                continue;
            }
            let display = skill_id
                .split('/')
                .filter(|part| !part.is_empty())
                .next_back()
                .unwrap_or(&skill_id)
                .to_string();
            refs.insert(skill_id, (display, normalized));
            continue;
        }
        if !rest.contains('/') && rest_lower.ends_with(".md") {
            let skill_id = rest[..rest.len() - 3].to_string();
            refs.entry(skill_id.clone()).or_insert_with(|| (skill_id, normalized));
        }
    }
    refs.into_iter()
        .map(|(id, (display, path))| (id, display, path))
        .collect()
}

fn resolve_skill_file_path(workspace_path: &str, name: &str) -> Option<String> {
    if !is_safe_skill_id(name) {
        return None;
    }
    let listed = workspace_fs::list::list_workspace_files_impl(
        workspace_path.to_string(),
        Some(".CodePapr/skills".to_string()),
        Some(10),
        Some(true),
    )
    .ok()?;
    let entries = collect_skill_entry_refs(&listed.entries);
    if let Some((_, _, path)) = entries.iter().find(|(id, _, _)| id == name) {
        return Some(path.clone());
    }
    let matches: Vec<_> = entries
        .iter()
        .filter(|(id, display, _)| {
            display == name
                || id.split('/').filter(|part| !part.is_empty()).next_back() == Some(name)
        })
        .collect();
    if matches.len() == 1 {
        Some(matches[0].2.clone())
    } else {
        None
    }
}

fn skill_root_from_path(path: &str) -> String {
    let normalized = path.replace('\\', "/");
    let lower = normalized.to_ascii_lowercase();
    if let Some(stripped) = lower.strip_suffix("/skill.md") {
        return normalized[..stripped.len()].to_string();
    }
    if let Some(stripped) = lower.strip_suffix(".md") {
        return normalized[..stripped.len()].to_string();
    }
    normalized
}

fn skill_available_to_load(needle: &str, catalog: &[RuntimeSkillEntry]) -> bool {
    let needle = needle.trim();
    if needle.is_empty() {
        return false;
    }
    let matched: Vec<&RuntimeSkillEntry> = catalog
        .iter()
        .filter(|skill| {
            skill_catalog_name(skill) == needle
                || skill_leaf_name(skill) == needle
                || skill.id == needle
                || skill.display_name == needle
                || skill.name == needle
                || skill.source_path == needle
        })
        .collect();
    // 多个 Skill 共享 name/leaf 时，任一匹配项被停用即拒绝：
    // 不能因为先匹配到同名且启用的条目，就把停用的那份读出来。
    matched.is_empty() || matched.iter().all(|skill| skill.enabled)
}

fn skill_catalog_name(skill: &RuntimeSkillEntry) -> String {
    let id = skill.id.trim();
    if !id.is_empty() {
        return id.to_string();
    }
    let display = skill.display_name.trim();
    if !display.is_empty() {
        return display.to_string();
    }
    skill.name.trim().to_string()
}

fn skill_leaf_name(skill: &RuntimeSkillEntry) -> String {
    let catalog = if !skill.id.is_empty() {
        skill.id.as_str()
    } else if !skill.source_path.is_empty() {
        skill.source_path.as_str()
    } else {
        skill.name.as_str()
    };
    catalog
        .replace('\\', "/")
        .split('/')
        .filter(|part| !part.is_empty() && *part != "SKILL.md" && !part.eq_ignore_ascii_case("skill.md"))
        .next_back()
        .unwrap_or(catalog)
        .trim_end_matches(".md")
        .trim_end_matches(".MD")
        .to_string()
}

fn git_op_json(action: &str, result: crate::snapshot::types::GitOperationResult) -> Value {
    json!({
        "available": true,
        "isRepo": true,
        "ok": result.ok,
        "raw": result.message,
        "action": action,
        "message": result.message,
        "backupBranch": result.backup_ref,
    })
}

fn allow_apps_for(mode: &str, access: Option<&AppAccess>) -> bool {
    mode == "app" || access.and_then(|a| a.allow_codepapr_apps).unwrap_or(false)
}

fn allow_codepapr_apps(ctx: &RuntimeToolContext, req: &ToolRequest) -> bool {
    allow_apps_for(&ctx.mode, req.app_access.as_ref())
}

fn sandbox_from_access(mode: &str, access: Option<&AppAccess>) -> SandboxAccessArgs {
    let allow_apps = allow_apps_for(mode, access);
    if let Some(access) = access {
        SandboxAccessArgs {
            network: access.network.unwrap_or(true),
            workspace_write: access.workspace_write.unwrap_or(true),
            allow_bind: false,
            allow_codepapr_apps: allow_apps,
        }
    } else {
        SandboxAccessArgs {
            network: true,
            workspace_write: true,
            allow_bind: false,
            allow_codepapr_apps: allow_apps,
        }
    }
}

fn ensure_external_allowed(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    path: &str,
    operation: &str,
    cancel: &HostedToolCancellation,
) -> Result<(), String> {
    if !is_absolute_path(path) {
        return Ok(());
    }
    let check = check_external_path(ctx.workspace_path.clone(), path.to_string())?;
    if check.in_workspace || check.allowed {
        return Ok(());
    }
    if check.protected {
        return Err(format!(
            "安全限制：禁止访问受保护的隐藏目录 {}",
            check.canonical_path
        ));
    }
    let decision = request_permission_blocking(sink, runtime_id, cancel, |id| {
        serde_json::to_value(PermissionRequestEvent {
            runtime_id: runtime_id.to_string(),
            request_id: id.to_string(),
            path: if check.exists {
                check.canonical_path.clone()
            } else {
                path.to_string()
            },
            operation: operation.to_string(),
            tool_name: req.tool_name.clone(),
            workspace_path: ctx.workspace_path.clone(),
            exists: check.exists,
            allow_file: check.exists,
            kind: None,
            command: None,
            reason: None,
        })
        .unwrap_or_default()
    })?;
    if !decision.approved {
        return Err(format!("用户拒绝访问外部路径：{}", check.canonical_path));
    }
    cancel.check()?;
    // "once" = approve this call only, no persisted grant
    // (harness/CLI allowlist semantics). directory|file persist.
    if decision.scope == "once" {
        crate::shared::arm_once_grant(Path::new(&check.canonical_path));
    } else {
        crate::workspace_fs::access::grant_external_access(
            ctx.workspace_path.clone(),
            check.canonical_path.clone(),
            decision.scope,
        )?;
    }
    Ok(())
}

/// 通用「向宿主 UI/CLI 请求权限并阻塞等待裁决」通道：sidecar 事件 + 响应回注
/// （agent_runtime_permission_respond / server agent/respondPermission 共用
/// PERMISSION_WAITERS 注册表）。cancel 置位、断连、拒绝都必须以 Err 结束，
/// 不允许默认放行（fail-closed 是权限层的第一原则）。
fn request_permission_blocking(
    sink: &SharedEventSink,
    runtime_id: &str,
    cancel: &HostedToolCancellation,
    payload_for: impl Fn(&str) -> Value,
) -> Result<PermissionDecision, String> {
    let (permission_id, rx) = cancel.begin_permission()?;
    let set_wait_flag = |waiting: bool| {
        let message = json!({
            "type": "permission-wait",
            "requestId": permission_id,
            "waiting": waiting,
        });
        crate::agent_runtime::write_sidecar_stdin(runtime_id, &format!("{message}\n"))
    };
    if let Err(err) = set_wait_flag(true) {
        cancel.clear_permission();
        return Err(err);
    }
    if let Err(err) = cancel.check() {
        cancel.clear_permission();
        let _ = set_wait_flag(false);
        return Err(err);
    }
    sink.emit(PERMISSION_EVENT, payload_for(&permission_id));
    let decision = rx.recv();
    cancel.clear_permission();
    let resumed = set_wait_flag(false);
    let active = cancel.check();
    if decision.is_err() || resumed.is_err() || active.is_err() {
        sink.emit(
            PERMISSION_CANCEL_EVENT,
            json!({ "runtimeId": runtime_id, "requestId": permission_id }),
        );
    }
    active?;
    resumed?;
    decision.map_err(|_| "权限请求已取消".to_string())
}

/// 高危命令 Confirm 闸门（sidecar 宿主入口）：Block 交给执行层的统一兜底文案，
/// Allow 直接放行，Confirm 必须经用户一次性批准；批准后、执行前 fail-closed
/// 创建影子 Git 检查点——检测即使漏判，最坏结果也从「数据损毁」降级为「一次回滚」。
/// 批准仅绑定本次调用（once），不持久化：同一条命令再次执行仍需确认。
fn ensure_dangerous_command_allowed(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    command_line: &str,
    cancel: &HostedToolCancellation,
) -> Result<(), String> {
    let reason = match crate::shell::dangerous::classify_dangerous_command(command_line) {
        crate::shell::dangerous::DangerVerdict::Confirm(reason) => reason,
        _ => return Ok(()),
    };
    let command_line = command_line.to_string();
    let decision = request_permission_blocking(sink, runtime_id, cancel, |id| {
        serde_json::to_value(PermissionRequestEvent {
            runtime_id: runtime_id.to_string(),
            request_id: id.to_string(),
            path: command_line.clone(),
            operation: "execute".to_string(),
            tool_name: req.tool_name.clone(),
            workspace_path: ctx.workspace_path.clone(),
            exists: false,
            allow_file: false,
            kind: Some("dangerousCommand".to_string()),
            command: Some(command_line.clone()),
            reason: Some(reason.clone()),
        })
        .unwrap_or_default()
    })?;
    if !decision.approved {
        return Err(format!(
            "用户拒绝执行高危命令：{reason}。请勿改写命令绕过确认；如确有必要，用 question 工具向用户说明理由请求授权，或由用户在终端手动运行。"
        ));
    }
    cancel.check()?;
    let short: String = command_line.chars().take(80).collect();
    let label = format!("before-bash: {short}");
    match crate::snapshot::snapshot_create_blocking(&ctx.workspace_path, &label) {
        Ok(_) => Ok(()),
        Err(err) => Err(format!(
            "已获用户批准，但执行前检查点创建失败（{err}）：高危命令必须有回滚兜底，拒绝执行。请先修复工作区 Git 快照仓（或改用内置检查点回滚验证其可用）后重试。"
        )),
    }
}

fn ok_result<T: Serialize>(value: T, mutated: Vec<String>) -> HostedOutcome {
    HostedOutcome {
        result: serde_json::to_value(value).map_err(|err| err.to_string()),
        mutated,
    }
}

pub(crate) fn glob_to_regex(glob: &str) -> String {
    let mut pattern = String::from("^");
    let chars: Vec<char> = glob.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if ch == '*' {
            if chars.get(i + 1) == Some(&'*') {
                i += 1;
                if chars.get(i + 1) == Some(&'/') {
                    i += 1;
                    pattern.push_str("(.*/)?");
                } else {
                    pattern.push_str(".*");
                }
            } else {
                pattern.push_str("[^/]*");
            }
        } else if ch == '?' {
            pattern.push_str("[^/]");
        } else if ".+^${}()|[]\\".contains(ch) {
            pattern.push('\\');
            pattern.push(ch);
        } else {
            pattern.push(ch);
        }
        i += 1;
    }
    pattern.push('$');
    pattern
}

#[derive(Debug)]
pub(crate) struct PatchedContent {
    content: String,
    replacements: usize,
}

fn apply_patch_args(path: &str, content: &str, args: &Value) -> Result<PatchedContent, String> {
    let text = |key: &str| {
        args.get(key)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{key} 必须是字符串"))
    };
    let search = text("search")?;
    if arg_bool(args, "replaceAll") != Some(true) {
        if let Some(message) = describe_ambiguous_matches(path, content, search) {
            return Err(message);
        }
    }
    apply_search_replace(
        content,
        search,
        text("replace")?,
        arg_bool(args, "replaceAll"),
        arg_usize(args, "expectedOccurrences"),
    )
}

pub(crate) fn apply_search_replace(
    content: &str,
    search: &str,
    replace: &str,
    replace_all: Option<bool>,
    expected_occurrences: Option<usize>,
) -> Result<PatchedContent, String> {
    if search.is_empty() {
        return Err("search 不能为空".to_string());
    }
    let file_has_crlf = content.contains("\r\n");
    let search_lf = search.replace("\r\n", "\n");
    let replace_lf = replace.replace("\r\n", "\n");
    let content_lf = if file_has_crlf {
        content.replace("\r\n", "\n")
    } else {
        content.to_string()
    };
    let occurrences = content_lf.matches(&search_lf).count();
    if occurrences == 0 {
        return Err("未找到要替换的文本块，请用 read 重新读取文件并核对 search 的内容和空白".to_string());
    }
    if let Some(expected) = expected_occurrences {
        if expected != occurrences {
            return Err(format!(
                "预期匹配 {expected} 处，实际匹配 {occurrences} 处"
            ));
        }
    }
    if occurrences > 1 && replace_all != Some(true) {
        let extra = if expected_occurrences.is_some() {
            "（expectedOccurrences 只能校验数量，不能消歧；请加长 search 或设置 replaceAll=true）"
        } else {
            ""
        };
        return Err(format!(
            "匹配到 {occurrences} 处文本块，请改用更精确的 search 或设置 replaceAll=true{extra}"
        ));
    }
    let mixed_eol = file_has_crlf
        && content.bytes().enumerate().any(|(index, byte)| {
            byte == b'\n' && (index == 0 || content.as_bytes()[index - 1] != b'\r')
        });
    let content = if mixed_eol {
        splice_mixed_eol(content, &content_lf, &search_lf, &replace_lf)
    } else {
        let patched_lf = content_lf.replace(&search_lf, &replace_lf);
        if file_has_crlf {
            patched_lf.replace('\n', "\r\n")
        } else {
            patched_lf
        }
    };
    Ok(PatchedContent {
        content,
        replacements: occurrences,
    })
}

fn splice_mixed_eol(original: &str, content_lf: &str, search: &str, replace: &str) -> String {
    // 每个 CRLF 在匹配文本中少一个字节；映射回原文时，换行偏移指向 CR。
    let crlf_offsets: Vec<usize> = original
        .match_indices("\r\n")
        .enumerate()
        .map(|(removed, (index, _))| index - removed)
        .collect();
    let original_offset = |offset| offset + crlf_offsets.partition_point(|&cr| cr < offset);
    let mut matches = content_lf
        .match_indices(search)
        .map(|(start, _)| start)
        .peekable();
    let first_start = *matches.peek().expect("mixed-EOL splice requires a match");
    let eol = match content_lf[first_start..].find('\n') {
        Some(index) if crlf_offsets.binary_search(&(first_start + index)).is_ok() => "\r\n",
        None if crlf_offsets.len() > content_lf.matches('\n').count() - crlf_offsets.len() => "\r\n",
        _ => "\n",
    };
    let replace = replace.replace('\n', eol);
    let mut output = String::with_capacity(original.len());
    let mut cursor = 0;
    while let Some(start) = matches.next() {
        let end = start + search.len();
        output.push_str(&original[cursor..original_offset(start)]);
        output.push_str(&replace);
        // 匹配末行的行尾跟随替换文本，除非这处换行已经属于下一段匹配。
        let include_eol = !search.ends_with('\n')
            && content_lf.as_bytes().get(end) == Some(&b'\n')
            && matches.peek() != Some(&end);
        if include_eol {
            output.push_str(eol);
        }
        cursor = original_offset(end + usize::from(include_eol));
    }
    output.push_str(&original[cursor..]);
    output
}

pub(crate) fn is_memory_file_path(relative_path: &str) -> bool {
    let normalized = relative_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .replace("//", "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    normalized == ".codepapr/memory.md"
}

fn touches_memory_file(name: &str, args: &Value) -> bool {
    if matches!(
        name,
        "write" | "edit" | "patch" | "workspace_write_file" | "workspace_apply_patch" | "workspace_apply_diff"
    ) {
        if let Ok(path) = extract_path(args, false) {
            if path.as_deref().is_some_and(is_memory_file_path) {
                return true;
            }
        }
        if let Some(patches) = args.get("patches").and_then(Value::as_array) {
            return patches.iter().any(|patch| {
                extract_path(patch, false)
                    .ok()
                    .flatten()
                    .is_some_and(|path| is_memory_file_path(&path))
            });
        }
    }
    false
}

fn ensure_codepapr_access(path: &str, op: &str, mode: &str, allow_apps: bool) -> Result<(), String> {
    let Some(suffix) = codepapr_suffix(path) else {
        return Ok(());
    };
    if is_allowed_codepapr_suffix(&suffix, op, mode, allow_apps) {
        return Ok(());
    }
    Err(format!(
        "无法访问「{path}」：.CodePapr 由 CodePapr 运行时管理。Agent 请使用 skill / 项目配置界面；草稿可用 .CodePapr/tmp、tool-output、downloads、screenshots、images、assets、fixtures。"
    ))
}

fn ensure_shell_codepapr(
    command: &str,
    workdir: Option<&str>,
    mode: &str,
    allow_apps: bool,
) -> Result<(), String> {
    if let Some(dir) = workdir {
        ensure_codepapr_access(dir, "execute", mode, allow_apps)?;
    }
    for token in command.split(|ch: char| " \t\"'`=<>|;&()".contains(ch)) {
        let token = token.trim_end_matches(|ch: char| ",.;".contains(ch));
        if token.is_empty() || codepapr_suffix(token).is_none() {
            continue;
        }
        ensure_codepapr_access(token, "execute", mode, allow_apps)?;
    }
    Ok(())
}

fn codepapr_suffix(path: &str) -> Option<String> {
    let normalized = path.replace('\\', "/");
    let parts: Vec<&str> = normalized
        .split('/')
        .map(str::trim)
        .filter(|part| !part.is_empty() && *part != ".")
        .collect();
    let index = parts
        .iter()
        .position(|part| part.eq_ignore_ascii_case(".codepapr"))?;
    Some(parts[index + 1..].join("/"))
}

fn is_allowed_codepapr_suffix(suffix: &str, op: &str, mode: &str, allow_apps: bool) -> bool {
    if suffix.is_empty() {
        return false;
    }
    let first = suffix.split('/').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        first.as_str(),
        "tmp" | "tool-output" | "downloads" | "screenshots" | "images" | "assets" | "fixtures"
    ) || (first == "skills" && op != "write")
        || (first == "apps" && (mode == "app" || allow_apps))
}

fn is_absolute_path(path: &str) -> bool {
    let normalized = path.replace('\\', "/");
    normalized.starts_with('/') || {
        let bytes = normalized.as_bytes();
        bytes.len() >= 3 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' && bytes[2] == b'/'
    }
}

fn extract_absolute_command_paths(command: &str) -> Vec<String> {
    let skip = sandbox_skip_prefixes();
    let mut out = Vec::new();
    for part in command.split(|ch: char| " \t\"'`=<>|;&()".contains(ch)) {
        let candidate = part
            .trim_matches(|ch: char| ",.;".contains(ch))
            .replace('\\', "/");
        if !(candidate.starts_with('/') || is_absolute_path(&candidate)) {
            continue;
        }
        if skip.iter().any(|prefix| candidate.starts_with(prefix)) {
            continue;
        }
        if !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    out
}

fn sandbox_skip_prefixes() -> Vec<String> {
    let mut prefixes = vec![
        "/bin/".to_string(),
        "/sbin/".to_string(),
        "/usr/bin/".to_string(),
        "/usr/sbin/".to_string(),
        "/usr/local/bin/".to_string(),
        "/opt/homebrew/bin/".to_string(),
        "/opt/homebrew/".to_string(),
    ];
    if let Ok(path) = std::env::var("PATH") {
        for entry in path.split(':').filter(|entry| !entry.is_empty()) {
            prefixes.push(format!("{entry}/"));
        }
    }
    if let Ok(home) = std::env::var("HOME") {
        for name in [".npm", ".cache", ".cargo", ".local/share", ".nvm", ".volta"] {
            prefixes.push(format!("{home}/{name}/"));
        }
    }
    prefixes
}

pub(crate) fn require_path(args: &Value) -> Result<String, String> {
    if let Some(path) = extract_path(args, false)? {
        return Ok(path);
    }
    // 区分「参数缺失」与「传了错误类型」：后者给出实际类型，便于模型自纠。
    const PATH_KEYS: [&str; 8] = [
        "relativePath",
        "path",
        "filePath",
        "file_path",
        "imagePath",
        "image_path",
        "file",
        "src",
    ];
    for key in PATH_KEYS {
        match args.get(key) {
            None | Some(Value::Null) | Some(Value::String(_)) => continue,
            Some(value) => {
                let type_name = match value {
                    Value::Bool(_) => "boolean",
                    Value::Number(_) => "number",
                    Value::Array(_) => "array",
                    Value::Object(_) => "object",
                    _ => "unknown",
                };
                return Err(format!(
                    "{key} 必须是非空字符串（实际类型: {type_name}），请传入文件的相对路径，如 \"src/main.ts\"",
                ));
            }
        }
    }
    Err("缺少路径参数：需要文件的相对路径（relativePath），如 \"src/main.ts\"".to_string())
}

fn extract_path(args: &Value, _required: bool) -> Result<Option<String>, String> {
    for key in [
        "relativePath",
        "path",
        "filePath",
        "file_path",
        "imagePath",
        "image_path",
        "file",
        "src",
    ] {
        if let Some(value) = arg_string(args, &[key]) {
            return Ok(Some(value));
        }
    }
    Ok(None)
}

fn arg_string(args: &Value, keys: &[&str]) -> Option<String> {
    for key in keys {
        if let Some(value) = args.get(*key).and_then(Value::as_str) {
            let trimmed = value.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn arg_string_req(args: &Value, keys: &[&str]) -> Result<String, String> {
    arg_string(args, keys).ok_or_else(|| format!("{} 必须是字符串", keys[0]))
}

fn arg_bool(args: &Value, key: &str) -> Option<bool> {
    args.get(key).and_then(Value::as_bool)
}

fn arg_usize(args: &Value, key: &str) -> Option<usize> {
    args.get(key).and_then(Value::as_u64).map(|n| n as usize)
}

fn arg_u64(args: &Value, key: &str) -> Option<u64> {
    args.get(key).and_then(Value::as_u64)
}

fn arg_u32(args: &Value, key: &str) -> Option<u32> {
    args.get(key).and_then(Value::as_u64).map(|n| n as u32)
}

fn arg_u8(args: &Value, key: &str) -> Option<u8> {
    args.get(key).and_then(|value| {
        value
            .as_u64()
            .or_else(|| value.as_f64().map(|n| n as u64))
            .map(|n| n.min(255) as u8)
    })
}

fn arg_string_vec(args: &Value, key: &str) -> Option<Vec<String>> {
    args.get(key).and_then(Value::as_array).map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_string)
            .collect()
    })
}

fn chrono_like_iso(timestamp: i64) -> String {
    // Keep a stable UTC-ish ISO without pulling chrono. JS used toISOString().
    let secs = timestamp.max(0) as u64;
    let days = secs / 86_400;
    let rem = secs % 86_400;
    let hour = rem / 3600;
    let min = (rem % 3600) / 60;
    let sec = rem % 60;
    let mut y = 1970u64;
    let mut remain_days = days;
    loop {
        let len = if y % 4 == 0 && (y % 100 != 0 || y % 400 == 0) {
            366
        } else {
            365
        };
        if remain_days < len {
            break;
        }
        remain_days -= len;
        y += 1;
    }
    let leap = y % 4 == 0 && (y % 100 != 0 || y % 400 == 0);
    let mdays = [
        31,
        if leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 1u64;
    for dim in mdays {
        if remain_days < dim {
            break;
        }
        remain_days -= dim;
        month += 1;
    }
    let day = remain_days + 1;
    format!("{y:04}-{month:02}-{day:02}T{hour:02}:{min:02}:{sec:02}.000Z")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancellation_reaches_a_registered_tool_before_its_worker_starts() {
        let tools = Arc::new(HostedTools::new());
        let other_runtime = Arc::new(HostedTools::new());
        let registration = tools.register("chat:1").unwrap();
        let other = other_runtime.register("chat:1").unwrap();

        tools.cancel(&json!({ "toolRequestId": "chat:1" }));

        assert!(registration.cancellation.check().is_err());
        assert!(registration.cancellation.begin_permission().is_err());
        assert!(other.cancellation.check().is_ok());
    }

    #[test]
    fn closing_runtime_disconnects_permission_waiters_and_rejects_late_tools() {
        let tools = Arc::new(HostedTools::new());
        let active = tools.register("chat:1").unwrap();
        let queued = tools.register("chat:2").unwrap();
        let (id, receiver) = active.cancellation.begin_permission().unwrap();

        tools.close();

        assert!(active.cancellation.check().is_err());
        assert!(queued.cancellation.check().is_err());
        assert!(tools.register("chat:3").is_none());
        assert!(!permission_waiters().lock().unwrap().contains_key(&id));
        agent_runtime_permission_respond(id, true, "once".to_string()).unwrap();
        assert!(matches!(receiver.try_recv(), Err(mpsc::TryRecvError::Disconnected)));
    }

    #[test]
    fn rust_hosted_allowlist_covers_hot_path() {
        let read = json!({ "toolName": "read", "arguments": { "relativePath": "src/a.ts" } });
        assert!(should_host_in_rust(&read));
        let todo = json!({ "toolName": "todo", "arguments": {} });
        assert!(!should_host_in_rust(&todo));
        let memory = json!({
            "toolName": "write",
            "arguments": { "relativePath": ".CodePapr/memory.md", "content": "x" }
        });
        assert!(!should_host_in_rust(&memory));
        let lsp = json!({ "toolName": "lsp", "arguments": { "action": "hover", "relativePath": "src/a.ts" } });
        assert!(should_host_in_rust(&lsp));
        let git_reset = json!({ "toolName": "git", "arguments": { "action": "reset", "target": "HEAD" } });
        assert!(should_host_in_rust(&git_reset));
        let image = json!({ "toolName": "read_image", "arguments": { "relativePath": "shot.png" } });
        assert!(should_host_in_rust(&image));
        let time = json!({ "toolName": "local_time_now", "arguments": {} });
        assert!(should_host_in_rust(&time));
        let project_diag = json!({ "toolName": "diagnostics", "arguments": { "project": true } });
        assert!(!should_host_in_rust(&project_diag));
        let file_diag = json!({ "toolName": "diagnostics", "arguments": { "relativePath": "src/a.ts" } });
        assert!(should_host_in_rust(&file_diag));
        let graph = json!({ "toolName": "graph", "arguments": { "action": "overview" } });
        assert!(!should_host_in_rust(&graph));
        let webfetch = json!({ "toolName": "webfetch", "arguments": { "url": "https://example.com" } });
        assert!(should_host_in_rust(&webfetch));
        let websearch = json!({ "toolName": "websearch", "arguments": { "query": "rust" } });
        assert!(should_host_in_rust(&websearch));
        let skill = json!({ "toolName": "skill", "arguments": { "name": "docs" } });
        assert!(should_host_in_rust(&skill));
        let shell = json!({ "toolName": "shell_open_session", "arguments": {} });
        assert!(should_host_in_rust(&shell));
        let preview = json!({
            "toolName": "workspace_start_preview_session",
            "arguments": { "command": "python", "previewUrl": "http://127.0.0.1:8000" }
        });
        assert!(should_host_in_rust(&preview));
        let question = json!({ "toolName": "question", "arguments": { "question": "ok?" } });
        assert!(!should_host_in_rust(&question));
        let browser = json!({ "toolName": "browser", "arguments": { "action": "open" } });
        assert!(!should_host_in_rust(&browser));
        let app_render = json!({ "toolName": "app_render", "arguments": { "appId": "demo" } });
        assert!(!should_host_in_rust(&app_render));
        let mcp = json!({ "toolName": "mcp__demo__search", "arguments": {} });
        assert!(!should_host_in_rust(&mcp));
    }

    fn test_tool_ctx(workspace: &str) -> RuntimeToolContext {
        RuntimeToolContext {
            workspace_path: workspace.to_string(),
            mode: "agent".to_string(),
            searxng: RuntimeSearxngSettings::default(),
            skill_catalog: Vec::new(),
        }
    }

    #[test]
    fn skill_load_reads_project_skill_file() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-host-skill");
        let skill_dir = ws.file_path(".CodePapr/skills/docs");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "# Docs\nhello skill\n").unwrap();
        let outcome = dispatch_skill(
            &test_tool_ctx(&ws.workspace_arg()),
            &json!({ "name": "docs" }),
        )
        .unwrap();
        let value = outcome.result.unwrap();
        assert_eq!(value["skillPath"], ".CodePapr/skills/docs/SKILL.md");
        assert!(value["content"].as_str().unwrap().contains("hello skill"));
    }

    #[test]
    fn skill_load_rejects_disabled_catalog_entry() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-host-skill-off");
        let skill_dir = ws.file_path(".CodePapr/skills/search");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), "# Search\n").unwrap();
        let mut ctx = test_tool_ctx(&ws.workspace_arg());
        ctx.skill_catalog.push(RuntimeSkillEntry {
            name: "search".to_string(),
            id: "search".to_string(),
            display_name: "search".to_string(),
            source_path: ".CodePapr/skills/search/SKILL.md".to_string(),
            enabled: false,
        });
        let err = match dispatch_skill(&ctx, &json!({ "name": "search" })) {
            Ok(_) => panic!("disabled skill should not load"),
            Err(error) => error,
        };
        // 停用项必须伪装成「不存在」：错误信息不得泄漏停用状态。
        assert!(err.contains("不存在"), "{err}");
        assert!(!err.contains("已停用"), "{err}");
    }

    #[test]
    fn skill_available_to_load_rejects_when_any_name_match_disabled() {
        let catalog = vec![
            RuntimeSkillEntry {
                name: "shared".to_string(),
                id: "alpha".to_string(),
                ..Default::default()
            },
            RuntimeSkillEntry {
                name: "shared".to_string(),
                id: "beta".to_string(),
                enabled: false,
                ..Default::default()
            },
        ];
        // 同名两条、其中一条停用：按共享名查询必须被拒绝（不能只看先命中的启用项）。
        assert!(!skill_available_to_load("shared", &catalog));
        // 精确 id 只命中启用项：仍然允许。
        assert!(skill_available_to_load("alpha", &catalog));
        // 目录外的名字维持“不存在即放行”的既有语义。
        assert!(skill_available_to_load("gamma", &catalog));
        assert!(!skill_available_to_load("  ", &catalog));
    }

    #[test]
    fn glob_starstar_matches_ts() {
        assert_eq!(glob_to_regex("**/*.ts"), "^(.*/)?[^/]*\\.ts$");
        assert_eq!(glob_to_regex("src/*.rs"), "^src/[^/]*\\.rs$");
    }

    #[test]
    fn read_write_edit_roundtrip_on_disk() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-host-tools");
        std::fs::write(ws.file_path("note.txt"), "alpha\n").unwrap();
        crate::workspace_fs::write::write_text_file_impl(
            ws.workspace_arg(),
            "note.txt".to_string(),
            "alpha\nbeta\n".to_string(),
        )
        .unwrap();
        let read = crate::workspace_fs::read::read_text_file_impl(
            ws.workspace_arg(),
            "note.txt".to_string(),
            None,
            None,
            None,
            None,
            None,
        )
        .unwrap();
        assert!(read.content.contains("beta"));
        let patched = apply_search_replace(&read.content, "beta", "gamma", None, None).unwrap();
        assert_eq!(patched.replacements, 1);
        assert!(patched.content.contains("gamma"));
        assert!(!patched.content.contains("beta"));
    }

    #[test]
    fn search_replace_single_and_all() {
        let one = apply_search_replace("hello world\n", "world", "there", None, None).unwrap();
        assert_eq!(one.content, "hello there\n");
        assert_eq!(one.replacements, 1);
        let all = apply_search_replace("a\na\n", "a", "b", Some(true), None).unwrap();
        assert_eq!(all.content, "b\nb\n");
        assert_eq!(all.replacements, 2);
        let err = apply_search_replace("hello", "missing", "x", None, None).unwrap_err();
        assert!(err.contains("未找到"));
    }

    fn run_patch_tool(workspace: &str, tool_name: &str, arguments: Value) -> HostedOutcome {
        let sink: SharedEventSink = Arc::new(crate::events::NoopEventSink);
        let request = ToolRequest {
            request_id: "test".into(),
            tool_request_id: "test-patch".into(),
            tool_name: tool_name.into(),
            arguments,
            app_access: None,
        };
        dispatch_tool(
            &sink,
            "test",
            &test_tool_ctx(workspace),
            &request,
            &HostedToolCancellation::default(),
        )
    }

    #[test]
    fn edit_preserves_search_whitespace_and_accepts_empty_replacement() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-edit-delete");
        let path = ws.file_path("note.txt");
        std::fs::write(&path, "    work();\r\nwork();\r\n").unwrap();

        let outcome = run_patch_tool(&ws.workspace_arg(), "edit", json!({
            "relativePath": "note.txt",
            "search": "    work();\n",
            "replace": "",
        }));

        assert_eq!(outcome.result.unwrap()["replacements"], 1);
        assert_eq!(std::fs::read(&path).unwrap(), b"work();\r\n");
    }

    #[test]
    fn patch_preserves_replacement_whitespace_for_later_patches() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-sequence");
        let path = ws.file_path("note.txt");
        std::fs::write(&path, "keep LF\nmode=old\r\nnext=1\r\nkeep CRLF\r\n").unwrap();

        let outcome = run_patch_tool(&ws.workspace_arg(), "patch", json!({
            "patches": [
                {"relativePath": "note.txt", "search": "mode=old", "replace": "  mode=new \n"},
                {"relativePath": "note.txt", "search": "  mode=new \n\nnext=1\n", "replace": "  mode=ok\n"},
            ],
        }));

        assert_eq!(outcome.result.unwrap()["totalPatches"], 2);
        assert_eq!(std::fs::read(&path).unwrap(), b"keep LF\n  mode=ok\r\nkeep CRLF\r\n");
    }

    #[test]
    fn patch_reports_failing_file_and_index_before_writing() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-error");
        let first = ws.file_path("first.txt");
        let second = ws.file_path("second.txt");
        std::fs::write(&first, "old\n").unwrap();
        std::fs::write(&second, "one\r\ntwo\r\n").unwrap();

        let outcome = run_patch_tool(&ws.workspace_arg(), "patch", json!({
            "patches": [
                {"relativePath": "first.txt", "search": "old", "replace": "new"},
                {"relativePath": "second.txt", "search": "one\nchanged", "replace": "new"},
            ],
        }));

        let error = outcome.result.unwrap_err();
        assert!(error.starts_with("补丁 2 (second.txt) 应用失败: 未找到要替换的文本块"), "{error}");
        assert!(!error.contains("CRLF"), "{error}");
        assert!(outcome.mutated.is_empty());
        assert_eq!(std::fs::read(&first).unwrap(), b"old\n");
        assert_eq!(std::fs::read(&second).unwrap(), b"one\r\ntwo\r\n");
    }

    #[test]
    fn adjacent_mixed_eol_matches_consume_their_own_newlines() {
        let result =
            apply_search_replace("保留\n头\r\nx\r\nx\n尾\r\n", "\nx", "Y", Some(true), None).unwrap();
        assert_eq!(result.content, "保留\n头YY\r\n尾\r\n");
        assert_eq!(result.replacements, 2);
    }

    #[test]
    fn codepapr_gate_blocks_config_and_allows_scratch() {
        assert!(ensure_codepapr_access(".CodePapr/AGENTS.md", "read", "agent", false).is_err());
        assert!(ensure_codepapr_access(".CodePapr/tmp/out.txt", "write", "agent", false).is_ok());
        assert!(ensure_codepapr_access(".CodePapr/apps/x/index.html", "read", "agent", false).is_err());
        assert!(ensure_codepapr_access(".CodePapr/apps/x/index.html", "read", "app", false).is_ok());
        assert!(ensure_codepapr_access(".CodePapr/apps/x/index.html", "read", "agent", true).is_ok());
        // browser 截图默认存 screenshots 前缀（Agent 可读）；运行时私有的 browser 目录仍封锁
        assert!(ensure_codepapr_access(".CodePapr/screenshots/shot.png", "read", "agent", false).is_ok());
        assert!(ensure_codepapr_access(".CodePapr/browser/shot.png", "read", "agent", false).is_err());
        assert!(ensure_shell_codepapr("node server.js", Some(".CodePapr/apps/x"), "agent", true).is_ok());
        assert!(ensure_shell_codepapr("node server.js", Some(".CodePapr/apps/x"), "agent", false).is_err());
    }

    #[test]
    fn hosted_webfetch_checks_download_permissions_and_paths_before_dispatch() {
        let mut context = test_tool_ctx("");
        let mut request = ToolRequest {
            request_id: "chat".to_string(),
            tool_request_id: "tool".to_string(),
            tool_name: "webfetch".to_string(),
            arguments: json!({ "url": "http://[", "save": true }),
            app_access: None,
        };
        let dispatch_error = |context: &RuntimeToolContext, request: &ToolRequest| {
            dispatch_webfetch(context, request).err().expect("expected a rejection")
        };

        context.mode = "ask".to_string();
        assert!(dispatch_error(&context, &request).contains("只读"));

        context.mode = "app".to_string();
        request.app_access = Some(AppAccess {
            network: Some(true),
            workspace_write: Some(false),
            allow_codepapr_apps: Some(true),
        });
        assert!(dispatch_error(&context, &request).contains("只读"));
        request.tool_name = "web_download_file".to_string();
        request.arguments["save"] = json!(false);
        assert!(dispatch_error(&context, &request).contains("只读"));

        request.app_access.as_mut().unwrap().network = Some(false);
        request.tool_name = "webfetch".to_string();
        assert!(dispatch_error(&context, &request).contains("无网络权限"));

        context.mode = "agent".to_string();
        request.app_access = None;
        request.arguments["save"] = json!(true);
        request.arguments["relativePath"] = json!(".CodePapr/AGENTS.md");
        assert!(dispatch_error(&context, &request).contains("运行时管理"));
    }

    #[test]
    fn allow_apps_requires_explicit_true_outside_app_mode() {
        let access = |allow: Option<bool>| AppAccess {
            network: Some(false),
            workspace_write: Some(true),
            allow_codepapr_apps: allow,
        };
        assert!(allow_apps_for("app", None));
        assert!(allow_apps_for("agent", Some(&access(Some(true)))));
        // 缺省/显式 false 的 appAccess 不再默认放行 .CodePapr/apps
        assert!(!allow_apps_for("agent", Some(&access(None))));
        assert!(!allow_apps_for("agent", Some(&access(Some(false)))));
        assert!(!allow_apps_for("agent", None));
        let denied = sandbox_from_access("agent", Some(&access(Some(false))));
        assert!(!denied.allow_codepapr_apps);
        assert!(!denied.network);
        assert!(denied.workspace_write);
    }

    // ──── Phase 3 补齐：sidecar 写路径与 TS 宿主的反馈 parity ────

    #[test]
    fn ambiguous_matches_error_lists_line_numbers_like_ts_handler() {
        let content = "x;\nx;\nconst y = 1;\nx;\n";
        // 无歧义：单匹配
        assert!(describe_ambiguous_matches("a.ts", content, "const y = 1;").is_none());
        let message = describe_ambiguous_matches("a.ts", content, "x;")
            .unwrap_or_else(|| panic!("三处匹配应触发富错误"));
        assert!(message.contains("匹配到 3 处相同文本块"), "{message}");
        assert!(message.contains("L1"), "{message}");
        assert!(message.contains("L2"), "{message}");
        assert!(message.contains("L4"), "{message}");
        assert!(message.contains("加长 search"), "{message}");
        assert!(message.contains("不能消歧"), "{message}");
        // 超 8 处：明确省略数量
        let many = "x;\n".repeat(10);
        let message = describe_ambiguous_matches("a.ts", &many, "x;").unwrap();
        assert!(message.contains("匹配到 10 处"), "{message}");
        assert!(message.contains("其余 2 处省略"), "{message}");
    }

    #[test]
    fn ast_pre_check_degrades_for_unknown_language() {
        let (rejected, note) = ast_pre_check("notes.txt", "anything", "even worse {{{");
        assert!(rejected.is_none(), "无语言支持不得拦截");
        assert!(note.unwrap().contains("AST 语法预检跳过"), "须降级说明原因");
    }

    #[test]
    fn ast_pre_check_rejects_error_introducing_edits() {
        crate::symbol_provider::register_default_providers();
        let before = "export const a = 1;\n";
        let after = "export const a = (1;\n";
        let (rejected, _note) = ast_pre_check("src/a.ts", before, after);
        let rejected =
            rejected.unwrap_or_else(|| panic!("引入语法错误必须拦截（tree-sitter 已注册）"));
        assert!(rejected.contains("AST 语法预检拦截"), "{rejected}");
        assert!(rejected.contains("增至"), "{rejected}");
        assert!(rejected.contains("括号/引号闭合"), "{rejected}");
        // 合法修改不误伤
        let (ok_rejected, _) = ast_pre_check("src/a.ts", before, "export const a = 2;\n");
        assert!(ok_rejected.is_none());
    }

    #[test]
    fn verify_written_text_three_states() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-verify-text");
        std::fs::write(ws.file_path("ok.txt"), "hello\n").unwrap();
        // 一致 → Ok(None)
        assert!(verify_written_text(&ws.workspace_arg(), "ok.txt", "hello\n")
            .unwrap()
            .is_none());
        // 不一致 → Err（回滚触发器）
        let err = verify_written_text(&ws.workspace_arg(), "ok.txt", "goodbye\n").unwrap_err();
        assert!(err.contains("文件写入验证失败"), "{err}");
        assert!(err.contains("云同步锁"), "{err}");
        // 回读失败（文件不存在）→ Ok(Some(note)) 降级而非硬失败
        let note = verify_written_text(&ws.workspace_arg(), "missing.txt", "x")
            .unwrap()
            .unwrap_or_else(|| panic!("回读失败必须给降级 note"));
        assert!(note.contains("验证回读失败"), "{note}");
    }

    #[test]
    fn local_time_now_has_iso_and_unix() {
        let value = local_time_now();
        assert!(value.get("iso").and_then(Value::as_str).unwrap_or("").contains('T'));
        assert!(value.get("unixMs").and_then(Value::as_u64).unwrap_or(0) > 0);
    }

    // ──── Phase 2：多文件 patch 写盘原子性（对齐 TS #25 回滚语义） ────

    #[test]
    fn multi_patch_all_success_writes_every_file() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-ok");
        std::fs::write(ws.file_path("a.txt"), "AAA\n").unwrap();
        std::fs::write(ws.file_path("b.txt"), "BBB\n").unwrap();
        let planned = vec![
            PlannedPatchWrite {
                path: "a.txt".to_string(),
                before: Some("AAA\n".to_string()),
                after: "AAA-new\n".to_string(),
            },
            PlannedPatchWrite {
                path: "b.txt".to_string(),
                before: Some("BBB\n".to_string()),
                after: "BBB-new\n".to_string(),
            },
        ];
        let results = commit_planned_patch_writes(&ws.workspace_arg(), &planned).unwrap();
        assert_eq!(results.len(), 2);
        assert_eq!(std::fs::read_to_string(ws.file_path("a.txt")).unwrap(), "AAA-new\n");
        assert_eq!(std::fs::read_to_string(ws.file_path("b.txt")).unwrap(), "BBB-new\n");
    }

    #[test]
    fn multi_patch_write_failure_rolls_back_earlier_files() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-rollback");
        std::fs::write(ws.file_path("a.txt"), "AAA\n").unwrap();
        // 目标是一个目录：临时文件 rename 到目录必然失败（EISDIR），
        // 且失败发生在第一个文件已落盘之后——正是旧实现留部分应用状态的窗口。
        std::fs::create_dir(ws.file_path("blocked-dir")).unwrap();
        let planned = vec![
            PlannedPatchWrite {
                path: "a.txt".to_string(),
                before: Some("AAA\n".to_string()),
                after: "AAA-new\n".to_string(),
            },
            PlannedPatchWrite {
                path: "blocked-dir".to_string(),
                before: Some(String::new()),
                after: "never\n".to_string(),
            },
        ];
        let err = commit_planned_patch_writes(&ws.workspace_arg(), &planned).unwrap_err();
        assert!(err.contains("patch 第 2/2 个文件 (blocked-dir)"), "{err}");
        assert!(err.contains("已自动回滚前 1 个文件"), "{err}");
        // 可定位/可行动：错误含失败原因（IO 报错原文）
        assert!(err.contains("写入文件") || err.contains("失败"), "{err}");
        // a.txt 必须恢复写前内容
        assert_eq!(std::fs::read_to_string(ws.file_path("a.txt")).unwrap(), "AAA\n");
    }

    #[test]
    fn multi_patch_rollback_deletes_files_created_in_the_batch() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-newfile");
        std::fs::create_dir(ws.file_path("blocked-dir")).unwrap();
        let planned = vec![
            PlannedPatchWrite {
                path: "new.txt".to_string(),
                before: None, // 防御分支：batch 内新建（patch 正常流程读不到即报错，不会走到）
                after: "brand new\n".to_string(),
            },
            PlannedPatchWrite {
                path: "blocked-dir".to_string(),
                before: Some(String::new()),
                after: "never\n".to_string(),
            },
        ];
        let err = commit_planned_patch_writes(&ws.workspace_arg(), &planned).unwrap_err();
        assert!(err.contains("已自动回滚前 1 个文件"), "{err}");
        assert!(!ws.file_path("new.txt").exists(), "批内新建文件必须在回滚时删除");
    }

    #[test]
    fn rollback_backup_dump_is_readable_and_cannot_escape() {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-backup");
        let rel = dump_rollback_backup(&ws.workspace_arg(), "../evil/deep:file.txt", "keep me")
            .unwrap();
        assert!(rel.starts_with(".CodePapr/tool-output/rollback-failed-"), "{rel}");
        // 路径分隔符与冒号被压平：备份必须落在 tool-output 单层目录内
        assert!(!rel.contains('/') || rel.matches('/').count() == 3, "{rel}");
        let dumped = std::fs::read_to_string(ws.file_path(&rel)).unwrap();
        assert_eq!(dumped, "keep me");
        let dots = dump_rollback_backup(&ws.workspace_arg(), "..", "x").unwrap();
        assert!(dots.ends_with("/backup"), "{dots}");
        assert!(ws.file_path(&dots).exists());
    }
}
