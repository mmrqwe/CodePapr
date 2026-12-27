//! One serial worker per host. Each connection owns the replies for its tasks.
//! Dropping the receiver cancels queued work and active foreground commands.
use codepapr_core::shared::lock;
use codepapr_core::shell::background::run_workspace_command;
use codepapr_core::workspace_fs::{list::list_workspace_files, read::read_text_file};
use rand::Rng;
use serde_json::{json, Value};
use std::{collections::HashMap, sync::Mutex};
use tokio::sync::{mpsc, oneshot};

const CAPACITY: usize = 256;
pub const MAX_TASK_ID: u64 = (1 << 53) - 1; // Exact integer in the JS client.

pub enum Task {
    ListFiles {
        path: Option<String>,
        depth: Option<usize>,
    },
    ReadFile {
        path: String,
        bytes: Option<usize>,
    },
    RunCommand {
        command: String,
        args: Option<Vec<String>>,
        timeout: Option<u64>,
    },
}

impl Task {
    async fn execute(self, id: u64, workspace: String) -> Value {
        match self {
            Self::ListFiles { path, depth } => {
                let result = list_workspace_files(workspace, path, depth, None).await;
                json!({ "type": "listFiles", "id": id, "result": result })
            }
            Self::ReadFile { path, bytes } => {
                let result = read_text_file(workspace, path, bytes, None, None, None, None).await;
                json!({ "type": "readFile", "id": id, "result": result })
            }
            Self::RunCommand {
                command,
                args,
                timeout,
            } => {
                let result =
                    run_workspace_command(workspace, command, args, timeout, None, None).await;
                json!({ "type": "runCommand", "id": id, "result": result })
            }
        }
    }
}

struct Job {
    id: u64,
    workspace: String,
    task: Task,
    reply: oneshot::Sender<Value>,
}

pub struct Queue(mpsc::Sender<Job>);

impl Queue {
    pub fn new() -> Self {
        let (tx, mut rx) = mpsc::channel::<Job>(CAPACITY);
        tokio::spawn(async move {
            while let Some(Job {
                id,
                workspace,
                task,
                mut reply,
            }) = rx.recv().await
            {
                tokio::select! {
                    biased;
                    _ = reply.closed() => {}
                    result = task.execute(id, workspace) => { let _ = reply.send(result); }
                }
            }
        });
        Self(tx)
    }
}

#[derive(Default)]
pub struct PendingTasks(Mutex<HashMap<u64, oneshot::Receiver<Value>>>);

impl PendingTasks {
    pub fn enqueue(&self, queue: &Queue, workspace: String, task: Task) -> Result<u64, String> {
        let mut pending = lock(&self.0);
        if pending.len() >= CAPACITY {
            return Err("请先读取或取消已有任务".into());
        }
        // The desktop can reconnect to another process. A local sequence
        // would let an old poll or cancellation consume a new task.
        let id = loop {
            let id = rand::thread_rng().gen_range(1..=MAX_TASK_ID);
            if !pending.contains_key(&id) {
                break id;
            }
        };
        let (reply, result) = oneshot::channel();
        queue
            .0
            .try_send(Job {
                id,
                workspace,
                task,
                reply,
            })
            .map_err(|err| match err {
                mpsc::error::TrySendError::Full(_) => "任务队列已满，请稍后重试",
                mpsc::error::TrySendError::Closed(_) => "任务队列已关闭",
            })?;
        pending.insert(id, result);
        Ok(id)
    }

    pub fn poll(&self, id: u64) -> Result<Value, String> {
        let mut pending = lock(&self.0);
        let receiver = pending.get_mut(&id).ok_or("任务不存在或已结束")?;
        let result = match receiver.try_recv() {
            Err(oneshot::error::TryRecvError::Empty) => {
                return Ok(json!({"done":false, "result":null}));
            }
            result => result,
        };
        pending.remove(&id);
        let mut response = json!({"done":true});
        response["result"] = result.map_err(|_| "任务队列已关闭")?;
        Ok(response)
    }

    pub fn cancel(&self, id: u64) -> bool {
        lock(&self.0).remove(&id).is_some()
    }

    pub fn clear(&self) {
        lock(&self.0).clear();
    }
}
