//! Registry checks and removal run under the same lock. Waiting for process
//! exit must happen after releasing it, including for batch operations.
use super::{log_background_event, with_background_processes};
use crate::shared::{canonical_workspace, child_reap_timeout, normalize_workspace_filter};
use crate::shell::{
    process_tree::{kill_process_tree, wait_for_child_exit},
    types::{
        ManagedBackgroundProcess, StopAllBackgroundProcessesResult, StopBackgroundProcessResult,
    },
};
use std::{collections::HashMap, fs, path::Path, process::Child};

/// Identity captured from list_background_processes. A PID alone can be reused.
#[derive(serde::Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProcessIdentity {
    pub pid: u32,
    #[serde(alias = "started_at")]
    pub started_at: i64,
}

pub fn stop_background_process(
    pid: u32,
    source: Option<String>,
) -> Result<StopBackgroundProcessResult, String> {
    stop_background_process_if_matches(pid, source, None, None)
}

pub fn stop_background_process_if_matches(
    pid: u32,
    source: Option<String>,
    workspace_path: Option<String>,
    started_at: Option<i64>,
) -> Result<StopBackgroundProcessResult, String> {
    if started_at.is_some_and(|time| time < 0 || workspace_path.is_none()) {
        return Err(
            "Invalid parameter startedAt: expected a workspace and Unix milliseconds".into(),
        );
    }
    let workspace = super::normalize_background_filter(workspace_path)?;
    let source = source.unwrap_or_else(|| "unknown".to_string());
    // 锁内只做日志记录与移除；kill + 等待退出（最多 3s+）在锁外执行。
    // 旧实现持锁等待进程退出，单个慢退出进程会把所有后台进程的
    // list/spawn/stop 全部卡住（stop-all 场景为 N 倍）。
    // 代价：kill 期间进程不再出现在 list 中（短暂的可见性窗口），
    // 相比全局阻塞是可接受的取舍。
    let removed = with_background_processes(|processes| {
        let Some(process) = processes.get(&pid) else {
            return Ok(None);
        };

        if workspace
            .as_ref()
            .is_some_and(|key| &process.workspace_path != key)
            || started_at.is_some_and(|time| process.started_at != time)
        {
            return Err("进程或工作区已更改，请刷新进程列表后重试".into());
        }

        log_background_event(
            &process.workspace_path,
            format!(
                "stop-requested pid={pid} command={} source={source}",
                process.command
            ),
        );

        Ok(processes.remove(&pid))
    })?;

    let Some(mut process) = removed else {
        return Ok(StopBackgroundProcessResult {
            pid,
            stopped: false,
            reason: Some("not-found".to_string()),
        });
    };

    if child_is_running(&mut process.child) {
        let _ = kill_process_tree(&mut process.child);
        wait_for_child_exit(&mut process.child, child_reap_timeout());
    }

    if child_is_running(&mut process.child) {
        // kill 失败时写回注册表，避免进程从 UI 消失却仍在运行。
        let _ = with_background_processes(|processes| {
            processes.entry(pid).or_insert(process);
            Ok(())
        });
        return Ok(StopBackgroundProcessResult {
            pid,
            stopped: false,
            reason: Some("kill-failed".to_string()),
        });
    }

    Ok(StopBackgroundProcessResult {
        pid,
        stopped: true,
        reason: None,
    })
}

pub fn stop_all_background_processes(
    workspace_path: Option<String>,
    source: Option<String>,
) -> Result<StopAllBackgroundProcessesResult, String> {
    stop_background_processes_if_listed(workspace_path, source, None)
}

/// No selection preserves the existing stop-all API. An explicit empty list
/// never means "all", and a newly started replacement is not part of a list.
pub fn stop_background_processes_if_listed(
    workspace_path: Option<String>,
    source: Option<String>,
    processes: Option<Vec<ProcessIdentity>>,
) -> Result<StopAllBackgroundProcessesResult, String> {
    let workspace = normalize_workspace_filter(workspace_path)?;
    let selected = if let Some(processes) = processes {
        if workspace.is_none() {
            return Err("Invalid parameter workspacePath: required with processes".into());
        }
        let mut selected = HashMap::with_capacity(processes.len());
        for item in processes {
            if item.pid == 0
                || item.started_at < 0
                || selected.insert(item.pid, item.started_at).is_some()
            {
                return Err("Invalid parameter processes: expected unique positive PIDs and Unix milliseconds".into());
            }
        }
        Some(selected)
    } else {
        None
    };
    stop_matching_background_processes(source.as_deref().unwrap_or("unknown"), |process| {
        workspace
            .as_ref()
            .is_none_or(|key| &process.workspace_path == key)
            && selected
                .as_ref()
                .is_none_or(|list| list.get(&process.child.id()) == Some(&process.started_at))
    })
}

/// Stop only processes started on behalf of this installed app. A global app
/// may be used in several workspaces; ports and display names are not owners.
pub fn stop_app_background_processes(app_dir: &Path) -> Result<usize, String> {
    stop_owned_app_processes(app_dir, None)
}

/// When a project installs its own copy, keep the global copy in other
/// projects running. Both identifiers must match in the same registry lock.
pub fn stop_workspace_app_background_processes(
    app_dir: &Path,
    workspace_path: &str,
) -> Result<usize, String> {
    let workspace = canonical_workspace(workspace_path)?;
    stop_owned_app_processes(app_dir, Some(&workspace.to_string_lossy()))
}

fn stop_owned_app_processes(app_dir: &Path, workspace: Option<&str>) -> Result<usize, String> {
    let owner = fs::canonicalize(app_dir)
        .map_err(|err| format!("无法解析应用目录 {}: {err}", app_dir.display()))?;
    let result = stop_matching_background_processes("app-stop", |process| {
        process.app_dir.as_ref() == Some(&owner)
            && workspace.is_none_or(|key| process.workspace_path == key)
    })?;
    if result.failed > 0 {
        return Err(format!("仍有 {} 个应用进程无法停止", result.failed));
    }
    Ok(result.stopped)
}

fn stop_matching_background_processes(
    source: &str,
    matches: impl Fn(&ManagedBackgroundProcess) -> bool,
) -> Result<StopAllBackgroundProcessesResult, String> {
    let removed: Vec<_> = with_background_processes(|processes| {
        Ok(processes
            .extract_if(|_, process| matches(process))
            .collect())
    })?;

    let mut stopped = 0usize;
    let mut failed = Vec::new();
    for (pid, mut process) in removed {
        log_background_event(
            &process.workspace_path,
            format!(
                "stop-all-requested pid={pid} command={} source={source}",
                process.command
            ),
        );
        if child_is_running(&mut process.child) {
            let _ = kill_process_tree(&mut process.child);
            wait_for_child_exit(&mut process.child, child_reap_timeout());
        }
        if child_is_running(&mut process.child) {
            failed.push(process);
        } else {
            stopped += 1;
        }
    }

    let failed_count = failed.len();
    if !failed.is_empty() {
        let _ = with_background_processes(|processes| {
            for process in failed {
                let pid = process.child.id();
                processes.entry(pid).or_insert(process);
            }
            Ok(())
        });
    }

    Ok(StopAllBackgroundProcessesResult {
        stopped,
        failed: failed_count,
    })
}

fn child_is_running(child: &mut Child) -> bool {
    match child.try_wait() {
        Ok(Some(_)) => false,
        Ok(None) => true,
        Err(_) => true,
    }
}
