//! A stalled client must not retain an unlimited stream of notifications,
//! delay another client, or silently lose part of an RPC conversation.
use crate::rpc::{JsonRpcNotification, JsonRpcResponse};
use codepapr_core::events::EventSink;
use codepapr_core::shared::lock;
use std::sync::{Arc, Mutex, Weak};
use tokio::io::{AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, Notify, OwnedSemaphorePermit, Semaphore};

const MAX_LINES: usize = 4096;
const QUEUE_BYTES: u32 = 64 * 1024 * 1024;

pub type Output = Arc<ClientOutput>;
pub type Clients = Arc<Mutex<Vec<Output>>>;

struct Line {
    text: Arc<str>,
    _budget: OwnedSemaphorePermit,
}

pub struct ClientOutput {
    queue: mpsc::Sender<Line>,
    budget: Arc<Semaphore>,
    overflow: Arc<Notify>,
}

pub struct Outbox {
    queue: mpsc::Receiver<Line>,
    overflow: Arc<Notify>,
}

pub fn channel() -> (Output, Outbox) {
    let (tx, rx) = mpsc::channel(MAX_LINES);
    let overflow = Arc::new(Notify::new());
    let output = Arc::new(ClientOutput {
        queue: tx,
        budget: Arc::new(Semaphore::new(QUEUE_BYTES as usize)),
        overflow: overflow.clone(),
    });
    (
        output,
        Outbox {
            queue: rx,
            overflow,
        },
    )
}

impl ClientOutput {
    pub async fn closed(&self) {
        self.queue.closed().await;
    }

    fn send(&self, text: Arc<str>) -> bool {
        // Permit individual large file/history replies without allowing an
        // arbitrary backlog of them. Shared notifications count per client.
        let cost = text.len().min(QUEUE_BYTES as usize / 2) as u32;
        if let Ok(permit) = self.budget.clone().try_acquire_many_owned(cost) {
            if self
                .queue
                .try_send(Line {
                    text,
                    _budget: permit,
                })
                .is_ok()
            {
                return true;
            }
        }
        self.overflow.notify_one();
        false
    }

    pub fn respond(&self, response: JsonRpcResponse) {
        if let Ok(mut line) = serde_json::to_string(&response) {
            line.push('\n');
            self.send(line.into());
        }
    }
}

impl Outbox {
    pub async fn recv(&mut self) -> Option<Arc<str>> {
        self.queue.recv().await.map(|line| line.text)
    }

    pub async fn write_to(mut self, mut writer: impl AsyncWrite + Unpin) {
        let overflow = self.overflow.clone();
        tokio::select! {
            biased;
            _ = overflow.notified() => eprintln!("[codepapr-server] disconnecting a stalled reader"),
            _ = async {
                while let Some(line) = self.recv().await {
                    if writer.write_all(line.as_bytes()).await.is_err() || writer.flush().await.is_err() {
                        break;
                    }
                }
            } => {}
        }
    }
}

fn event_line(event: &str, payload: serde_json::Value) -> Option<Arc<str>> {
    let notification = JsonRpcNotification::new(
        "event",
        serde_json::json!({ "event": event, "payload": payload }),
    );
    let mut line = serde_json::to_string(&notification).ok()?;
    line.push('\n');
    Some(line.into())
}

// Long-lived watchers must not hold a stdio writer open after EOF.
pub struct ChannelEventSink(pub Weak<ClientOutput>);

impl EventSink for ChannelEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        if let Some(tx) = self.0.upgrade() {
            if let Some(line) = event_line(event, payload) {
                tx.send(line);
            }
        }
    }
}

/// Only shared services broadcast. Prompts and agent frames stay private.
pub struct BroadcastEventSink {
    pub clients: Clients,
}

impl EventSink for BroadcastEventSink {
    fn emit(&self, event: &str, payload: serde_json::Value) {
        if let Some(line) = event_line(event, payload) {
            lock(&self.clients).retain(|tx| tx.send(Arc::clone(&line)));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::time::{timeout, Duration};

    #[tokio::test]
    async fn a_stalled_writer_is_disconnected_without_dropping_another_clients_frame() {
        let (a, queue) = channel();
        let (b, mut reader) = channel();
        let (write, _blocked) = tokio::io::duplex(1);
        let worker = tokio::spawn(queue.write_to(write));
        assert!(a.send("blocked".into()));
        tokio::task::yield_now().await;
        let line = Arc::<str>::from("more");
        for _ in 0..MAX_LINES {
            a.send(line.clone());
        }
        let sink = BroadcastEventSink {
            clients: Arc::new(Mutex::new(vec![a.clone(), b])),
        };
        sink.emit("test", serde_json::Value::Null);
        assert_eq!(lock(&sink.clients).len(), 1);
        assert!(reader.recv().await.unwrap().contains("test"));
        timeout(Duration::from_secs(2), worker)
            .await
            .unwrap()
            .unwrap();
        assert!(a.queue.is_closed());
    }

    #[tokio::test]
    async fn reading_releases_byte_budget_and_large_backlogs_are_bounded() {
        let (tx, mut queue) = channel();
        let payload = Arc::<str>::from("x".repeat(1024 * 1024));
        assert!(tx.send(payload.clone()));
        queue.recv().await.unwrap();
        for _ in 0..64 {
            assert!(tx.send(payload.clone()));
        }
        assert!(!tx.send(payload));
    }
}
