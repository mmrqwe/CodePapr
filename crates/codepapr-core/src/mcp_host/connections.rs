//! Keep one connection attempt per server configuration. Registry operations
//! are synchronous and never hold a lock across a network or process wait.
use super::{
    connect_with_retry, sanitize_name_part, server_cache_key, McpServerConfig, McpServerStatus,
    McpSession, McpSettings, SharedMcpClient,
};
use crate::shared::lock;
use futures_util::future::join_all;
use rmcp::model::{ClientRequest, PingRequest};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    sync::Arc,
    time::Duration,
};
use tokio::sync::{watch, OnceCell};

const CLOSE_TIMEOUT: Duration = Duration::from_secs(2);

pub(super) struct Slot<T> {
    client: Arc<OnceCell<T>>,
    lifetime: watch::Sender<()>,
    failed_pings: u8,
}

impl<T: Clone> Slot<T> {
    fn new() -> Self {
        Self {
            client: Arc::new(OnceCell::new()),
            lifetime: watch::channel(()).0,
            failed_pings: 0,
        }
    }

    fn get_or_connect(
        &self,
        connect: impl Future<Output = Result<T, String>>,
    ) -> impl Future<Output = Result<T, String>> {
        let mut disconnected = self.lifetime.subscribe();
        let cell = Arc::clone(&self.client);
        async move {
            tokio::select! {
                biased;
                // Removing the slot drops its only watch sender. A late
                // connection can no longer repopulate a disconnected server.
                _ = disconnected.changed() => Err("MCP server disconnected".to_string()),
                result = cell.get_or_try_init(|| connect) => result.cloned(),
            }
        }
    }
}

impl<T> Slot<Arc<T>> {
    fn is_idle(&self) -> bool {
        // A caller holds the cell while opening or acquiring a connection,
        // then holds the client itself until the request finishes.
        Arc::strong_count(&self.client) == 1
            && self
                .client
                .get()
                .is_some_and(|client| Arc::strong_count(client) == 1)
    }
}

pub(super) type Clients = HashMap<String, Slot<SharedMcpClient>>;

pub(super) async fn close(client: SharedMcpClient, timeout: Duration) {
    match Arc::try_unwrap(client) {
        Ok(mut owned) => {
            let _ = owned.close_with_timeout(timeout).await;
        }
        // A tool call is still waiting for a response. Interrupt it directly;
        // waiting on its lock could block shutdown for the whole tool timeout.
        Err(shared) => shared.cancellation_token().cancel(),
    }
}

impl McpSession {
    pub(super) async fn get_or_connect_client(
        &self,
        server: &McpServerConfig,
    ) -> Result<SharedMcpClient, String> {
        let key = server_cache_key(server);
        let prefix = format!("{}\u{1e}", sanitize_name_part(&server.id));
        let pending = {
            let mut clients = lock(&self.clients);
            clients.retain(|existing, slot| {
                if existing != &key && existing.starts_with(&prefix) {
                    return false;
                }
                match slot.client.get() {
                    Some(client) => !client.is_closed(),
                    None => Arc::strong_count(&slot.client) > 1,
                }
            });
            clients
                .entry(key)
                .or_insert_with(Slot::new)
                .get_or_connect(connect_with_retry(server))
        };
        pending.await
    }

    pub(super) fn invalidate_cached_client(
        &self,
        server: &McpServerConfig,
        failed: &SharedMcpClient,
    ) -> bool {
        let key = server_cache_key(server);
        let mut clients = lock(&self.clients);
        if clients
            .get(&key)
            .and_then(|slot| slot.client.get())
            .is_some_and(|current| Arc::ptr_eq(current, failed))
        {
            clients.remove(&key);
            return true;
        }
        false
    }

    pub async fn list_status(&self, settings: McpSettings) -> Vec<McpServerStatus> {
        let clients = lock(&self.clients);
        settings
            .servers
            .iter()
            .map(|server| {
                let connected = clients
                    .get(&server_cache_key(server))
                    .and_then(|slot| slot.client.get())
                    .is_some_and(|client| !client.is_closed());
                McpServerStatus {
                    server_id: sanitize_name_part(&server.id),
                    server_name: server.name.clone(),
                    enabled: server.enabled,
                    connected,
                    transport: server.transport.clone(),
                    permission_mode: server.permission_mode.clone(),
                }
            })
            .collect()
    }

