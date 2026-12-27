//! A stuck stdin write holds the protocol lock. Keep process ownership
//! separate so disconnect and workspace changes can still close its pipes.
use super::ManagedLspServer;
use crate::shared::{child_reap_timeout, lock};
use crate::shell::process_tree::{wait_for_child_exit, ProcessTree};
use std::sync::{Arc, Mutex};

pub(super) struct ServerHandle {
    pub(super) state: Mutex<ManagedLspServer>,
    pub(super) child: Arc<LanguageProcess>,
}

impl ServerHandle {
    pub(super) fn new(server: ManagedLspServer) -> Arc<Self> {
        Arc::new(Self {
            child: Arc::clone(&server.child),
            state: Mutex::new(server),
        })
    }
}

pub(super) struct LanguageProcess {
    pid: u32,
    tree: Mutex<Option<ProcessTree>>,
}

impl LanguageProcess {
    pub(super) fn new(tree: ProcessTree) -> Arc<Self> {
        Arc::new(Self {
            pid: tree.child.id(),
            tree: Mutex::new(Some(tree)),
        })
    }

    pub(super) fn id(&self) -> u32 {
        self.pid
    }

    pub(super) fn exited(&self) -> Result<bool, String> {
        let mut guard = lock(&self.tree);
        let Some(tree) = guard.as_mut() else {
            return Ok(true);
        };
        tree.poll_exited()
            .map_err(|err| format!("检查 LSP 进程状态失败: {err}"))
    }

    pub(super) fn stop(&self) {
        let tree = lock(&self.tree).take();
        if let Some(mut tree) = tree {
            // Workers can inherit the pipes even when their parent exited.
            let _ = tree.stop();
            wait_for_child_exit(&mut tree.child, child_reap_timeout());
        }
    }
}

impl Drop for LanguageProcess {
    fn drop(&mut self) {
        self.stop();
    }
}
