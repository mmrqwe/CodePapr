use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use codepapr_core::host_auth::random_token;
use codepapr_core::shared::unix_millis;
use codepapr_core::workspace_fs::memory_write_lease::{MemoryWriteLease, MEMORY_WRITE_CANCELLED};

const MAX_LEASES: usize = 256;

/// Process-local lease IDs intentionally disappear when the host restarts.
#[derive(Default)]
pub struct MemoryWriteLeases(Mutex<HashMap<String, Arc<MemoryWriteLease>>>);

impl MemoryWriteLeases {
    pub fn begin(&self, workspace: &str, deadline_unix_ms: i64) -> Result<String, String> {
        let lease = Arc::new(MemoryWriteLease::new(workspace, deadline_unix_ms)?);
        let now = unix_millis()?;
        let mut leases = self
            .0
            .lock()
            .map_err(|_| "Project memory lease registry unavailable")?;
        leases.retain(|_, lease| lease.deadline_unix_ms() > now);
        if leases.len() >= MAX_LEASES {
            return Err("Project memory write lease capacity reached".into());
        }
        let token = random_token();
        leases.insert(token.clone(), lease);
        Ok(token)
    }

    pub fn get(&self, token: &str) -> Result<Arc<MemoryWriteLease>, String> {
        self.0
            .lock()
            .map_err(|_| "Project memory lease registry unavailable")?
            .get(token)
            .cloned()
            .ok_or_else(|| MEMORY_WRITE_CANCELLED.into())
    }

    pub fn cancel(&self, token: &str) -> Result<&'static str, String> {
        let lease = self
            .0
            .lock()
            .map_err(|_| "Project memory lease registry unavailable")?
            .get(token)
            .cloned();
        Ok(match lease {
            Some(lease) if lease.cancel() => "cancelled",
            Some(_) => "too-late",
            None => "missing",
        })
    }
}
