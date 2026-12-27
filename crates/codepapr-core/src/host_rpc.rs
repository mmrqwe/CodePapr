//! Shared, line-delimited host RPC for the CLI (pipes/TCP) and desktop (TCP).
//! Only a request rejected before enqueue is safe to replay after reconnect.

use crate::shared::lock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use std::fmt;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::net::TcpStream;
use tokio::sync::{mpsc, oneshot};

/// Use the same workspace key whether the caller starts a private host or
/// connects to a daemon. A UNC path still needs its two leading separators.
pub fn workspace_path(input: String) -> String {
    let path = std::fs::canonicalize(&input)
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or(input);
    #[cfg(windows)]
    let path = normalize_workspace_path(path);
    path
}

#[cfg(any(windows, test))]
fn normalize_workspace_path(path: String) -> String {
    if let Some(unc) = path.strip_prefix(r"\\?\UNC\") {
        return format!(r"\\{unc}");
    }
    if let Some(drive) = path.strip_prefix(r"\\?\") {
        if drive.as_bytes().get(1..3) == Some(br":\") {
            return drive.to_owned();
        }
    }
    path
}

#[derive(Debug, Deserialize)]
pub struct JsonRpcNotification {
    pub jsonrpc: String,
    pub method: String,
    #[serde(default)]
    pub params: Value,
}

#[derive(Debug, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl fmt::Display for JsonRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "RPC error [{}]: {}", self.code, self.message)
    }
}

impl std::error::Error for JsonRpcError {}

#[derive(Debug)]
pub enum CallError {
    NotSent,
    Disconnected,
    Remote(JsonRpcError),
    Encode(serde_json::Error),
}

impl fmt::Display for CallError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSent => f.write_str("Host connection closed before sending request"),
            Self::Disconnected => {
                f.write_str("Host disconnected before responding; operation outcome unknown")
            }
            Self::Remote(e) => e.fmt(f),
            Self::Encode(e) => e.fmt(f),
        }
    }
}

impl std::error::Error for CallError {}

pub async fn connect(addr: &str, token: &str) -> Result<TcpStream, String> {
    crate::host_auth::ensure_loopback_addr(addr)?;
    let token = crate::host_auth::normalize_token(token)?;
    tokio::time::timeout(Duration::from_secs(10), async {
        let mut stream = TcpStream::connect(addr)
            .await
            .map_err(|err| format!("Failed to connect to codepapr-server at {addr}: {err}"))?;
        crate::host_auth::client_handshake(&mut stream, &token).await?;
        Ok(stream)
    })
    .await
    .map_err(|_| format!("Timed out connecting to codepapr-server at {addr}"))?
}

#[derive(Serialize)]
struct Request<'a> {
    jsonrpc: &'static str,
    id: u64,
    method: &'a str,
    params: &'a Value,
}

type Pending = Mutex<HashMap<u64, oneshot::Sender<Result<Value, JsonRpcError>>>>;

// Dropping a future (e.g. after a timeout) must also forget its reply slot.
struct ReplySlot<'a> {
    pending: &'a Pending,
    id: u64,
}

impl Drop for ReplySlot<'_> {
    fn drop(&mut self) {
        lock(self.pending).remove(&self.id);
    }
}

// Unwinding a notification callback or dropping the IO task must release
// waiters too. Close first so a later sender can never miss this drain.
struct Connection {
    queue: mpsc::Receiver<(u64, Vec<u8>)>,
    replies: Arc<Pending>,
}

impl Drop for Connection {
    fn drop(&mut self) {
        self.queue.close();
        lock(&self.replies).clear();
    }
}

pub struct HostRpc {
    writer: mpsc::Sender<(u64, Vec<u8>)>,
    pending: Arc<Pending>,
    next_id: AtomicU64,
    // Dropping the last client must also interrupt a blocked write_all.
    _close: oneshot::Sender<()>,
}

