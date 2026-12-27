//! Git coordinates writers through index.lock. Reserve and validate the old
//! index only for the short final transaction, after publishing the files.
use crate::shared::atomic_write::{write_tmp_file_exclusive, StagedFile};
use git2::{Index, Tree};
use std::fs;
use std::io::Write;
use std::path::Path;

use super::switch::Change;

pub(super) fn publish(
    path: &Path,
    original: &[u8],
    changes: &[Change],
    after: &Tree<'_>,
    commit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let lock = path.with_extension("lock");
    write_tmp_file_exclusive(&lock, |file| file.write_all(original))
        .map_err(|e| format!("锁定暂存区失败: {e}"))?;
    let result = (|| {
        if fs::read(path).map_err(|e| e.to_string())? != original {
            return Err("暂存区在切换期间发生变化，已保留，请刷新后重试".into());
        }
        let mut index = Index::open(&lock).map_err(|e| e.to_string())?;
        for change in changes {
            let name = &change.path;
            if change.write {
                // Stage the target blob, never a subsequent editor save.
                let file = after.get_path(name).map_err(|e| e.to_string())?;
                let zero = git2::IndexTime::new(0, 0);
                index
                    .add(&git2::IndexEntry {
                        path: name.as_os_str().as_encoded_bytes().to_owned(),
                        id: file.id(),
                        mode: file.filemode() as u32,
                        ctime: zero,
                        mtime: zero,
                        dev: 0,
                        ino: 0,
                        uid: 0,
                        gid: 0,
                        file_size: 0,
                        flags: 0,
                        flags_extended: 0,
                    })
                    .map_err(|e| e.to_string())?;
            } else {
                index.remove_path(name).map_err(|e| e.to_string())?;
            }
        }
        index.write().map_err(|e| e.to_string())?;
        let bytes = fs::read(&lock).map_err(|e| e.to_string())?;
        StagedFile::new(path, &bytes)?.publish()?;
        if let Err(error) = commit() {
            StagedFile::new(path, original)
                .and_then(StagedFile::publish)
                .map_err(|e| format!("{error}。还原暂存区失败，请检查暂存内容：{e}"))?;
            return Err(error);
        }
        Ok(())
    })();
    let _ = fs::remove_file(&lock);
    result
}
