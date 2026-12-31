//! Thin JSON-RPC client that talks to a local `codepapr-server` over TCP.
//!
//! Desktop startup either connects to `CODEPAPR_SERVER_URL` or spawns
//! `codepapr-server --port 0` and attaches to the bound loopback port.
//! Core events arrive as JSON-RPC notifications `{ method: "event", params }`
//! and are forwarded onto the Tauri event bus.

use codepapr_core::host_rpc::{self, CallError, HostRpc};
use codepapr_core::shared::lock;
use codepapr_core::shell::process_tree::{background_command, wait_for_child_exit};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};
mod mcp_prompts;
mod recovery;
use mcp_prompts::PendingPrompts;
use recovery::HostState;

pub(super) const BUNDLED_HOST: &str = if cfg!(feature = "full") {
    "codepapr-host"
} else {
    "codepapr-host-lite"
};

const AGENT_EXIT: &str = "agent-runtime://exit";

// Cover all early returns too (token write, port discovery, handshake, init).
struct ManagedChild(Child);

impl Drop for ManagedChild {
    fn drop(&mut self) {
        drop(self.0.stdin.take());
        if !matches!(self.0.try_wait(), Ok(Some(_))) {
            let _ = self.0.kill();
            wait_for_child_exit(&mut self.0, codepapr_core::shared::child_reap_timeout());
        }
    }
}

pub struct HostHandle {
    rpc: HostRpc,
    active_agent: Arc<Mutex<Option<String>>>,
    mcp_prompts: Arc<PendingPrompts>,
    child: Mutex<Option<ManagedChild>>,
    /// 外部宿主由其它客户端共享，不自动重启，也不在退出时全局停服。
    owned: bool,
}

static SLOT: Mutex<Option<Arc<HostHandle>>> = Mutex::new(None);
static APP: OnceLock<AppHandle> = OnceLock::new();
// Serialize transitions in process-local state with private host replacement.
static RECONNECT: tokio::sync::Mutex<HostState> = tokio::sync::Mutex::const_new(HostState::new());
static STOPPED: AtomicBool = AtomicBool::new(false);

fn current_host() -> Option<Arc<HostHandle>> {
    SLOT.lock().unwrap_or_else(|err| err.into_inner()).clone()
}

fn publish(handle: HostHandle) -> Result<Arc<HostHandle>, String> {
    let mut slot = lock(&SLOT);
    if STOPPED.load(Ordering::SeqCst) {
        return Err("codepapr-server 正在关闭".to_string());
    }
    let host = Arc::new(handle);
    *slot = Some(Arc::clone(&host));
    Ok(host)
}

pub fn shutdown() {
    // Also close the gate if the first spawn or a reconnect is still pending.
    STOPPED.store(true, Ordering::SeqCst);
    let host = lock(&SLOT).take();
    if let Some(host) = host.filter(|host| host.owned) {
        host.stop_owned();
    }
}

pub async fn call(app: &AppHandle, method: &str, params: Value) -> Result<Value, String> {
    let update = if HostState::tracks(method) {
        let mut state = RECONNECT.lock().await;
        state.begin(method);
        Some(state)
    } else {
        None
    };
    let host = ensure_connected(app, update.as_deref()).await?;
    let result = match host.invoke_once(method, &params).await {
        Err(CallError::NotSent) if host.owned && !STOPPED.load(Ordering::SeqCst) => {
            reconnect_owned(app, update.as_deref())
                .await?
                .invoke_once(method, &params)
                .await
        }
        result => result,
    }
    .map_err(|err| err.to_string())?;
    if let Some(mut state) = update {
        state.confirmed(method, &params);
    }
    Ok(result)
}

#[cfg(test)]
pub fn started() -> bool {
    APP.get().is_some()
}

#[cfg(all(test, windows, feature = "custom-protocol"))]
pub fn stop_fixture_host() {
    let host = current_host().expect("fixture host");
    assert!(host.owned);
    host.stop_owned();
}

pub fn call_blocking(method: &str, params: Value) -> Result<Value, String> {
    let Some(app) = APP.get() else {
        let host = current_host().ok_or_else(|| "codepapr-server 尚未连接".to_string())?;
        return tauri::async_runtime::block_on(host.invoke(method, params));
    };
    tauri::async_runtime::block_on(call(app, method, params))
}

async fn ensure_connected(
    app: &AppHandle,
    update: Option<&HostState>,
) -> Result<Arc<HostHandle>, String> {
    if STOPPED.load(Ordering::SeqCst) {
        return Err("codepapr-server 正在关闭".to_string());
    }
    if let Some(host) = current_host() {
        if host.rpc.is_connected() {
            return Ok(host);
        }
        if !host.owned {
            return Err("codepapr-server 连接已断开，外部宿主不会自动重连".to_string());
        }
    } else if std::env::var("CODEPAPR_SERVER_URL").is_ok() {
        return Err("codepapr-server 尚未连接".to_string());
    }
    reconnect_owned(app, update).await
}

