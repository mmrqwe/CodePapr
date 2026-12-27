pub use codepapr_core::host_rpc::{JsonRpcError, JsonRpcNotification};
use codepapr_core::host_rpc::{self, CallError, HostRpc};
use serde_json::Value;
use std::path::{Path, PathBuf};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

pub struct RpcClient {
    rpc: HostRpc,
    _child: Option<Child>,
}

impl RpcClient {
    #[cfg(test)]
    pub(crate) fn from_transport(rpc: HostRpc) -> Self {
        Self { rpc, _child: None }
    }

    /// Connect to a running TCP server, or auto-launch codepapr-server in stdio mode.
    pub async fn connect(
        server_addr: Option<&str>,
        workspace: Option<&str>,
        event_tx: Option<mpsc::UnboundedSender<JsonRpcNotification>>,
        verbose: bool,
        auth_token: Option<&str>,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let from_env = std::env::var("CODEPAPR_SERVER_URL").ok();
        if let Some(addr) = server_addr.or(from_env.as_deref()) {
            let token = auth_token
                .map(str::to_owned)
                .or_else(|| std::env::var("CODEPAPR_AUTH_TOKEN").ok())
                .ok_or("连接 TCP 宿主需要 --auth-token 或 CODEPAPR_AUTH_TOKEN")?;
            let (reader, writer) = host_rpc::connect(addr, &token).await?.into_split();
            return Ok(Self {
                rpc: HostRpc::new(reader, writer, forward_events(event_tx)),
                _child: None,
            });
        }
        Self::spawn_stdio(workspace, event_tx, verbose).await
    }

    /// Spawn a headless codepapr-server in stdio mode and communicate over pipes
    pub async fn spawn_stdio(
        workspace: Option<&str>,
        event_tx: Option<mpsc::UnboundedSender<JsonRpcNotification>>,
        verbose: bool,
    ) -> Result<Self, Box<dyn std::error::Error>> {
        let server_bin = find_server_binary()?;
        let mut cmd = Command::new(&server_bin);
        cmd.arg("--stdio");
        if let Some(ws) = workspace {
            cmd.arg("--workspace").arg(ws);
        }
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        if verbose {
            cmd.stderr(std::process::Stdio::inherit());
        } else {
            cmd.stderr(std::process::Stdio::null());
        }

        let mut child = cmd.spawn()
            .map_err(|e| format!("Failed to spawn codepapr-server ({}): {e}", server_bin.display()))?;

        let stdin = child.stdin.take().ok_or("Failed to capture child stdin")?;
        let stdout = child.stdout.take().ok_or("Failed to capture child stdout")?;

        Ok(Self {
            rpc: HostRpc::new(stdout, stdin, forward_events(event_tx)),
            _child: Some(child),
        })
    }

    pub async fn call(&self, method: &str, params: Value) -> Result<Value, Box<dyn std::error::Error>> {
        match self.rpc.call(method, &params).await {
            Ok(value) => Ok(value),
            // Preserve downcasting for memory and session revision conflicts.
            Err(CallError::Remote(err)) => Err(Box::new(err)),
            Err(err) => Err(Box::new(err)),
        }
    }
}

fn forward_events(
    tx: Option<mpsc::UnboundedSender<JsonRpcNotification>>,
) -> impl FnMut(JsonRpcNotification) {
    move |event| {
        if let Some(tx) = &tx {
            let _ = tx.send(event);
        }
    }
}

/// Find the codepapr-server binary in common locations
pub fn find_server_binary() -> Result<PathBuf, Box<dyn std::error::Error>> {
    let bin_name = if cfg!(windows) {
        "codepapr-server.exe"
    } else {
        "codepapr-server"
    };

    // 1. Explicit env var
    if let Ok(env_path) = std::env::var("CODEPAPR_SERVER_BIN") {
        let p = PathBuf::from(env_path);
        if p.is_file() {
            return Ok(p);
        }
    }

    // 2. Next to the current executable
    if let Ok(current_exe) = std::env::current_exe() {
        if let Some(parent) = current_exe.parent() {
            let candidate = parent.join(bin_name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
    }

    // 3. Current working directory / target folder
    let target_debug = Path::new("target").join("debug").join(bin_name);
    if target_debug.is_file() {
        return Ok(std::fs::canonicalize(target_debug)?);
    }
    let target_release = Path::new("target").join("release").join(bin_name);
    if target_release.is_file() {
        return Ok(std::fs::canonicalize(target_release)?);
    }

    // 4. In PATH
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
