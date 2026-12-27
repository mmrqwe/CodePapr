//! One bounded FIFO per analyzer. A blocked Write on ChildStdin cannot be
//! timed out directly. Keep it on this worker, never on a command thread.
//! Only the server and its protocol reader can submit synchronous writes.
use super::{write_lsp_message, LanguageProcess};
use serde_json::{json, Value};
use std::{
    process::ChildStdin,
    sync::{mpsc, Arc, Weak},
    thread,
    time::Duration,
};

const WRITE_TIMEOUT: Duration = Duration::from_secs(5);

struct Frame {
    message: Value,
    reply: Option<mpsc::Sender<Result<(), String>>>,
}

#[derive(Clone)]
pub(super) struct Input {
    sender: mpsc::SyncSender<Frame>,
    process: Weak<LanguageProcess>,
}

impl Input {
    pub(super) fn new(
        mut stdin: ChildStdin,
        process: &Arc<LanguageProcess>,
    ) -> Result<Self, String> {
        Self::start(Arc::downgrade(process), move |message| {
            write_lsp_message(&mut stdin, message)
        })
    }

    pub(super) fn start(
        process: Weak<LanguageProcess>,
        mut write: impl FnMut(&Value) -> Result<(), String> + Send + 'static,
    ) -> Result<Self, String> {
        let (sender, receiver) = mpsc::sync_channel::<Frame>(4);
        thread::Builder::new()
            .name("lsp-stdin".into())
            .spawn(move || {
                while let Ok(frame) = receiver.recv() {
                    let result = write(&frame.message);
                    if let Some(reply) = frame.reply {
                        let _ = reply.send(result);
                    }
                }
            })
            .map_err(|err| format!("无法启动 LSP stdin 线程: {err}"))?;
        Ok(Self { sender, process })
    }

    pub(super) fn send(&self, message: Value) -> Result<(), String> {
        let timeout = match message.get("method").and_then(Value::as_str) {
            Some("shutdown" | "exit") => Duration::from_millis(750),
            _ => WRITE_TIMEOUT,
        };
        let (tx, rx) = mpsc::channel();
        self.sender
            .try_send(Frame {
                message,
                reply: Some(tx),
            })
            .map_err(|_| "LSP stdin 已关闭或积压".to_string())?;
        match rx.recv_timeout(timeout) {
            Ok(result) => result,
            Err(mpsc::RecvTimeoutError::Disconnected) => Err("LSP stdin 已关闭".into()),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                // A frame can be partly written. The stream may no longer
                // be usable and the caller must not see a delayed mutation.
                if let Some(process) = self.process.upgrade() {
                    process.stop();
                }
                Err("写入 LSP stdin 超时，已停止该语言服务器".into())
            }
        }
    }

    pub(super) fn cancel(&self, id: u64) {
        // Notifications are best effort. Never block request cleanup on them.
        let _ = self.sender.try_send(Frame {
            message: json!({"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":id}}),
            reply: None,
        });
    }
}
