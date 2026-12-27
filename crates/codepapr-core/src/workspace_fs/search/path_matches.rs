use ignore::{DirEntry, WalkState};
use std::sync::atomic::{AtomicBool, Ordering};
use std::{collections::BinaryHeap, fs, path::Path, sync::Mutex};

use super::{
    build_apps_walker, build_search_walker_builder, lock, relative_string, PathSearchMatch,
    PreparedPathSearch,
};

/// 名称完全匹配、名称前缀、名称子串、仅目录部分命中。完整相对路径同样优先。
fn file_rank(options: &PreparedPathSearch, name: &str, relative: &str) -> Option<u8> {
    if let Some(hit) = options.matcher.find(name) {
        return Some(match (hit.start(), hit.end()) {
            (0, end) if end == name.len() => 0,
            (0, _) => 1,
            _ => 2,
        });
    }
    options.matcher.find(relative).map(|hit| {
        if hit.start() == 0 && hit.end() == relative.len() {
            0
        } else {
            3
        }
    })
}

fn candidate(
    workspace: &Path,
    options: &PreparedPathSearch,
    entry: &DirEntry,
) -> Option<(u8, String)> {
    if entry.depth() == 0 {
        return None;
    }
    let relative = relative_string(workspace, entry.path());
    if options
        .exclude_globs
        .as_ref()
        .is_some_and(|set| set.is_match(&relative))
        || options
            .include_globs
            .as_ref()
            .is_some_and(|set| !set.is_match(&relative))
    {
        return None;
    }
    let name = entry.file_name().to_str().unwrap_or_default();
    let rank = file_rank(options, name, &relative)?;
    if crate::shared::atomic_write::is_staging(entry.path()) {
        return None;
    }
    Some((rank, relative))
}

type Ranked = (u8, String, String, u64);

// 每个遍历线程只保留最优 N+1 项。多出的一项用于报告截断，线程退出时一次合并。
struct FileBatch<'a> {
    best: BinaryHeap<Ranked>,
    output: &'a Mutex<Vec<Ranked>>,
}

impl Drop for FileBatch<'_> {
    fn drop(&mut self) {
        lock(self.output).extend(self.best.drain());
    }
}

impl FileBatch<'_> {
    fn visit(&mut self, workspace: &Path, options: &PreparedPathSearch, entry: DirEntry) {
        if entry.file_type().is_some_and(|t| t.is_dir()) {
            return;
        }
        let Some((rank, relative)) = candidate(workspace, options, &entry) else {
            return;
        };
        if self.best.len() > options.max_results
            && self
                .best
                .peek()
                .is_some_and(|last| (rank, &relative) >= (last.0, &last.1))
        {
            return;
        }
        let metadata = if entry.file_type().is_some_and(|t| t.is_file()) {
            entry.metadata().ok()
        } else {
            fs::metadata(entry.path()).ok()
        };
        let Some(file) = metadata.filter(|m| m.is_file()) else {
            return;
        };
        let name = entry.file_name().to_string_lossy().into_owned();
        self.best.push((rank, relative, name, file.len()));
        if self.best.len() > options.max_results + 1 {
            self.best.pop();
        }
    }
}

pub(super) fn collect_path_matches(
    workspace: &Path,
    options: &PreparedPathSearch,
    include_codepapr_apps: bool,
    include_ignored_dirs: bool,
    files_only: bool,
    cancelled: &AtomicBool,
) -> (Vec<PathSearchMatch>, bool) {
    let mut builder = build_search_walker_builder(workspace, include_ignored_dirs);
    let apps = include_codepapr_apps
        .then(|| build_apps_walker(workspace))
        .flatten();
    let mut matches = Vec::new();
    if !files_only {
        // 常规工具保持原遍历顺序与提前退出。
        for entry in builder.build().chain(apps.into_iter().flatten()) {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            let Ok(entry) = entry else {
                continue;
            };
            let Some((_, path)) = candidate(workspace, options, &entry) else {
                continue;
            };
            let Ok(metadata) = fs::metadata(entry.path()) else {
                continue;
            };
            if matches.len() == options.max_results {
                return (matches, true);
            }
            matches.push(PathSearchMatch {
                path,
                name: entry.file_name().to_string_lossy().into_owned(),
                is_dir: metadata.is_dir(),
                bytes: if metadata.is_dir() { 0 } else { metadata.len() },
            });
        }
        return (matches, false);
    }

    let output = Mutex::new(Vec::new());
    let batch = || FileBatch {
        best: BinaryHeap::new(),
        output: &output,
    };
    builder.threads(4).build_parallel().run(|| {
        let mut local = batch();
        Box::new(move |entry| {
            if cancelled.load(Ordering::Relaxed) {
                return WalkState::Quit;
            }
            if let Ok(entry) = entry {
                local.visit(workspace, options, entry);
            }
            WalkState::Continue
        })
    });
    if let Some(apps) = apps {
        let mut local = batch();
        for entry in apps {
            if cancelled.load(Ordering::Relaxed) {
                break;
            }
            if let Ok(entry) = entry {
                local.visit(workspace, options, entry);
            }
        }
    }
    let mut ranked = output.into_inner().unwrap_or_else(|e| e.into_inner());
    ranked.sort_unstable();
    let truncated = ranked.len() > options.max_results;
    for (_, path, name, bytes) in ranked.into_iter().take(options.max_results) {
        matches.push(PathSearchMatch {
            path,
            name,
            bytes,
            is_dir: false,
        });
    }
    (matches, truncated)
}
