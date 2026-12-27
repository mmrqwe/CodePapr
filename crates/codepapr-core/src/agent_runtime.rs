//! Node sidecar for the Agent chat loop.
//!
//! One live Node process per client sink. Session switch reuses the live process
//! (`init` from the new agent). Crash recovery calls `agent_runtime_stop`
//! then start. UI talks NDJSON over stdin/stdout.
//! P2: `tool-request` for fs/bash/git/lsp/images/web/skill/shell is executed here instead of WebView JS.

use crate::agent_runtime_tools::{self, HostedTools};
mod context;
pub(crate) use context::{ToolContexts, TurnContext};
use crate::lsp_managed_tools;
use crate::shell::process_tree::{
    background_command, kill_process_tree, prepare_new_process_group, wait_for_child_exit,
};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, ExitStatus, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use crate::events::SharedEventSink;

pub(crate) const FRAME_EVENT: &str = "agent-runtime://frame";
const EXIT_EVENT: &str = "agent-runtime://exit";

struct RuntimeProcess {
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    hosted_tools: Arc<HostedTools>,
    sink: SharedEventSink,
}


#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct FrameEvent {
    runtime_id: String,
    message: serde_json::Value,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ExitEvent {
    runtime_id: String,
    code: Option<i32>,
    signal: Option<String>,
    error: Option<String>,
}

static RUNTIMES: OnceLock<Mutex<HashMap<String, RuntimeProcess>>> = OnceLock::new();
static START_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn runtimes() -> &'static Mutex<HashMap<String, RuntimeProcess>> {
    RUNTIMES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn start_lock() -> &'static Mutex<()> {
    START_LOCK.get_or_init(|| Mutex::new(()))
}

fn lock_runtimes() -> Result<std::sync::MutexGuard<'static, HashMap<String, RuntimeProcess>>, String> {
    runtimes()
        .lock()
        .map_err(|_| "agent runtime lock poisoned".to_string())
}

