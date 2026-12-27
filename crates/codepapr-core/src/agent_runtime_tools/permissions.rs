use super::arguments::extract_path;
use super::{
    AppAccess, HostedToolCancellation, PermissionDecision, PermissionRequestEvent,
    RuntimeToolContext, ToolRequest, PERMISSION_CANCEL_EVENT, PERMISSION_EVENT,
};
use crate::events::SharedEventSink;
use crate::shell::sandbox::SandboxAccessArgs;
use crate::workspace_fs::access::check_external_path;
use serde_json::{json, Value};
use std::path::Path;

pub(super) fn allow_apps_for(mode: &str, access: Option<&AppAccess>) -> bool {
    mode == "app" || access.and_then(|a| a.allow_codepapr_apps).unwrap_or(false)
}

pub(super) fn allow_codepapr_apps(ctx: &RuntimeToolContext, req: &ToolRequest) -> bool {
    allow_apps_for(&ctx.mode, req.app_access.as_ref())
}

pub(super) fn sandbox_from_access(mode: &str, access: Option<&AppAccess>) -> SandboxAccessArgs {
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

pub(super) fn ensure_external_allowed(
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
pub(super) fn ensure_dangerous_command_allowed(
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

pub(crate) fn is_memory_file_path(relative_path: &str) -> bool {
    let normalized = relative_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .replace("//", "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    normalized == ".codepapr/memory.md"
}

pub(super) fn touches_memory_file(name: &str, args: &Value) -> bool {
    if matches!(
        name,
        "write"
            | "edit"
            | "patch"
            | "workspace_write_file"
            | "workspace_apply_patch"
            | "workspace_apply_diff"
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

pub(super) fn ensure_codepapr_access(
    path: &str,
    op: &str,
    mode: &str,
    allow_apps: bool,
) -> Result<(), String> {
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

pub(super) fn ensure_shell_codepapr(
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

pub(super) fn extract_absolute_command_paths(command: &str) -> Vec<String> {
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
