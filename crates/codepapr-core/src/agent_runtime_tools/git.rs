use super::arguments::{arg_bool, arg_string, arg_string_req, arg_usize};
use super::clock::chrono_like_iso;
use super::{HostedOutcome, HostedToolCancellation, RuntimeToolContext};
use crate::git_operations;
use serde_json::{json, Value};
use std::path::Path;

// 缺省路径和无效路径必须区分。将字符串、空白或错误类型过滤成 [] 会把 restore 误扩为全仓。
pub(super) fn git_pathspecs(args: &Value) -> Result<Vec<String>, String> {
    let Some(value) = args.get("pathspecs") else {
        return Ok(Vec::new());
    };
    let paths: Vec<String> = serde_json::from_value(value.clone())
        .map_err(|_| "pathspecs 必须是非空字符串数组".to_string())?;
    git_operations::requested_paths(Some(paths))
}

pub(super) fn dispatch_git(
    ctx: &RuntimeToolContext,
    name: &str,
    args: &Value,
    cancel: &HostedToolCancellation,
) -> Result<HostedOutcome, String> {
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
            let pathspecs = git_pathspecs(args)?;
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
            let result = cancel.publish_git(workspace, || {
                git_operations::branch::git_branch_checkout_impl(
                    workspace,
                    &branch_name,
                    arg_bool(args, "create").unwrap_or(false),
                    arg_bool(args, "createIfMissing").unwrap_or(true),
                    arg_string(args, &["startPoint"]).as_deref(),
                )
            })?;
            git_op_json("branch_checkout", result)
        }
        "stage" | "workspace_git_stage" => {
            let pathspecs = git_pathspecs(args)?;
            let stage_all = arg_bool(args, "all").unwrap_or(pathspecs.is_empty());
            let result = cancel.publish_git(workspace, || {
                git_operations::stage::git_stage_impl(workspace, stage_all, &pathspecs)
            })?;
            git_op_json("stage", result)
        }
        "commit" | "workspace_git_commit" => {
            let message = arg_string_req(args, &["message"])?;
            let pathspecs = git_pathspecs(args)?;
            let result = cancel.publish_git(workspace, || {
                git_operations::commit::git_commit_impl(
                    workspace,
                    &message,
                    arg_bool(args, "stageAll").unwrap_or(false),
                    &pathspecs,
                    arg_bool(args, "allowEmpty").unwrap_or(false),
                )
            })?;
            git_op_json("commit", result)
        }
        "restore" | "workspace_git_restore" => {
            if let Some(source) = arg_string(args, &["source"]) {
                git_operations::validate_git_ref(&source, "source")?;
            }
            let pathspecs = git_pathspecs(args)?;
            let result = cancel.publish_git(workspace, || {
                git_operations::restore_files::git_restore_files_impl(
                    workspace,
                    &pathspecs,
                    arg_string(args, &["source"]).as_deref(),
                    arg_bool(args, "includeUntracked"),
                )
            })?;
            git_op_json("restore", result)
        }
        "reset" | "workspace_git_reset" => {
            let target = arg_string_req(args, &["target"])?;
            git_operations::validate_git_ref(&target, "target")?;
            let result = cancel.publish_git(workspace, || {
                crate::snapshot::RestoreEngine::new(workspace).execute(&target)
            })??;
            let message = if result.no_changes {
                format!("工作区已处于 {target}，未更改文件或备份。")
            } else if result.ok {
                format!(
                    "已回退到 {target}，备份引用 {}，恢复 {} 个文件。",
                    result.backup_ref.as_deref().unwrap_or("N/A"),
                    result.files_restored
                )
            } else {
                result
                    .error
                    .clone()
                    .unwrap_or_else(|| "回退失败。".to_string())
            };
            return Ok(HostedOutcome {
                result: Ok(json!({
                    "available": true,
                    "isRepo": true,
                    "ok": result.ok,
                    "raw": "",
                    "action": "reset",
                    "message": message,
                    "noChanges": result.no_changes,
                    "backupBranch": result.backup_ref,
                    "target": target,
                })),
                mutated: if result.no_changes {
                    Vec::new()
                } else {
                    vec![".".to_string()]
                },
            });
        }
        "undo" | "workspace_restore_undo" => {
            cancel.publish_git(workspace, || {
                crate::snapshot::RestoreEngine::new(workspace).undo(None)
            })??;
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