impl HostRpc {
    pub fn new(
        reader: impl AsyncRead + Send + Unpin + 'static,
        mut writer: impl AsyncWrite + Send + Unpin + 'static,
        mut notify: impl FnMut(JsonRpcNotification) + Send + 'static,
    ) -> Self {
        let (tx, queue) = mpsc::channel::<(u64, Vec<u8>)>(64);
        let pending = Arc::new(Pending::default());
        let (close, closed) = oneshot::channel();
        let mut connection = Connection {
            queue,
            replies: Arc::clone(&pending),
        };
        tokio::spawn(async move {
            let mut lines = BufReader::new(reader).lines();
            let replies = &connection.replies;
            // Poll both directions even when a large request blocks on the pipe.
            // EOF or an I/O error on either side ends the entire connection.
            tokio::select! {
                _ = closed => {}
                _ = async {
                    while let Ok(Some(line)) = lines.next_line().await {
                        if line.trim().is_empty() {
                            continue;
                        }
                        let Ok(mut frame) = serde_json::from_str::<Value>(&line) else {
                            break;
                        };
                        if frame.get("jsonrpc").is_some_and(|version| version != "2.0") {
                            break;
                        }
                        if let Some(id) = frame["id"].as_u64() {
                            let sender = lock(replies).remove(&id);
                            if let Some(sender) = sender {
                                let reply = decode_reply(&mut frame);
                                let _ = sender.send(reply);
                            }
                        } else if frame.get("id").is_none() {
                            let Ok(event) = serde_json::from_value(frame) else { break };
                            notify(event);
                        } else {
                            // We send numeric IDs. An unmatchable response leaves
                            // the outcome unknown and cannot be retried safely.
                            break;
                        }
                    }
                } => {}
                _ = async {
                    while let Some((id, line)) = connection.queue.recv().await {
                        if !lock(replies).contains_key(&id) {
                            continue;
                        }
                        if writer.write_all(&line).await.is_err() || writer.flush().await.is_err() {
                            break;
                        }
                    }
                } => {}
            }
        });
        Self {
            writer: tx,
            pending,
            next_id: AtomicU64::new(1),
            _close: close,
        }
    }

    pub fn is_connected(&self) -> bool {
        !self.writer.is_closed()
    }

    /// Observe transport loss while idle without keeping the client alive.
    pub fn closed(&self) -> impl std::future::Future<Output = ()> + Send + 'static {
        let writer = self.writer.clone();
        async move { writer.closed().await }
    }

    pub async fn call(&self, method: &str, params: &Value) -> Result<Value, CallError> {
        if !self.is_connected() {
            return Err(CallError::NotSent);
        }
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        // Borrow large snapshots instead of cloning them through json! and format!.
        let mut line = serde_json::to_vec(&Request {
            jsonrpc: "2.0",
            id,
            method,
            params,
        })
        .map_err(CallError::Encode)?;
        line.push(b'\n');
        let (tx, rx) = oneshot::channel();
        lock(&self.pending).insert(id, tx);
        let _slot = ReplySlot {
            pending: &self.pending,
            id,
        };
        self.writer
            .send((id, line))
            .await
            .map_err(|_| CallError::NotSent)?;
        rx.await
            .map_err(|_| CallError::Disconnected)?
            .map_err(CallError::Remote)
    }
}

fn decode_reply(frame: &mut Value) -> Result<Value, JsonRpcError> {
    if let Some(error) = frame.get_mut("error").filter(|v| !v.is_null()) {
        return Err(JsonRpcError {
            code: error["code"].as_i64().unwrap_or(-32603),
            message: error["message"]
                .as_str()
                .map(str::to_owned)
                .unwrap_or_else(|| error.to_string()),
            data: error.get_mut("data").map(Value::take),
        });
    }
    frame
        .get_mut("result")
        .map(Value::take)
        .ok_or_else(|| JsonRpcError {
            code: -32603,
            message: "Host response has neither result nor error".into(),
            data: None,
        })
}

#[cfg(test)]
mod tests;