async fn reconnect_owned(
    app: &AppHandle,
    update: Option<&HostState>,
) -> Result<Arc<HostHandle>, String> {
    let gate;
    let state = match update {
        Some(held) => held,
        None => {
            gate = RECONNECT.lock().await;
            &*gate
        }
    };
    if STOPPED.load(Ordering::SeqCst) {
        return Err("codepapr-server 正在关闭".to_string());
    }
    if let Some(host) = current_host() {
        if host.rpc.is_connected() {
            return Ok(host);
        }
        if !host.owned {
            return Err("codepapr-server 连接已断开，外部宿主不会自动重连".to_string());
        }
        // A disconnected transport can leave a healthy server with live
        // children. Let it clean up without blocking an async worker.
        tokio::task::spawn_blocking(move || host.stop_owned())
            .await
            .map_err(|err| format!("无法回收旧宿主: {err}"))?;
    }
    let mut last_err = "未知错误".to_string();
    for attempt in 0..3 {
        if attempt > 0 {
            tokio::time::sleep(Duration::from_millis(200 * (1 << (attempt - 1)))).await;
        }
        if STOPPED.load(Ordering::SeqCst) {
            return Err("codepapr-server 正在关闭".to_string());
        }
        match spawn_and_connect(app.clone()).await {
            Ok(handle) => {
                if let Err(err) = handle.initialize().await {
                    last_err = err;
                    handle.reap_child();
                    continue;
                }
                if STOPPED.load(Ordering::SeqCst) {
                    return Err("codepapr-server 正在关闭".to_string());
                }
                let restored = match state.restore(&handle.rpc).await {
                    Ok(watching) => watching,
                    Err(err) => {
                        last_err = err;
                        handle.reap_child();
                        continue;
                    }
                };
                let host = publish(handle)?;
                if restored && !STOPPED.load(Ordering::SeqCst) {
                    // Catch up on changes made while there was no listener.
                    let _ = app.emit(
                        codepapr_core::workspace_fs::watcher::WORKSPACE_CHANGED_EVENT,
                        json!({}),
                    );
                }
                return Ok(host);
            }
            Err(err) => last_err = err,
        }
    }
    Err(format!("重连 codepapr-server 失败: {last_err}"))
}

impl HostHandle {
    async fn invoke_once(&self, method: &str, params: &Value) -> Result<Value, CallError> {
        let reply = self.rpc.call(method, params).await;
        if method == "mcp/confirmResponse" {
            self.mcp_prompts.finished(params);
        }
        let result = reply?;
        match method {
            "agent/start" => {
                let mut active = lock(&self.active_agent);
                if !self.rpc.is_connected() {
                    return Err(CallError::Disconnected);
                }
                *active = result["runtimeId"].as_str().map(str::to_owned);
            }
            "agent/stop" => clear_agent(&self.active_agent, params),
            _ => {}
        }
        Ok(result)
    }

    async fn invoke(&self, method: &str, params: Value) -> Result<Value, String> {
        self.invoke_once(method, &params)
            .await
            .map_err(|err| err.to_string())
    }

    async fn initialize(&self) -> Result<(), String> {
        let _hello = tokio::time::timeout(
            Duration::from_secs(10),
            self.invoke("initialize", json!({})),
        )
        .await
        .map_err(|_| "codepapr-server 初始化超时".to_string())??;
        #[cfg(not(feature = "full"))]
        if _hello["capabilities"]["lsp"] != false || _hello["capabilities"]["agent"] != false {
            return Err("CodePapr Lite 需要使用 Lite 宿主".into());
        }
        Ok(())
    }

    fn reap_child(&self) {
        let child = lock(&self.child).take();
        drop(child);
    }

    fn stop_owned(&self) {
        // The server has one cleanup path for orderly and unexpected parent
        // exit. Give it time to drain its children before the Drop fallback.
        let child = lock(&self.child).take();
        if let Some(mut child) = child {
            drop(child.0.stdin.take());
            wait_for_child_exit(&mut child.0, Duration::from_secs(5));
        }
    }
}

