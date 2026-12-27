use super::arguments::{arg_bool, arg_string, arg_string_req, arg_string_vec, arg_u32, arg_u64};
use super::permissions::{
    allow_codepapr_apps, ensure_codepapr_access, ensure_dangerous_command_allowed,
    ensure_external_allowed, ensure_shell_codepapr, extract_absolute_command_paths,
    sandbox_from_access,
};
use super::{ok_result, HostedOutcome, HostedToolCancellation, RuntimeToolContext, ToolRequest};
use crate::events::SharedEventSink;
use crate::shell::{background, session};

pub(super) fn dispatch_bash(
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
        let pid = arg_u32(args, "pid")
            .filter(|pid| *pid != 0)
            .ok_or_else(|| "pid 必须是 32 位正整数".to_string())?;
        let result = background::stop_background_process_if_matches(
            pid,
            Some("sidecar-tool".to_string()),
            Some(ctx.workspace_path.clone()),
            None,
        )?;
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
    ensure_shell_codepapr(
        &command,
        workdir.as_deref(),
        &ctx.mode,
        allow_codepapr_apps(ctx, req),
    )?;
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

pub(super) fn dispatch_shell(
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
                    ensure_external_allowed(
                        sink, runtime_id, ctx, req, &candidate, "execute", cancel,
                    )?;
                }
                ensure_dangerous_command_allowed(sink, runtime_id, ctx, req, &joined, cancel)?;
                cancel.check()?;
                let result = session::send_shell_command(session_id, command, Some(command_args))?;
                return Ok(ok_result(result, Vec::new()));
            }
            let input =
                input.ok_or_else(|| "shell_send_input 必须提供 input 或 command".to_string())?;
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
