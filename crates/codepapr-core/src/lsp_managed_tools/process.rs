use super::command_exists;
use crate::shell::process_tree::{background_command, prepare_new_process_group};
use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

pub(super) struct ManagedCommandOutput {
    pub(super) status_code: Option<i32>,
    pub(super) stdout: String,
    pub(super) stderr: String,
    pub(super) timed_out: bool,
}

pub(super) fn run_command_with_timeout_owned(
    command: &str,
    args: &[String],
    cwd: &Path,
    timeout: Duration,
) -> Result<ManagedCommandOutput, String> {
    let arg_refs = args.iter().map(String::as_str).collect::<Vec<_>>();
    run_command_with_timeout(command, &arg_refs, cwd, timeout)
}

pub(super) fn run_command_with_timeout(
    command: &str,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
) -> Result<ManagedCommandOutput, String> {
    run_prepared_command_with_timeout(background_command(command), command, args, cwd, timeout)
}

pub(super) fn run_prepared_command_with_timeout(
    mut cmd: Command,
    command: &str,
    args: &[&str],
    cwd: &Path,
    timeout: Duration,
) -> Result<ManagedCommandOutput, String> {
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 独立进程组：超时 kill 必须连孙进程一起杀（go install / npm / sh -c
    // 包装都会再派生子进程）。旧实现只杀直接子进程，孙进程继续持有管道
    // 写端 → stdout 读线程永远等不到 EOF → join 永久阻塞。
    prepare_new_process_group(&mut cmd);
    let child = cmd
        .spawn()
        .map_err(|err| format!("启动命令 `{}` 失败: {err}", command_display(command, args)))?;
    #[cfg(windows)]
    crate::shell::process_tree::assign_kill_on_close_job(&child);

    let (status_code, stdout, stderr, timed_out) =
        crate::shell::background::collect_command_output_with_cancel(child, timeout, None)
            .map_err(|err| format!("{}: {err}", command_display(command, args)))?;
    Ok(ManagedCommandOutput {
        status_code,
        stdout,
        stderr,
        timed_out,
    })
}

pub(super) fn rustup_which_rust_analyzer(workspace: &Path) -> Option<PathBuf> {
    if !command_exists("rustup") {
        return None;
    }

    let output = run_command_with_timeout(
        "rustup",
        &["which", "rust-analyzer"],
        workspace,
        Duration::from_secs(10),
    )
    .ok()?;
    if output.status_code != Some(0) {
        return None;
    }

    let path = PathBuf::from(output.stdout.trim());
    path.is_file().then_some(path)
}

pub(super) fn rust_analyzer_command_works(command: &str, workspace: &Path) -> bool {
    run_command_with_timeout(command, &["--version"], workspace, Duration::from_secs(10))
        .map(|output| output.status_code == Some(0))
        .unwrap_or(false)
}

pub(super) fn format_command_failure(command: &str, output: &ManagedCommandOutput) -> String {
    let mut details = Vec::new();
    if output.timed_out {
        details.push("命令超时".to_string());
    }
    if let Some(status) = output.status_code {
        details.push(format!("退出码 {status}"));
    }
    let stdout = output.stdout.trim();
    if !stdout.is_empty() {
        details.push(format!("stdout: {stdout}"));
    }
    let stderr = output.stderr.trim();
    if !stderr.is_empty() {
        details.push(format!("stderr: {stderr}"));
    }
    format!("{command} 失败: {}", details.join("; "))
}

fn command_display(command: &str, args: &[&str]) -> String {
    format!("{} {}", command, args.join(" ")).trim().to_string()
}