fn find_path_node() -> Option<PathBuf> {
    let name = if cfg!(windows) { "node.exe" } else { "node" };
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub fn resolve_node() -> Result<PathBuf, String> {
    if let Ok(custom) = std::env::var("CODEPAPR_AGENT_NODE") {
        let path = PathBuf::from(custom);
        if path.is_file() {
            return Ok(path);
        }
        return Err(format!(
            "CODEPAPR_AGENT_NODE is not a file: {}",
            path.display()
        ));
    }
    lsp_managed_tools::find_managed_node_command()
        .or_else(find_path_node)
        .ok_or_else(|| {
            "找不到 Node.js 运行时（打包 node-runtime 或 PATH 上的 node）".to_string()
        })
}

fn sidecar_script_candidates(resource_dir: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Ok(custom) = std::env::var("CODEPAPR_AGENT_SIDECAR_SCRIPT") {
        candidates.push(PathBuf::from(custom));
    }
    if let Some(resource_dir) = resource_dir {
        candidates.push(resource_dir.join("agent-runtime.mjs"));
        candidates.push(resource_dir.join("dist-sidecar").join("agent-runtime.mjs"));
        candidates.push(
            resource_dir
                .join("_up_")
                .join("dist-sidecar")
                .join("agent-runtime.mjs"),
        );
    }
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    candidates.push(manifest.join("../../packages/@codepapr/ui/dist-sidecar/agent-runtime.mjs"));
    candidates.push(manifest.join("../packages/@codepapr/ui/dist-sidecar/agent-runtime.mjs"));
    if let Some(ui_dir) = manifest.parent() {
        candidates.push(ui_dir.join("dist-sidecar").join("agent-runtime.mjs"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("agent-runtime.mjs"));
            candidates.push(dir.join("resources").join("agent-runtime.mjs"));
            candidates.push(dir.join("..").join("Resources").join("agent-runtime.mjs"));
            candidates.push(dir.join("dist-sidecar").join("agent-runtime.mjs"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("packages/@codepapr/ui/dist-sidecar/agent-runtime.mjs"));
        candidates.push(cwd.join("dist-sidecar/agent-runtime.mjs"));
    }
    candidates
}

pub fn resolve_sidecar_script(resource_dir: Option<&Path>) -> Result<PathBuf, String> {
    sidecar_script_candidates(resource_dir)
        .into_iter()
        .find(|path| path.is_file())
        .ok_or_else(|| {
            "找不到 agent sidecar 脚本 dist-sidecar/agent-runtime.mjs（先跑 npm run build:sidecar）"
                .to_string()
        })
}

fn pipe_stderr(stderr: std::process::ChildStderr) {
    thread::spawn(move || {
        let reader = BufReader::new(stderr);
        for line in reader.lines().map_while(Result::ok) {
            if !line.is_empty() {
                eprintln!("[agent-sidecar] {line}");
            }
        }
    });
}

fn emit_frames(
    sink: SharedEventSink,
    runtime_id: String,
    stdout: std::process::ChildStdout,
    hosted_tools: Arc<HostedTools>,
) {
    let reader = BufReader::new(stdout);
    for line in reader.lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let message = match serde_json::from_str::<serde_json::Value>(trimmed) {
            Ok(value) => value,
            Err(err) => serde_json::json!({
                "type": "worker-diagnostic",
                "message": format!("sidecar stdout is not JSON: {err}"),
                "detail": trimmed.chars().take(240).collect::<String>(),
            }),
        };
        dispatch_sidecar_frame(&sink, &runtime_id, &hosted_tools, message);
    }

    hosted_tools.close();
    let child = {
        let mut map = match lock_runtimes() {
            Ok(map) => map,
            Err(_) => return,
        };
        map.remove(&runtime_id)
    };
    if let Some(mut runtime) = child {
        drop(runtime.stdin);
        // A broken pipe (including invalid UTF-8) does not imply process
        // exit. The worker is no longer reachable through the runtime map.
        let status = reap_disconnected_worker(&mut runtime.child);
        emit_runtime_exit(&runtime.sink, runtime_id, status);
    }
}

fn reap_disconnected_worker(child: &mut Child) -> std::io::Result<ExitStatus> {
    wait_for_child_exit(child, std::time::Duration::from_millis(200));
    if let Some(status) = child.try_wait()? {
        return Ok(status);
    }
    kill_process_tree(child)?;
    wait_for_child_exit(child, crate::shared::child_reap_timeout());
    child.try_wait()?.ok_or_else(|| std::io::Error::new(
        std::io::ErrorKind::TimedOut,
        "Agent worker is still running after losing its output pipe",
    ))
}

fn emit_runtime_exit(sink: &SharedEventSink, runtime_id: String, status: std::io::Result<ExitStatus>) {
    let (code, error) = match status {
        Ok(status) => (status.code(), None),
        Err(err) => (None, Some(err.to_string())),
    };
    let event = ExitEvent {
        runtime_id,
        code,
        signal: None,
        error,
    };
    sink.emit(EXIT_EVENT, serde_json::to_value(event).unwrap_or_default());
}

fn dispatch_sidecar_frame(
    sink: &SharedEventSink,
    runtime_id: &str,
    hosted_tools: &Arc<HostedTools>,
    message: serde_json::Value,
) {
    let ty = message.get("type").and_then(|value| value.as_str()).unwrap_or("");
    if let Some(id) = message.get("requestId").and_then(serde_json::Value::as_str) {
        hosted_tools.contexts.complete(ty, id);
    }
    if ty == "tool-request" && agent_runtime_tools::should_host_in_rust(&message) {
        agent_runtime_tools::spawn_hosted_tool_request(
            hosted_tools, Arc::clone(sink), runtime_id.to_string(), message,
        );
        return;
    }
    if ty == "cancel-tool-request" {
        hosted_tools.cancel(&message);
    }
    sink.emit(
        FRAME_EVENT,
        serde_json::to_value(FrameEvent {
            runtime_id: runtime_id.to_string(),
            message,
        })
        .unwrap_or_default(),
    );
}

pub(crate) fn write_sidecar_stdin(runtime_id: &str, line: &str) -> Result<(), String> {
    // Native tool responses do not start a new turn and may contain large bodies.
    send_frame(runtime_id, line, false)
}

fn send_frame(runtime_id: &str, line: &str, from_client: bool) -> Result<(), String> {
    // A stalled pipe must not block other clients or prevent stop from killing its child.
    let (pipe, tools) = lock_runtimes()?
        .get(runtime_id)
        .map(|runtime| (Arc::clone(&runtime.stdin), Arc::clone(&runtime.hosted_tools)))
        .ok_or_else(|| format!("unknown agent runtime {runtime_id}"))?;
    let mut stdin = crate::shared::lock(&pipe);
    let request = if from_client { tools.contexts.record(line)? } else { None };
    let result = write_line(&mut *stdin, line);
    if result.is_err() {
        if let Some(id) = request {
            tools.contexts.discard(&id);
        }
    }
    result.map_err(|err| format!("write sidecar stdin: {err}"))
}

fn write_line(writer: &mut impl Write, line: &str) -> std::io::Result<()> {
    writer.write_all(line.as_bytes())?;
    if !line.ends_with('\n') {
        writer.write_all(b"\n")?;
    }
    writer.flush()
}

fn live_runtime_id(sink: &SharedEventSink) -> Result<Option<String>, String> {
    let mut map = lock_runtimes()?;
    let mut dead = Vec::new();
    let mut live = None;
    for (id, runtime) in map.iter_mut() {
        if !Arc::ptr_eq(&runtime.sink, sink) {
            continue;
        }
        match runtime.child.try_wait() {
            Ok(None) => {
                live = Some(id.clone());
                break;
            }
            Ok(Some(status)) => dead.push((id.clone(), Ok(status))),
            Err(err) => dead.push((id.clone(), Err(err))),
        }
    }
    let finished: Vec<_> = dead
        .into_iter()
        .filter_map(|(id, status)| {
            let runtime = map.remove(&id)?;
            Some((id, runtime, status))
        })
        .collect();
    drop(map);
    for (id, mut runtime, status) in finished {
        runtime.hosted_tools.close();
        if status.is_err() {
            drop(runtime.stdin);
            let _ = kill_process_tree(&mut runtime.child);
            wait_for_child_exit(&mut runtime.child, crate::shared::child_reap_timeout());
        }
        // The stdout reader can race startup after a crash. The side that
        // removes the runtime owns its single exit notification.
        emit_runtime_exit(&runtime.sink, id, status);
    }
    Ok(live)
}

pub fn agent_runtime_start(
    sink: SharedEventSink,
    resource_dir: Option<PathBuf>,
) -> Result<String, String> {
    let _guard = start_lock()
        .lock()
        .map_err(|_| "agent runtime start lock poisoned".to_string())?;
    if let Some(existing) = live_runtime_id(&sink)? {
        return Ok(existing);
    }
    let node = resolve_node()?;
    let script = resolve_sidecar_script(resource_dir.as_deref())?;
    let mut command = background_command(&node);
    command
        // Node 22 fails before loading the entry point for verbatim drive paths
        // returned by the Windows resource resolver (EISDIR on the drive).
        .arg(dunce::simplified(&script))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("NODE_NO_WARNINGS", "1");
    prepare_new_process_group(&mut command);
    let mut child = command.spawn().map_err(|err| {
        format!(
            "启动 agent sidecar 失败 ({} {}): {err}",
            node.display(),
            script.display()
        )
    })?;
    #[cfg(windows)]
    crate::shell::process_tree::assign_kill_on_close_job(&child);
    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "agent sidecar stdin missing".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "agent sidecar stdout missing".to_string())?;
    if let Some(stderr) = child.stderr.take() {
        pipe_stderr(stderr);
    }
    // A delayed send or stop may reach a replacement host after reconnect.
    // Do not recycle process-local IDs across host lifetimes.
    let runtime_id = format!("rt-{}", crate::shared::unique_id());
    let hosted_tools = Arc::new(HostedTools::new());
    {
        let mut map = lock_runtimes()?;
        map.insert(
            runtime_id.clone(),
            RuntimeProcess {
                child,
                stdin: Arc::new(Mutex::new(stdin)),
                hosted_tools: hosted_tools.clone(),
                sink: Arc::clone(&sink),
            },
        );
    }
    let sink_frames = Arc::clone(&sink);
    let id_frames = runtime_id.clone();
    thread::spawn(move || emit_frames(sink_frames, id_frames, stdout, hosted_tools));
    Ok(runtime_id)
}

pub fn agent_runtime_send(runtime_id: String, line: String) -> Result<(), String> {
    send_frame(&runtime_id, &line, true)
}

pub fn agent_runtime_stop(runtime_id: String) -> Result<(), String> {
    let _guard = start_lock()
        .lock()
        .map_err(|_| "agent runtime start lock poisoned".to_string())?;
    let runtime = {
        let mut map = lock_runtimes()?;
        map.remove(&runtime_id)
    };
    let Some(mut runtime) = runtime else {
        return Ok(());
    };
    runtime.hosted_tools.close();
    drop(runtime.stdin);
    let _ = kill_process_tree(&mut runtime.child);
    wait_for_child_exit(&mut runtime.child, crate::shared::child_reap_timeout());
    Ok(())
}

pub fn stop_all() {
    let ids: Vec<String> = match lock_runtimes() {
        Ok(map) => map.keys().cloned().collect(),
        Err(_) => return,
    };
    for id in ids {
        let _ = agent_runtime_stop(id);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn path_node_search_does_not_panic() {
        let _ = find_path_node();
    }

    #[test]
    fn startup_reaping_emits_exit_once_when_stdout_cleanup_runs_later() {
        let _guard = start_lock().lock().unwrap();
        let mut command = if cfg!(windows) {
            let mut command = std::process::Command::new("cmd.exe");
            command.args(["/C", "exit 7"]);
            command
        } else {
            let mut command = std::process::Command::new("/bin/sh");
            command.args(["-c", "exit 7"]);
            command
        };
        let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).spawn().unwrap();
        let stdin = child.stdin.take().unwrap();
        let stdout = child.stdout.take().unwrap();
        child.wait().unwrap();
        let hosted_tools = Arc::new(HostedTools::new());
        let (sender, receiver) = std::sync::mpsc::channel();
        let sink: SharedEventSink = Arc::new(crate::events::FnEventSink(move |event: &str, payload| {
            if event == EXIT_EVENT {
                sender.send(payload).unwrap();
            }
        }));
        let id = "test-startup-exit".to_string();
        lock_runtimes().unwrap().insert(
            id.clone(),
            RuntimeProcess { child, stdin: Arc::new(Mutex::new(stdin)), hosted_tools: hosted_tools.clone(), sink: sink.clone() },
        );

        live_runtime_id(&sink).unwrap();
        emit_frames(sink, id.clone(), stdout, hosted_tools);

        let exit = receiver.try_recv().unwrap();
        assert_eq!(exit["runtimeId"], id);
        assert_eq!(exit["code"], 7);
        assert!(receiver.try_recv().is_err());
    }
}
