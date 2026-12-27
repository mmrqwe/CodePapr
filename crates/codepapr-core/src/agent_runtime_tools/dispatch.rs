use super::arguments::{
    arg_bool, arg_string, arg_string_req, arg_string_vec, arg_u8, arg_usize, extract_path,
    glob_to_regex, require_path, search_query,
};
use super::clock::local_time_now;
use super::commands::{dispatch_bash, dispatch_shell};
use super::edits::{
    apply_multi_patch, apply_patch_args, ast_pre_check, check_write_size, lsp_diagnostics_feedback,
    mutation_path, read_for_patch, text_arg, verify_written_target, verify_written_text,
};
use super::git::dispatch_git;
use super::permissions::{allow_codepapr_apps, ensure_codepapr_access, ensure_external_allowed};
use super::skills::dispatch_skill;
use super::{ok_result, HostedOutcome, HostedToolCancellation, RuntimeToolContext, ToolRequest};
use super::{FileVersions, TurnFiles};
use crate::events::SharedEventSink;
use crate::web::{fetch as web_fetch, search as web_search};
use crate::workspace_fs;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

pub(super) fn dispatch_tool(
    sink: &SharedEventSink,
    runtime_id: &str,
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
    cancel: &HostedToolCancellation,
    versions: &FileVersions,
) -> HostedOutcome {
    let files = versions.turn(&req.request_id, &ctx.workspace_path);
    let result = crate::lsp::with_tool_cancellation(Arc::clone(&cancel.flag), || {
        dispatch_tool_inner(sink, runtime_id, ctx, req, cancel, &files)
    });
    match result {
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
    files: &TurnFiles<'_>,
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
                path.clone(),
                arg_usize(args, "maxBytes"),
                arg_usize(args, "startLine"),
                arg_usize(args, "endLine"),
                arg_usize(args, "aroundLine"),
                arg_usize(args, "contextLines"),
            )?;
            if !result.truncated_by_bytes && !result.truncated_by_range {
                let requested = crate::shared::sanitize_workspace_path_input(Some(&path));
                files.record(&requested, &result.path, &result.content);
            }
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
            let path = mutation_path(args)?;
            let content = text_arg(args, "content")?;
            check_write_size(content.len())?;
            ensure_codepapr_access(&path, "write", &ctx.mode, include_apps)?;
            ensure_external_allowed(sink, runtime_id, ctx, req, &path, "write", cancel)?;
            // Only a missing file may be created. Keep an existing empty file
            // distinct from a missing one through preflight and publication.
            let before = match std::fs::symlink_metadata(Path::new(&ctx.workspace_path).join(&path))
            {
                Ok(_) => Some(read_for_patch(&ctx.workspace_path, &path)?),
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
                Err(err) => return Err(format!("无法检查原文件 {path}: {err}")),
            };
            let key = before.as_ref().map_or(path.as_str(), |r| r.path.as_str());
            let original = before.as_ref().map(|r| r.content.as_str());
            files.check(&path, key, original)?;
            let mut notes: Vec<String> = Vec::new();
            let (rejected, ast_note) = ast_pre_check(&path, original.unwrap_or_default(), content);
            if let Some(rejected) = rejected {
                return Err(rejected);
            }
            if let Some(ast_note) = ast_note {
                notes.push(ast_note);
            }
            let result = cancel.publish(|flag| {
                workspace_fs::write::write_text_file_if_unchanged_impl(
                    ctx.workspace_path.clone(),
                    path.clone(),
                    content.to_owned(),
                    original,
                    Some(flag),
                )
            })?;
            let (resolved, note) = verify_written_target(&ctx.workspace_path, &path, content)?;
            if let Some(verify_note) = note {
                notes.push(verify_note);
            }
            files.record(&path, resolved.as_deref().unwrap_or(key), content);
            let (diag_note, diagnostics) =
                lsp_diagnostics_feedback(sink, &ctx.workspace_path, &path);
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
            let path = mutation_path(args)?;
            ensure_codepapr_access(&path, "write", &ctx.mode, include_apps)?;
            ensure_external_allowed(sink, runtime_id, ctx, req, &path, "write", cancel)?;
            let before = read_for_patch(&ctx.workspace_path, &path)?;
            files.expected(&path, &before.path)?;
            let current = before.content;
            let patched =
                apply_patch_args(&path, &current, args).map_err(|err| format!("{path}: {err}"))?;
            let mut notes: Vec<String> = Vec::new();
            let (rejected, ast_note) = ast_pre_check(&path, &current, &patched.content);
            if let Some(rejected) = rejected {
                return Err(rejected);
            }
            if let Some(ast_note) = ast_note {
                notes.push(ast_note);
            }
            let result = cancel.publish(|flag| {
                workspace_fs::write::write_patch_file_if_active(
                    &ctx.workspace_path,
                    &path,
                    &patched.content,
                    Some(&current),
                    Some(flag),
                )
            })?;
            if let Some(verify_note) =
                verify_written_text(&ctx.workspace_path, &path, &patched.content)?
            {
                notes.push(verify_note);
            }
            files.record(&path, &before.path, &patched.content);
            let (diag_note, diagnostics) =
                lsp_diagnostics_feedback(sink, &ctx.workspace_path, &path);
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
            apply_multi_patch(sink, runtime_id, ctx, req, cancel, files)
        }
        "grep" | "workspace_search_text" => {
            let query = search_query(name, args)?;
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
                &cancel.flag,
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
            let raw_query = search_query(name, args)?;
            let is_glob = name == "glob";
            let query = if is_glob {
                glob_to_regex(&raw_query)
            } else {
                raw_query
            };
            let result = workspace_fs::search::search_workspace_paths_impl_full(
                ctx.workspace_path.clone(),
                query,
                arg_bool(args, "caseSensitive"),
                Some(is_glob || arg_bool(args, "isRegexp") == Some(true)),
                arg_usize(args, "maxResults"),
                Some(include_apps),
                arg_bool(args, "includeIgnoredDirs"),
                arg_string_vec(args, "includeGlobs"),
                arg_string_vec(args, "excludeGlobs"),
                false,
                &cancel.flag,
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
        | "workspace_restore_undo" => dispatch_git(ctx, name, args, cancel),
        "read_image" | "workspace_read_image" => {
            dispatch_read_image(sink, runtime_id, ctx, req, cancel)
        }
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
            let (value, mutated) = crate::agent_runtime_lsp::dispatch_checked(
                Some(&**sink),
                &ctx.workspace_path,
                name,
                args,
                Some(cancel),
                Some(files),
                &|path| ensure_codepapr_access(path, "write", &ctx.mode, include_apps),
            )?;
            Ok(HostedOutcome {
                result: Ok(value),
                mutated,
            })
        }
        "webfetch" | "web_fetch_url" | "web_download_file" => dispatch_webfetch(ctx, req),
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

pub(super) fn dispatch_webfetch(
    ctx: &RuntimeToolContext,
    req: &ToolRequest,
) -> Result<HostedOutcome, String> {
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
