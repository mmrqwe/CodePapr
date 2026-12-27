//! Serialise desktop and CLI writers on the same project. The process-local
//! workspace lock comes first, this lease second, then any publication or
//! libgit2 locks. Never reacquire the lease from an import worker or a helper.
//! A stable sibling survives replacement of the index or the whole shadow
//! directory. Closing the handle (including process exit) releases the lock.
use crate::workspace_fs::write::open_write_lock;
use std::fs::{self, File, TryLockError};
use std::path::Path;
use std::time::{Duration, Instant};

pub(crate) const BUSY: &str = "SNAPSHOT_BUSY: 另一个操作正在使用项目快照，请稍后重试";

fn acquire(workspace: &Path, write: bool) -> Result<Option<File>, String> {
    let root = fs::canonicalize(workspace).map_err(|e| e.to_string())?;
    let Some(lock) = open_write_lock(&root, &root.join(".CodePapr"), "shadow-git.lock", write)?
    else {
        // A read of an older project should not initialize any files.
        return Ok(None);
    };
    let start = Instant::now();
    loop {
        let attempt = if write {
            lock.try_lock()
        } else {
            lock.try_lock_shared()
        };
        match attempt {
            Ok(()) => return Ok(Some(lock)),
            Err(TryLockError::WouldBlock) if start.elapsed() < Duration::from_millis(180) => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(TryLockError::WouldBlock) => {
                return Err(BUSY.into());
            }
            Err(TryLockError::Error(err)) => return Err(format!("无法锁定项目快照：{err}")),
        }
    }
}

pub(crate) fn read(workspace: &Path) -> Result<Option<File>, String> {
    acquire(workspace, false)
}

pub(crate) fn write(workspace: &Path) -> Result<File, String> {
    acquire(workspace, true)?.ok_or_else(|| "无法创建项目快照锁".into())
}
