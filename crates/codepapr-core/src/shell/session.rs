use super::output::{snapshot_tail as snapshot_shell_output, spawn_log_reader};
use crate::shared::{
    canonical_workspace, child_reap_timeout, normalize_workspace_filter, unix_millis,
};
use crate::shell::dangerous::{detect_fatal_block_invocation, detect_fatal_block_reason};
use crate::shell::guard::{
    build_shell_command_line, create_shell_session_id, detect_default_shell,
    find_unquoted_shell_version_constraint, write_shell_payload,
};
use crate::shell::process_tree::{prepare_new_process_group, wait_for_child_exit, ProcessTree};
use crate::shell::sandbox::sandboxed_command;
use crate::shell::sandbox::{validate_restricted_command, validate_restricted_shell_command};
use crate::shell::types::{
    ManagedShellSession, ShellCloseSessionResult, ShellReadOutputResult, ShellSendInputResult,
    ShellSessionEntry, ShellSessionResult,
};
use std::{
    collections::{HashMap, VecDeque},
    path::Path,
    process::Stdio,
    sync::{atomic::AtomicU64, Arc, Mutex, OnceLock},
};

const MAX_TERMINAL_OUTPUT_LINES: usize = 200;

#[cfg(test)]
mod tests;

pub(crate) static SHELL_SESSIONS: OnceLock<Mutex<HashMap<String, ManagedShellSession>>> =
    OnceLock::new();
pub(crate) static SHELL_SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);

pub(crate) fn shell_sessions() -> &'static Mutex<HashMap<String, ManagedShellSession>> {
    SHELL_SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn cleanup_finished_shell_sessions(sessions: &mut HashMap<String, ManagedShellSession>) {
    let finished_ids: Vec<String> = sessions
        .iter_mut()
        .filter_map(
            |(session_id, session)| match session.process.child.try_wait() {
                Ok(Some(_)) => Some(session_id.clone()),
                Ok(None) => None,
                Err(_) => Some(session_id.clone()),
            },
        )
        .collect();

    for session_id in finished_ids {
        sessions.remove(&session_id);
    }
}

pub(crate) fn with_shell_sessions<T>(
    handler: impl FnOnce(&mut HashMap<String, ManagedShellSession>) -> Result<T, String>,
) -> Result<T, String> {
    let mut sessions = shell_sessions()
        .lock()
        .map_err(|_| "Shell 会话注册表锁定失败".to_string())?;
    cleanup_finished_shell_sessions(&mut sessions);
    handler(&mut sessions)
}

