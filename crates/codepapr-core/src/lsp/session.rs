//! One connection owns its language servers, settings and unsaved documents.
//! Tokio task-local state follows async work, but must be propagated explicitly
//! to blocking workers and the sidecar's tool threads.
use super::SharedLspServer;
use crate::lsp_fallback::FallbackServerState;
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, LazyLock, Mutex, RwLock, Weak,
    },
    time::Instant,
};

#[derive(Default)]
pub struct LspSession {
    generation: AtomicU64,
    pub(super) servers: RwLock<HashMap<String, SharedLspServer>>,
    pub(crate) disabled: Mutex<HashSet<String>>,
    pub(super) failures: Mutex<HashMap<String, Instant>>,
    pub(super) creation: Mutex<HashMap<String, Weak<Mutex<()>>>>,
    pub(crate) fallback: Mutex<HashMap<String, FallbackServerState>>,
}

tokio::task_local!(static CURRENT: (Arc<LspSession>, u64));

// Hosted tools already run on a dedicated synchronous worker. Keep the
// cancellation flag local to this invocation, never the shared server.
tokio::task_local!(static TOOL_CANCELLATION: Arc<AtomicBool>);

pub(crate) fn with_tool_cancellation<T>(flag: Arc<AtomicBool>, operation: impl FnOnce() -> T) -> T {
    TOOL_CANCELLATION.sync_scope(flag, operation)
}

/// Returns whether a cancellable tool owns this operation.
pub(super) fn check_tool_cancellation() -> Result<bool, String> {
    match TOOL_CANCELLATION.try_with(|flag| flag.load(Ordering::Acquire)) {
        Ok(true) => Err("已取消".into()),
        Ok(false) => Ok(true),
        Err(_) => Ok(false),
    }
}

impl LspSession {
    pub(crate) fn current() -> Arc<Self> {
        // Embedders that call the library directly still have a default session.
        static DEFAULT: LazyLock<Arc<LspSession>> = LazyLock::new(Arc::default);
        CURRENT
            .try_with(|(owner, _)| Arc::clone(owner))
            .unwrap_or_else(|_| Arc::clone(&DEFAULT))
    }

    fn context(self: &Arc<Self>) -> (Arc<Self>, u64) {
        let generation = self.generation.load(Ordering::Acquire);
        (Arc::clone(self), generation)
    }

    // An analyzer can still be waiting for initialize when stopAll returns.
    // Check inside the registry lock before publishing any late result.
    pub(super) fn invalidate(&self) {
        self.generation.fetch_add(1, Ordering::AcqRel);
    }

    pub(crate) fn stopped() -> bool {
        CURRENT
            .try_with(|(session, generation)| {
                session.generation.load(Ordering::Acquire) != *generation
            })
            .unwrap_or(false)
    }

    pub async fn scope<F: Future>(self: &Arc<Self>, future: F) -> F::Output {
        CURRENT.scope(self.context(), future).await
    }

    pub fn run<T>(self: &Arc<Self>, operation: impl FnOnce() -> T) -> T {
        CURRENT.sync_scope(self.context(), operation)
    }

    pub async fn stop_all(self: &Arc<Self>) -> Result<(), String> {
        self.run_blocking(|| {
            super::stop_all_servers();
            Ok(())
        })
        .await
    }

    pub async fn run_blocking<T: Send + 'static>(
        self: &Arc<Self>,
        task: impl FnOnce() -> Result<T, String> + Send + 'static,
    ) -> Result<T, String> {
        let context = match CURRENT.try_with(Clone::clone) {
            Ok(current) if Arc::ptr_eq(self, &current.0) => current,
            _ => self.context(),
        };
        crate::shared::run_blocking_workspace_task(move || CURRENT.sync_scope(context, task)).await
    }
}

pub(super) async fn run_lsp_task<T: Send + 'static>(
    task: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    LspSession::current().run_blocking(task).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::lsp_fallback as fallback;

    #[tokio::test]
    async fn stop_all_does_not_allow_late_startup_to_republish_documents() {
        let session = Arc::new(LspSession::default());
        session
            .scope(async {
                session.stop_all().await.unwrap();
                run_lsp_task(|| {
                    assert!(LspSession::stopped());
                    assert!(fallback::open_document("ws", "swift", "a", "old", 1).is_none());
                    Ok(())
                })
                .await
                .unwrap();
            })
            .await;
        session.run(|| {
            assert!(!LspSession::stopped());
            assert_eq!(
                fallback::ensure_server("ws", "swift")
                    .unwrap()
                    .open_documents,
                0
            );
        });
    }

    #[tokio::test]
    async fn worker_documents_are_local_to_the_session_and_family() {
        let a = Arc::new(LspSession::default());
        let b = Arc::new(LspSession::default());
        let open = |language| {
            fallback::ensure_server("ws", language)
                .unwrap()
                .open_documents
        };
        a.scope(async {
            run_lsp_task(|| {
                fallback::open_document("ws", "rust", "a.rs", "fn first() {}", 1).unwrap();
                fallback::open_document("ws", "swift", "b.swift", "func other() {}", 1).unwrap();
                Ok(())
            })
            .await
            .unwrap();
            assert_eq!(open("rust"), 1);
            assert_eq!(b.scope(async { open("rust") }).await, 0);
            b.stop_all().await.unwrap();
            assert_eq!(open("rust"), 1);
            fallback::stop_family("rust");
            assert_eq!(open("rust"), 0);
            assert_eq!(open("swift"), 1);
        })
        .await;
        a.stop_all().await.unwrap();
        assert_eq!(a.run(|| open("swift")), 0);
    }
}
