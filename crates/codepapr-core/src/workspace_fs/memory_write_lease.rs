use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU8, Ordering};

use crate::shared::{canonical_workspace, unix_millis};

pub const MEMORY_WRITE_CANCELLED: &str = "memory-write-cancelled";
pub(super) const MEMORY_WRITE_EXPIRED: &str = "memory-write-expired";
const MAX_LEASE_LIFETIME_MS: i64 = 120_000;
const READY: u8 = 0;
const WRITING: u8 = 1;
const CANCELLED: u8 = 2;
const COMMITTING: u8 = 3;

/// A one-shot permit for a pre-compaction write. Its host owns registration
/// and cancellation. The final claim is made while holding the memory lock.
pub struct MemoryWriteLease {
    workspace: PathBuf,
    deadline_unix_ms: i64,
    phase: AtomicU8,
}

impl MemoryWriteLease {
    pub fn new(workspace_path: &str, deadline_unix_ms: i64) -> Result<Self, String> {
        let remaining_ms = deadline_unix_ms.saturating_sub(unix_millis()?);
        if remaining_ms <= 0 {
            return Err(MEMORY_WRITE_EXPIRED.into());
        }
        if remaining_ms > MAX_LEASE_LIFETIME_MS {
            return Err("Project memory write lease deadline exceeds 120 seconds".into());
        }
        Ok(Self {
            workspace: canonical_workspace(workspace_path)?,
            deadline_unix_ms,
            phase: AtomicU8::new(READY),
        })
    }

    pub fn deadline_unix_ms(&self) -> i64 {
        self.deadline_unix_ms
    }

    pub fn cancel(&self) -> bool {
        matches!(
            self.phase
                .fetch_update(Ordering::AcqRel, Ordering::Acquire, |phase| {
                    matches!(phase, READY | WRITING).then_some(CANCELLED)
                }),
            Ok(_) | Err(CANCELLED)
        )
    }

    pub(super) fn start(
        &self,
        workspace: &Path,
        deadline_unix_ms: Option<i64>,
    ) -> Result<(), String> {
        if self.workspace != workspace || deadline_unix_ms != Some(self.deadline_unix_ms) {
            return Err(MEMORY_WRITE_CANCELLED.into());
        }
        self.phase
            .compare_exchange(READY, WRITING, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| MEMORY_WRITE_CANCELLED.into())
    }

    pub(super) fn check_active(&self) -> Result<(), String> {
        if self.phase.load(Ordering::Acquire) != WRITING {
            return Err(MEMORY_WRITE_CANCELLED.into());
        }
        if unix_millis()? >= self.deadline_unix_ms {
            return Err(MEMORY_WRITE_EXPIRED.into());
        }
        Ok(())
    }

    pub(super) fn claim_commit(&self) -> Result<(), String> {
        self.check_active()?;
        self.phase
            .compare_exchange(WRITING, COMMITTING, Ordering::AcqRel, Ordering::Acquire)
            .map(|_| ())
            .map_err(|_| MEMORY_WRITE_CANCELLED.into())
    }

    #[cfg(test)]
    pub(super) fn is_writing(&self) -> bool {
        self.phase.load(Ordering::Acquire) == WRITING
    }
}
