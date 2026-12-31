//! Client-specific state on a host shared by multiple desktop and CLI clients.

use codepapr_core::events::SharedEventSink;
use codepapr_core::mcp_host::McpSession;
use codepapr_core::workspace_fs::watcher::WorkspaceWatcher;
use std::sync::Arc;

#[cfg(feature = "full")]
use {
    codepapr_core::{
        agent_runtime,
        agent_runtime_tools::{
            agent_runtime_permission_respond, PERMISSION_CANCEL_EVENT, PERMISSION_EVENT,
        },
        events::EventSink,
        lsp::LspSession,
        shared::{lock, run_blocking_workspace_task},
    },
    serde_json::Value,
    std::{collections::HashSet, path::PathBuf, sync::Mutex},
};

#[cfg(feature = "full")]
struct AgentEvents {
    output: SharedEventSink,
    permissions: Mutex<HashSet<String>>,
}

#[cfg(feature = "full")]
impl EventSink for AgentEvents {
    fn emit(&self, event: &str, payload: Value) {
        if let Some(id) = payload["requestId"].as_str() {
            if event == PERMISSION_EVENT {
                lock(&self.permissions).insert(id.to_owned());
            } else if event == PERMISSION_CANCEL_EVENT {
                lock(&self.permissions).remove(id);
            }
        }
        self.output.emit(event, payload);
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Stdio,
    Tcp,
}

pub struct ClientSession {
    #[cfg(feature = "full")]
    pub lsp: Arc<LspSession>,
    pub tasks: crate::tasks::PendingTasks,
    pub mcp: McpSession,
    pub watcher: WorkspaceWatcher,
    pub transport: Transport,
    id: String,
    #[cfg(feature = "full")]
    runtime: Mutex<Option<String>>,
    #[cfg(feature = "full")]
    events: Arc<AgentEvents>,
    #[cfg(not(feature = "full"))]
    events: SharedEventSink,
    disconnected: tokio::sync::watch::Sender<bool>,
    #[cfg(feature = "full")]
    writes: tokio::sync::Mutex<()>,
}

impl ClientSession {
    pub fn new(output: SharedEventSink, transport: Transport) -> Self {
        Self {
            #[cfg(feature = "full")]
            lsp: Arc::default(),
            tasks: crate::tasks::PendingTasks::default(),
            mcp: McpSession::default(),
            watcher: WorkspaceWatcher::default(),
            transport,
            id: codepapr_core::shared::unique_id(),
            #[cfg(feature = "full")]
            runtime: Mutex::new(None),
            #[cfg(feature = "full")]
            events: Arc::new(AgentEvents {
                output,
                permissions: Mutex::default(),
            }),
            #[cfg(not(feature = "full"))]
            events: output,
            disconnected: tokio::sync::watch::Sender::new(false),
            #[cfg(feature = "full")]
            writes: tokio::sync::Mutex::new(()),
        }
    }

    pub fn command_token(&self, token: &str) -> String {
        format!("{}:{}", self.id, token.trim())
    }

    #[cfg(feature = "full")]
    pub async fn start_agent(
        self: &Arc<Self>,
        resource_dir: Option<PathBuf>,
    ) -> Result<String, String> {
        let client = self.clone();
        run_blocking_workspace_task(move || client.start_inner(resource_dir)).await
    }

    #[cfg(feature = "full")]
    fn start_inner(&self, resource_dir: Option<PathBuf>) -> Result<String, String> {
        let mut current = lock(&self.runtime);
        if *self.disconnected.borrow() {
            return Err("Agent connection closed".into());
        }
        let id = self.lsp.run(|| agent_runtime::agent_runtime_start(self.events.clone(), resource_dir))?;
        if current.as_ref() != Some(&id) {
            lock(&self.events.permissions).clear();
            *current = Some(id.clone());
        }
        Ok(id)
    }

    #[cfg(feature = "full")]
    pub async fn send_agent(self: &Arc<Self>, id: String, line: String) -> Result<(), String> {
        // Only one worker may block on this pipe. Otherwise repeated sends
        // can exhaust the blocking pool needed for the stop operation itself.
        let _write = self.writes.lock().await;
        if *self.disconnected.borrow() {
            return Err("Agent connection closed".into());
        }
        let client = self.clone();
        let target = id.clone();
        let result = run_blocking_workspace_task(move || {
            if lock(&client.runtime).as_ref() != Some(&id) {
                return Err("Unknown agent runtime on this connection".into());
            }
            // Avoid holding the runtime mutex across potentially blocking pipe I/O.
            agent_runtime::agent_runtime_send(id, line)
        });
        match tokio::time::timeout(std::time::Duration::from_secs(30), result).await {
            Ok(reply) => reply,
            Err(_) => {
                self.stop_agent(Some(target)).await?;
                Err("Agent worker stopped reading requests".into())
            }
        }
    }

    pub async fn disconnect(self: &Arc<Self>) {
        self.disconnected.send_replace(true);
        self.watcher.close();
        self.tasks.clear();
        #[cfg(not(feature = "full"))]
        let _ = self.mcp.disconnect_all().await;
        #[cfg(feature = "full")]
        let _ = tokio::join!(self.stop_agent(None), self.mcp.disconnect_all(), async {
            // Stdio may still have valid requests to drain after stdin EOF.
            if self.transport == Transport::Tcp {
                let _ = self.lsp.stop_all().await;
            }
        });
    }

    pub fn event_sink(&self) -> SharedEventSink {
        self.events.clone()
    }

    pub async fn disconnected(&self) {
        let mut state = self.disconnected.subscribe();
        let _ = state.wait_for(|closed| *closed).await;
    }

    #[cfg(feature = "full")]
    pub async fn stop_agent(self: &Arc<Self>, requested: Option<String>) -> Result<(), String> {
        let client = self.clone();
        run_blocking_workspace_task(move || client.stop_inner(requested)).await
    }

    #[cfg(feature = "full")]
    fn stop_inner(&self, requested: Option<String>) -> Result<(), String> {
        let mut current = lock(&self.runtime);
        if requested.is_some() && current.is_some() && requested != *current {
            return Err("Unknown agent runtime on this connection".into());
        }
        if let Some(id) = current.as_ref() {
            agent_runtime::agent_runtime_stop(id.clone())?;
            *current = None;
        }
        lock(&self.events.permissions).clear();
        Ok(())
    }

    #[cfg(feature = "full")]
    pub fn respond(&self, id: String, approved: bool, scope: String) -> Result<(), String> {
        // A late response to a cancelled prompt is an idempotent no-op.
        if lock(&self.events.permissions).remove(&id) {
            agent_runtime_permission_respond(id, approved, scope)?;
        }
        Ok(())
    }
}

#[cfg(feature = "full")]
impl Drop for ClientSession {
    fn drop(&mut self) {
        let _ = self.stop_inner(None);
    }
}