    /// Ping idle peers in parallel. A stale ping must not evict a replacement
    /// connection that happened to start with the same configuration.
    pub async fn health_check(&self) -> Vec<String> {
        let idle: Vec<_> = lock(&self.clients)
            .iter()
            .filter_map(|(key, slot)| {
                let client = slot.client.get()?;
                (client.is_closed() || Arc::strong_count(client) == 1)
                    .then(|| (key.clone(), Arc::clone(client)))
            })
            .collect();
        let results = join_all(idle.into_iter().map(|(key, client)| async move {
            let ok = !client.is_closed()
                && matches!(
                    tokio::time::timeout(
                        Duration::from_secs(3),
                        client.send_request(ClientRequest::PingRequest(PingRequest::default())),
                    )
                    .await,
                    Ok(Ok(_))
                );
            (key, client, ok)
        }))
        .await;
        let mut pruned = Vec::new();
        let mut clients = lock(&self.clients);
        for (key, client, ok) in results {
            let Some(slot) = clients.get_mut(&key) else {
                continue;
            };
            if !slot
                .client
                .get()
                .is_some_and(|peer| Arc::ptr_eq(peer, &client))
            {
                continue;
            }
            if ok {
                slot.failed_pings = 0;
            } else if Arc::strong_count(&client) == 2 {
                slot.failed_pings = slot.failed_pings.saturating_add(1);
            }
            if client.is_closed() || slot.failed_pings >= 2 {
                clients.remove(&key);
                pruned.push(key.split('\u{1e}').next().unwrap_or_default().to_string());
            }
        }
        pruned
    }

    async fn disconnect_matching(
        &self,
        matches: impl Fn(&str, &Slot<SharedMcpClient>) -> bool,
        timeout: Duration,
    ) -> usize {
        let removed: Vec<_> = {
            let mut clients = lock(&self.clients);
            clients
                .extract_if(|key, slot| matches(key, slot))
                .filter_map(|(_, slot)| slot.client.get().cloned())
                .collect()
        };
        let count = removed.len();
        join_all(removed.into_iter().map(|client| close(client, timeout))).await;
        count
    }

    pub(super) async fn retain_configured(&self, settings: &McpSettings) {
        let enabled: HashSet<_> = settings
            .servers
            .iter()
            .filter(|server| settings.enabled && settings.expose_tools && server.enabled)
            .map(server_cache_key)
            .collect();
        self.disconnect_matching(|key, _| !enabled.contains(key), CLOSE_TIMEOUT)
            .await;
    }

    pub(super) async fn refresh(&self, servers: &[McpServerConfig]) {
        let keys: HashSet<_> = servers.iter().map(server_cache_key).collect();
        // Discovery still requests a fresh tools/list on a busy connection.
        self.disconnect_matching(
            |key, slot| keys.contains(key) && slot.is_idle(),
            CLOSE_TIMEOUT,
        )
        .await;
    }

    pub async fn disconnect_server(
        &self,
        _settings: McpSettings,
        server_id: String,
    ) -> Result<usize, String> {
        let id = sanitize_name_part(&server_id);
        self.cancel_confirmations(Some(&id));
        let prefix = format!("{id}\u{1e}");
        Ok(self
            .disconnect_matching(|key, _| key.starts_with(&prefix), CLOSE_TIMEOUT)
            .await)
    }

    pub async fn disconnect_all(&self) -> Result<usize, String> {
        self.cancel_confirmations(None);
        Ok(self.disconnect_matching(|_, _| true, CLOSE_TIMEOUT).await)
    }
}

pub fn disconnect_all_blocking() {
    // This can be called both from a plain thread and from a Tokio callback.
    // Creating and blocking a second runtime on a Tokio thread panics.
    let shutdown = || {
        let session = super::default_session();
        session.cancel_confirmations(None);
        if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        {
            rt.block_on(
                session.disconnect_matching(|_, _| true, crate::shared::child_reap_timeout()),
            );
        }
    };
    if tokio::runtime::Handle::try_current().is_ok() {
        let _ = std::thread::spawn(shutdown).join();
    } else {
        shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn concurrent_opens_share_one_attempt_and_failed_opens_can_retry() {
        let slot = Slot::new();
        assert!(slot
            .get_or_connect(async { Err("failed".into()) })
            .await
            .is_err());
        let first = slot.get_or_connect(async {
            tokio::task::yield_now().await;
            Ok(42)
        });
        let second = slot.get_or_connect(async { panic!("duplicate open") });
        let (a, b) = tokio::join!(biased; first, second);
        assert_eq!(a, Ok(42));
        assert_eq!(a, b);
    }

    #[tokio::test]
    async fn refresh_only_replaces_idle_connections() {
        let slot = Slot::new();
        let opening = slot.get_or_connect(async { Ok(Arc::new(42)) });
        assert!(!slot.is_idle());
        let active = opening.await.unwrap();
        assert!(!slot.is_idle(), "refresh must not cancel an active call");
        drop(active);
        assert!(slot.is_idle());

        let acquiring = slot.get_or_connect(async { panic!("duplicate open") });
        assert!(!slot.is_idle(), "a caller has reserved the cached client");
        drop(acquiring);
        assert!(slot.is_idle());
    }

    #[tokio::test]
    async fn disconnect_interrupts_an_open_waiting_for_the_server() {
        let slot = Slot::<()>::new();
        let open = tokio::spawn(slot.get_or_connect(std::future::pending()));
        tokio::task::yield_now().await;
        drop(slot);
        let result = tokio::time::timeout(Duration::from_secs(1), open)
            .await
            .unwrap()
            .unwrap();
        assert!(result.unwrap_err().contains("disconnected"));
    }

    #[tokio::test]
    async fn blocking_disconnect_can_run_in_a_runtime_callback() {
        disconnect_all_blocking();
    }
}