pub fn open_shell_session(
    workspace_path: String,
    shell: Option<String>,
) -> Result<ShellSessionResult, String> {
    let workspace = canonical_workspace(&workspace_path)?;
    let shell = detect_default_shell(shell)?;
    let mut shell_cmd = sandboxed_command(&shell, &[], &workspace, None, &workspace)?;
    shell_cmd
        .current_dir(&workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    prepare_new_process_group(&mut shell_cmd);
    let mut process = shell_cmd
        .spawn()
        .map(ProcessTree::private)
        .map_err(|err| format!("启动 Shell 会话失败: {err}"))?;
    let child = &mut process.child;
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法捕获 Shell 标准输入".to_string())?;
    let output_tail = Arc::new(Mutex::new(VecDeque::new()));

    if let Some(stdout) = child.stdout.take() {
        spawn_log_reader(
            stdout,
            Arc::clone(&output_tail),
            "out",
            MAX_TERMINAL_OUTPUT_LINES,
        );
    }
    if let Some(stderr) = child.stderr.take() {
        spawn_log_reader(
            stderr,
            Arc::clone(&output_tail),
            "err",
            MAX_TERMINAL_OUTPUT_LINES,
        );
    }

    let session_id = create_shell_session_id()?;
    let started_at = unix_millis()?;
    let workspace_path = workspace.to_string_lossy().to_string();

    with_shell_sessions(|sessions| {
        sessions.insert(
            session_id.clone(),
            ManagedShellSession {
                process,
                stdin: Arc::new(Mutex::new(stdin)),
                shell: shell.clone(),
                workspace_path: workspace_path.clone(),
                started_at,
                output_tail: Arc::clone(&output_tail),
            },
        );
        Ok(())
    })?;

    Ok(ShellSessionResult {
        session_id,
        shell,
        workspace_path,
        started_at,
        output_tail: snapshot_shell_output(&output_tail),
    })
}

pub fn list_shell_sessions(
    workspace_path: Option<String>,
) -> Result<Vec<ShellSessionEntry>, String> {
    let workspace_filter = normalize_workspace_filter(workspace_path)?;

    with_shell_sessions(|sessions| {
        let mut entries: Vec<ShellSessionEntry> = sessions
            .iter()
            .filter(|(_, session)| {
                workspace_filter
                    .as_ref()
                    .map(|filter| &session.workspace_path == filter)
                    .unwrap_or(true)
            })
            .map(|(session_id, session)| ShellSessionEntry {
                session_id: session_id.clone(),
                shell: session.shell.clone(),
                workspace_path: session.workspace_path.clone(),
                started_at: session.started_at,
                output_tail: snapshot_shell_output(&session.output_tail),
                active: true,
            })
            .collect();

        entries.sort_by(|left, right| {
            right
                .started_at
                .cmp(&left.started_at)
                .then_with(|| left.session_id.cmp(&right.session_id))
        });

        Ok(entries)
    })
}

pub fn read_shell_output(session_id: String) -> Result<ShellReadOutputResult, String> {
    with_shell_sessions(|sessions| {
        let session = sessions
            .get(&session_id)
            .ok_or_else(|| format!("Shell 会话不存在: {session_id}"))?;

        Ok(ShellReadOutputResult {
            session_id,
            output_tail: snapshot_shell_output(&session.output_tail),
            active: true,
        })
    })
}

fn send_checked_payload(
    session_id: &str,
    prepare: impl FnOnce(&Path, &str) -> Result<String, String>,
) -> Result<ShellSendInputResult, String> {
    // Neither filesystem checks nor a full stdin pipe should delay close.
    let (stdin, workspace, shell) = with_shell_sessions(|sessions| {
        let session = sessions
            .get(session_id)
            .ok_or_else(|| format!("Shell 会话不存在: {session_id}"))?;
        Ok((
            Arc::clone(&session.stdin),
            session.workspace_path.clone(),
            session.shell.clone(),
        ))
    })?;
    let payload = prepare(Path::new(&workspace), &shell)?;
    write_shell_payload(session_id, &stdin, payload)
}

pub fn send_shell_input(session_id: String, input: String) -> Result<ShellSendInputResult, String> {
    send_checked_payload(&session_id, |workspace, _| {
        validate_restricted_shell_command(&input, workspace)?;
        crate::shell::path_guard::ensure_command_paths_accessible(workspace, &input, &[])?;

        if let Some(reason) = detect_fatal_block_reason(&input) {
            return Err(format!(
                "高危命令被拦截：{reason}。如确需执行，请用户在终端手动运行。"
            ));
        }

        if let Some(token) = find_unquoted_shell_version_constraint(&input) {
            return Err(format!(
                "检测到未加引号的版本约束 {token:?}。这会在 shell 中被解析成重定向并生成空文件。请把该参数包在引号里后重试，例如 '{token}'。"
            ));
        }

        Ok(input)
    })
}

pub fn send_shell_command(
    session_id: String,
    command: String,
    args: Option<Vec<String>>,
) -> Result<ShellSendInputResult, String> {
    send_checked_payload(&session_id, |workspace, shell| {
        let args = args.as_deref().unwrap_or(&[]);
        validate_restricted_command(&command, args, workspace)?;
        crate::shell::path_guard::ensure_command_paths_accessible(workspace, &command, args)?;
        if let Some(reason) = detect_fatal_block_invocation(&command, args) {
            return Err(format!(
                "高危命令被拦截：{reason}。如确需执行，请用户在终端手动运行。"
            ));
        }
        build_shell_command_line(shell, &command, args)
    })
}

pub fn close_shell_session(session_id: String) -> Result<ShellCloseSessionResult, String> {
    // 锁内只做移除；kill + 等待退出（最多 3s+）在锁外执行，
    // 否则单个慢退出进程会把所有会话操作卡住。
    let removed = with_shell_sessions(|sessions| Ok(sessions.remove(&session_id)))?;
    let Some(session) = removed else {
        return Ok(ShellCloseSessionResult {
            session_id,
            closed: false,
        });
    };

    stop_session(session);

    Ok(ShellCloseSessionResult {
        session_id,
        closed: true,
    })
}

fn stop_session(mut session: ManagedShellSession) {
    // Never acquire the stdin lock: a writer may be waiting for these readers.
    let _ = session.process.stop();
    wait_for_child_exit(&mut session.process.child, child_reap_timeout());
}

pub fn stop_all_shell_sessions() {
    // 先在锁内取走全部会话，再在锁外逐个 kill，避免持锁等待进程退出。
    let drained: Vec<ManagedShellSession> = match shell_sessions().lock() {
        Ok(mut sessions) => sessions.drain().map(|(_, session)| session).collect(),
        Err(_) => return,
    };
    for session in drained {
        stop_session(session);
    }
}
