//! First import only. Workers write Git objects but never publish an index
//! or a ref. Leave the original serial path available under resource pressure.
use super::{add_path, git_relative_path};
use crate::snapshot::shadow;
use git2::{Index, IndexEntry};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use tokio::sync::Semaphore;

const MAX_PARTS: usize = 4;
static EXTRA_WORKERS: Semaphore = Semaphore::const_new(MAX_PARTS - 1);

pub(super) fn populate(
    workspace: &Path,
    index: &mut Index,
    files: &[PathBuf],
) -> Result<(), String> {
    if files.len() >= 256 {
        let parts = thread::available_parallelism().map_or(1, |n| n.get().min(MAX_PARTS));
        if parts > 1 {
            // Multiple open projects share one small budget. The calling
            // blocking thread handles a part too, and never waits for a permit.
            if let Ok(_permit) = EXTRA_WORKERS.try_acquire_many((parts - 1) as u32) {
                return parallel(workspace, index, files, parts);
            }
        }
    }
    fill(index, files, &AtomicBool::new(false))
}

fn fill(index: &mut Index, files: &[PathBuf], stop: &AtomicBool) -> Result<(), String> {
    for file in files {
        if stop.load(Ordering::Relaxed) {
            break;
        }
        add_path(index, &git_relative_path(file))
            .inspect_err(|_| stop.store(true, Ordering::Relaxed))?;
    }
    Ok(())
}

fn collect(
    workspace: &Path,
    files: &[PathBuf],
    stop: &AtomicBool,
) -> Result<Vec<IndexEntry>, String> {
    let repo = shadow::open(workspace)?;
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if !index.is_empty() {
        return Err("首次创建检查点期间暂存区已变更，请刷新后重试".into());
    }
    fill(&mut index, files, stop)?;
    Ok(index.iter().collect())
}

fn parallel(
    workspace: &Path,
    index: &mut Index,
    files: &[PathBuf],
    parts: usize,
) -> Result<(), String> {
    let stop = &AtomicBool::new(false);
    let mut chunks = files.chunks(files.len().div_ceil(parts));
    let first = chunks.next().expect("nonempty first import");
    thread::scope(|scope| {
        let mut workers = Vec::new();
        for chunk in chunks {
            match thread::Builder::new().spawn_scoped(scope, move || {
                collect(workspace, chunk, stop).inspect_err(|_| stop.store(true, Ordering::Relaxed))
            }) {
                Ok(worker) => workers.push(worker),
                Err(_) => fill(index, chunk, stop)?,
            }
        }
        fill(index, first, stop)?;
        for worker in workers {
            let entries = worker.join().map_err(|_| "检查点文件读取线程异常")??;
            for entry in entries {
                index.add(&entry).map_err(|e| e.to_string())?;
            }
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests;