pub async fn start(app: &AppHandle) -> Result<Arc<HostHandle>, String> {
    eprintln!("[CodePapr] host::start begin");
    let _ = APP.set(app.clone());
    if let Ok(addr) = std::env::var("CODEPAPR_SERVER_URL") {
        eprintln!("[CodePapr] host::start connect_tcp {addr}");
        let token = std::env::var("CODEPAPR_AUTH_TOKEN")
            .map_err(|_| "CODEPAPR_SERVER_URL 需要同时设置 CODEPAPR_AUTH_TOKEN".to_string())?;
        let handle = connect_tcp(&addr, None, app.clone(), &token).await?;
        eprintln!("[CodePapr] host::start connected, sending initialize");
        handle.initialize().await?;
        eprintln!("[CodePapr] host::start initialize ok");
        return publish(handle);
    }
    eprintln!("[CodePapr] host::start spawn_and_connect");
    reconnect_owned(app, None).await
}

async fn spawn_and_connect(app: AppHandle) -> Result<HostHandle, String> {
    let resource_dir = app.path().resource_dir().ok();
    eprintln!("[CodePapr] host: resource_dir={resource_dir:?}");
    let server_bin = find_server_binary(resource_dir.as_deref())?;
    eprintln!("[CodePapr] host: server_bin={}", server_bin.display());
    let port_file =
        std::env::temp_dir().join(format!("codepapr-server-{}.port", std::process::id()));
    let _ = std::fs::remove_file(&port_file);
    eprintln!("[CodePapr] host: spawning");

    let token = codepapr_core::host_auth::random_token();
    let mut cmd = background_command(&server_bin);
    cmd.arg("--port")
        .arg("0")
        .arg("--port-file")
        .arg(&port_file)
        .arg("--auth-stdin")
        .arg("--exit-on-stdin-close")
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());

    let mut child = ManagedChild(cmd.spawn().map_err(|e| {
        format!(
            "Failed to spawn codepapr-server ({}): {e}",
            server_bin.display()
        )
    })?);
    if let Some(stdin) = child.0.stdin.as_mut() {
        use std::io::Write;
        // Keep the parent end open for the lifetime of the owned server.
        writeln!(stdin, "{token}").map_err(|err| format!("写入宿主认证令牌失败: {err}"))?;
    } else {
        return Err("宿主进程没有标准输入，无法传递认证令牌".to_string());
    }

    eprintln!("[CodePapr] host: spawned pid={}", child.0.id());
    let stderr = child.0.stderr.take();
    let (port, child) = tokio::task::spawn_blocking(move || {
        let result = wait_for_bound_port(&port_file, stderr, &mut child.0);
        let _ = std::fs::remove_file(&port_file);
        result.map(|port| (port, child))
    })
    .await
    .map_err(|err| format!("等待宿主端口失败: {err}"))??;
    eprintln!("[CodePapr] host: bound port {port}, connecting");
    connect_tcp(&format!("127.0.0.1:{port}"), Some(child), app, &token).await
}

