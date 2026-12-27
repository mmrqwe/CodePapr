//! Request lifetimes are independent of the server lock. Disconnecting a
//! reader wakes every waiter, even if the language server process stays alive.
use super::{
    build_server_request_response, describe_lsp_error, input::Input, push_lsp_message,
    read_lsp_message,
};
use crate::shared::lock;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, VecDeque},
    io::{BufReader, Read},
    sync::{mpsc, Arc, Mutex},
    time::{Duration, Instant},
};

#[derive(Default)]
pub(super) struct Requests {
    waiters: HashMap<u64, mpsc::Sender<Value>>,
    disconnected: Option<String>,
}

pub(super) type Pending = Arc<Mutex<Requests>>;

pub(super) struct Response {
    pending: Pending,
    id: u64,
    receiver: mpsc::Receiver<Value>,
    cancel: Option<Input>,
}

impl Drop for Response {
    fn drop(&mut self) {
        // Also covers failed stdin writes and callers abandoning a request.
        let still_pending = lock(&self.pending).waiters.remove(&self.id).is_some();
        if still_pending {
            if let Some(input) = &self.cancel {
                input.cancel(self.id);
            }
        }
    }
}

impl Response {
    pub(super) fn wait(self, method: &str, timeout: Duration) -> Result<Value, String> {
        let started = Instant::now();
        loop {
            // initialize runs before its process is published in the session.
            // A project switch cannot yet stop it through the registry.
            if super::LspSession::stopped() {
                return Err("LSP server 已停止".into());
            }
            let remaining = timeout.saturating_sub(started.elapsed());
            let step = if super::session::check_tool_cancellation()? || method == "initialize" {
                remaining.min(Duration::from_millis(40))
            } else {
                remaining
            };
            match self.receiver.recv_timeout(step) {
                Ok(message) => return Ok(message),
                Err(mpsc::RecvTimeoutError::Timeout) if step < remaining => continue,
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(format!("等待 LSP 响应超时: {method}"));
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => {
                    let reason = lock(&self.pending).disconnected.clone().unwrap_or_default();
                    return Err(format!("LSP reader 已断开，请求失败: {method}: {reason}"));
                }
            }
        }
    }
}

pub(super) fn check_response(method: &str, value: Value) -> Result<Value, String> {
    if let Some(error) = describe_lsp_error(&value) {
        return Err(format!("LSP 请求失败: {method}: {error}"));
    }
    Ok(value)
}

pub(super) fn disconnected(pending: &Pending) -> bool {
    lock(pending).disconnected.is_some()
}

pub(super) fn send(
    pending: &Pending,
    stdin: &Input,
    id: u64,
    method: &str,
    params: &Value,
) -> Result<Response, String> {
    let (tx, receiver) = mpsc::channel();
    {
        let mut state = lock(pending);
        if let Some(reason) = &state.disconnected {
            return Err(format!("LSP reader 已断开: {reason}"));
        }
        state.waiters.insert(id, tx);
    }
    let mut response = Response {
        pending: Arc::clone(pending),
        id,
        receiver,
        cancel: None,
    };
    let message = json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params});
    stdin.send(message)?;
    response.cancel = Some(stdin.clone());
    Ok(response)
}

pub(super) fn read(
    stdout: impl Read,
    stdin: &Input,
    pending: &Pending,
    queue: &Arc<Mutex<VecDeque<Value>>>,
) {
    let mut reader = BufReader::new(stdout);
    let error = loop {
        let message = match read_lsp_message(&mut reader) {
            Ok(message) => message,
            Err(error) => break error,
        };
        // JSON-RPC allows string and signed integer IDs for server requests.
        // Replies to our own requests always carry the u64 we generated.
        match message.get("id") {
            Some(id) if message.get("method").is_some() && (id.is_string() || id.is_number()) => {
                let response = build_server_request_response(&message);
                if let Err(err) = stdin.send(response) {
                    break err;
                }
            }
            Some(id) if id.is_u64() => {
                if let Some(tx) = lock(pending).waiters.remove(&id.as_u64().unwrap()) {
                    let _ = tx.send(message);
                }
            }
            _ => push_lsp_message(queue, message),
        }
    };
    let mut state = lock(pending);
    state.disconnected = Some(error);
    state.waiters.clear();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lsp::write_lsp_message;

    #[test]
    fn string_requests_are_answered_and_eof_wakes_all_outstanding_calls() {
        let pending = Pending::default();
        let bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let output = Arc::clone(&bytes);
        let stdin = Input::start(Default::default(), move |message| {
            write_lsp_message(&mut *lock(&output), message)
        })
        .unwrap();
        let queue = Arc::default();
        let send_request = |id| send(&pending, &stdin, id, "hover", &Value::Null);
        let first = send_request(1).unwrap();
        let second = send_request(2).unwrap();
        lock(&bytes).clear();
        let mut frames = Vec::new();
        for body in [
            json!({"jsonrpc":"2.0","id":"config:1","method":"workspace/configuration","params":{"items":[{},{}]}}),
            json!({"jsonrpc":"2.0","id":-5,"method":"window/workDoneProgress/create"}),
            json!({"jsonrpc":"2.0","method":"window/logMessage"}),
            json!({"jsonrpc":"2.0","id":1,"result":"ok"}),
        ] {
            write_lsp_message(&mut frames, &body).unwrap();
        }
        read(frames.as_slice(), &stdin, &pending, &queue);
        let bytes = lock(&bytes).clone();
        let mut replies = bytes.as_slice();
        let config = read_lsp_message(&mut replies).unwrap();
        assert_eq!(config["id"], "config:1");
        assert_eq!(config["result"], json!([null, null]));
        assert_eq!(read_lsp_message(&mut replies).unwrap()["id"], -5);
        assert_eq!(lock(&queue).len(), 1);
        assert_eq!(first.wait("hover", Duration::ZERO).unwrap()["result"], "ok");
        assert!(second
            .wait("hover", Duration::ZERO)
            .unwrap_err()
            .contains("已断开"));
        assert!(send_request(3).is_err());
        assert!(lock(&pending).waiters.is_empty());
    }

    #[test]
    fn failed_writes_timeouts_and_abandoned_requests_release_waiters() {
        let pending = Pending::default();
        let failing = Input::start(Default::default(), |_| Err("failed".into())).unwrap();
        assert!(send(&pending, &failing, 1, "hover", &Value::Null).is_err());
        let sink = Input::start(Default::default(), |_| Ok(())).unwrap();
        drop(send(&pending, &sink, 2, "hover", &Value::Null).unwrap());
        let call = send(&pending, &sink, 3, "hover", &Value::Null).unwrap();
        assert!(call
            .wait("hover", Duration::ZERO)
            .unwrap_err()
            .contains("超时"));
        assert!(lock(&pending).waiters.is_empty());
    }
}