fn wait_for_bound_port(
    port_file: &Path,
    stderr: Option<std::process::ChildStderr>,
    child: &mut Child,
) -> Result<u16, String> {
    let deadline = Instant::now() + Duration::from_secs(15);
    let stderr_port = Arc::new(Mutex::new(None::<u16>));
    if let Some(stderr) = stderr {
        let slot = Arc::clone(&stderr_port);
        std::thread::spawn(move || {
            use std::io::BufRead;
            let reader = std::io::BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if let Some(port) = parse_listen_port(&line) {
                    *slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(port);
                }
                // Keep draining until the child exits. Closing this pipe early
                // SIGPIPEs codepapr-server when it logs "client connected".
                eprintln!("{line}");
            }
        });
    }

    while Instant::now() < deadline {
        if let Ok(Some(status)) = child.try_wait() {
            return Err(format!("codepapr-server 启动时已退出 ({status})"));
        }
        if let Ok(text) = std::fs::read_to_string(port_file) {
            if let Ok(port) = text.trim().parse::<u16>() {
                if port > 0 {
                    return Ok(port);
                }
            }
        }
        if let Some(port) = *stderr_port.lock().unwrap_or_else(|e| e.into_inner()) {
            return Ok(port);
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    Err("Timed out waiting for codepapr-server to bind a TCP port".to_string())
}

fn parse_listen_port(line: &str) -> Option<u16> {
    let marker = "[codepapr-server] listening on ";
    let rest = line.trim().strip_prefix(marker)?;
    rest.rsplit(':').next()?.parse().ok()
}

fn clear_agent(active: &Mutex<Option<String>>, payload: &Value) {
    let mut id = lock(active);
    if id.as_deref() == payload["runtimeId"].as_str() {
        *id = None;
    }
}

async fn connect_tcp(
    addr: &str,
    child: Option<ManagedChild>,
    app: AppHandle,
    token: &str,
) -> Result<HostHandle, String> {
    let (reader, writer) = host_rpc::connect(addr, token).await?.into_split();
    let active_agent = Arc::new(Mutex::new(None));
    let mcp_prompts = Arc::new(PendingPrompts::default());
    let prompts = mcp_prompts.clone();
    let exiting = active_agent.clone();
    let desktop = app.clone();
    let rpc = HostRpc::new(reader, writer, move |notification| {
        if notification.method == "event" {
            if let Some(event) = notification.params["event"]
                .as_str()
                .filter(|s| !s.is_empty())
            {
                let payload = &notification.params["payload"];
                prompts.observe(event, payload);
                if event == AGENT_EXIT {
                    clear_agent(&exiting, payload);
                }
                let _ = app.emit(event, payload);
            }
        }
    });
    // A lost host cannot send a final sidecar event. Release pending chat,
    // tool and permission requests even when no other RPC is in flight.
    let disconnected = rpc.closed();
    let active = active_agent.clone();
    let prompts = mcp_prompts.clone();
    tokio::spawn(async move {
        disconnected.await;
        if !STOPPED.load(Ordering::SeqCst) {
            prompts.disconnected(|event, payload| {
                let _ = desktop.emit(event, payload);
            });
        }
        let runtime = lock(&active).take();
        if let Some(id) = runtime.filter(|_| !STOPPED.load(Ordering::SeqCst)) {
            let _ = desktop.emit(AGENT_EXIT, json!({
                "runtimeId": id, "error": "codepapr-server connection lost"
            }));
        }
    });
    Ok(HostHandle {
        rpc,
        active_agent,
        mcp_prompts,
        owned: child.is_some(),
        child: Mutex::new(child),
    })
}

fn find_server_binary(resource_dir: Option<&Path>) -> Result<PathBuf, String> {
    if let Ok(env_path) = std::env::var("CODEPAPR_SERVER_BIN") {
        let p = PathBuf::from(env_path);
        if p.is_file() {
            return Ok(p);
        }
        return Err(format!(
            "CODEPAPR_SERVER_BIN is not a file: {}",
            p.display()
        ));
    }

    // Tauri copies externalBin to Cargo's profile directory. Give this copy
    // a distinct name so a stale staged release never overwrites the CLI's
    // independently built codepapr-server, including during cargo test.
    let exe = std::env::current_exe().ok();
    if let Some(server) = bundled_host(exe.as_deref().and_then(Path::parent), resource_dir) {
        return Ok(server);
    }
    if !cfg!(feature = "full") {
        return Err("Missing the bundled CodePapr Lite host. Please reinstall CodePapr Lite.".into());
    }

    let bin_name = if cfg!(windows) {
        "codepapr-server.exe"
    } else {
        "codepapr-server"
    };
    for folder in ["debug", "release"] {
        let candidate = Path::new("target").join(folder).join(bin_name);
        if candidate.is_file() {
            return std::fs::canonicalize(candidate).map_err(|e| e.to_string());
        }
        let candidate = Path::new("../../../../target").join(folder).join(bin_name);
        if candidate.is_file() {
            return std::fs::canonicalize(candidate).map_err(|e| e.to_string());
        }
    }

    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    Err("Could not locate `codepapr-server` binary. Build it with `cargo build -p codepapr-server` or set CODEPAPR_SERVER_BIN.".into())
}

fn bundled_host(exe_dir: Option<&Path>, resource_dir: Option<&Path>) -> Option<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dir) = exe_dir {
        dirs.push(dir.to_path_buf());
    }
    if let Some(dir) = resource_dir {
        dirs.extend([dir.to_path_buf(), dir.join("bin"), dir.join("_up_")]);
    }
    let names: &[&str] = if cfg!(feature = "full") {
        &[BUNDLED_HOST, "codepapr-server"]
    } else {
        &[BUNDLED_HOST]
    };
    for name in names {
        let bin = format!("{name}{}", std::env::consts::EXE_SUFFIX);
        if let Some(path) = dirs.iter().map(|dir| dir.join(&bin)).find(|p| p.is_file()) {
            return Some(path);
        }
    }
    None
}

#[test]
fn desktop_prefers_the_bundled_host_to_an_adjacent_cli_server() {
    let dir = tempfile::tempdir().unwrap();
    let resources = dir.path().join("resources");
    std::fs::create_dir_all(&resources).unwrap();
    let ext = std::env::consts::EXE_SUFFIX;
    let server = dir.path().join(format!("codepapr-server{ext}"));
    let host = resources.join(format!("{BUNDLED_HOST}{ext}"));
    std::fs::write(&server, "cli").unwrap();
    assert_eq!(bundled_host(Some(dir.path()), None), cfg!(feature = "full").then_some(server));
    std::fs::write(&host, "desktop").unwrap();
    assert_eq!(bundled_host(Some(dir.path()), Some(&resources)), Some(host));
}
