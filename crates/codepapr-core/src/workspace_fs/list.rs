use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::fs;
use std::path::Path;
use std::time::UNIX_EPOCH;

use crate::shared::{relative_string, resolve_existing_path, run_blocking_workspace_task};

use super::types::{FileEntry, ListFilesResult};
use super::{
    codepapr_apps_allowed, is_app_state_dir, is_generic_ignored_dir, should_ignore_file,
    DEFAULT_MAX_DEPTH, MAX_DEPTH, MAX_ENTRIES,
};

mod page;
pub use page::DirectoryPage;

pub async fn list_workspace_files(
    workspace_path: String,
    relative_path: Option<String>,
    max_depth: Option<usize>,
    include_codepapr_apps: Option<bool>,
) -> Result<ListFilesResult, String> {
    list_workspace_files_page(
        workspace_path,
        relative_path,
        max_depth,
        include_codepapr_apps,
        None,
    )
    .await
}

pub async fn list_workspace_files_page(
    workspace_path: String,
    relative_path: Option<String>,
    max_depth: Option<usize>,
    include_codepapr_apps: Option<bool>,
    page: Option<DirectoryPage>,
) -> Result<ListFilesResult, String> {
    run_blocking_workspace_task(move || {
        list(
            workspace_path,
            relative_path,
            max_depth,
            include_codepapr_apps,
            page,
        )
    })
    .await
}

#[cfg(any(feature = "full", test))]
pub(crate) fn list_workspace_files_impl(
    workspace_path: String,
    relative_path: Option<String>,
    max_depth: Option<usize>,
    include_codepapr_apps: Option<bool>,
) -> Result<ListFilesResult, String> {
    list(
        workspace_path,
        relative_path,
        max_depth,
        include_codepapr_apps,
        None,
    )
}

fn list(
    workspace_path: String,
    relative_path: Option<String>,
    max_depth: Option<usize>,
    include_codepapr_apps: Option<bool>,
    page: Option<DirectoryPage>,
) -> Result<ListFilesResult, String> {
    // 调用方请求的深度超过硬上限时钳制，并通过 truncated 显式告知数据不完整，
    // 避免深层条目被静默丢弃（如 .CodePapr/skills 的 maxDepth=10 请求）。
    let requested_depth = max_depth.unwrap_or(DEFAULT_MAX_DEPTH);
    let (max_depth, depth_clamped) = if requested_depth > MAX_DEPTH {
        (MAX_DEPTH, true)
    } else {
        (requested_depth, false)
    };
    let include_apps = include_codepapr_apps.unwrap_or(false);
    let (workspace, target) = resolve_existing_path(&workspace_path, relative_path.as_deref())?;
    if !target.is_dir() {
        return Err("列出文件需要传入目录路径".to_string());
    }

    // 显式列出 .CodePapr 内部子目录（skills/agents/commands/apps 等）属于定向访问，
    // 保持原有行为不受模式管控；仅从外部遍历时才按 app 模式白名单管控 .CodePapr。
    let target_rel = relative_string(&workspace, &target);
    let apply_codepapr_gate = !(target_rel == ".CodePapr" || target_rel.starts_with(".CodePapr/"));

    let mut listing = Listing {
        workspace: &workspace,
        include_apps,
        apply_codepapr_gate,
        max_depth,
        entries: Vec::new(),
        truncated: depth_clamped,
    };
    let page = if let Some(request) = page {
        listing.collect_page(&target, request, MAX_ENTRIES)?
    } else {
        listing.collect_entries(&target, 0, MAX_ENTRIES)?;
        None
    };
    Ok(ListFilesResult {
        root: target_rel,
        entries: listing.entries,
        truncated: listing.truncated,
        page,
    })
}

struct Listing<'a> {
    workspace: &'a Path,
    include_apps: bool,
    apply_codepapr_gate: bool,
    max_depth: usize,
    entries: Vec<FileEntry>,
    truncated: bool,
}

impl Listing<'_> {
    fn visible_metadata(&self, child: &fs::DirEntry, name: &OsStr) -> Option<fs::Metadata> {
        // DirEntry metadata does not follow symlinks. On Windows the directory
        // enumeration already returned it, even for a broken symlink.
        let meta = child.metadata().ok()?;
        let name = name.to_string_lossy();
        if !meta.is_dir()
            && name.starts_with('.')
            && crate::shared::atomic_write::is_staging(&child.path())
        {
            return None;
        }
        // Outside app mode the traversal never enters .CodePapr. Direct
        // requests inside it have the gate disabled by list().
        if self.apply_codepapr_gate && (self.include_apps || name.starts_with('.')) {
            let rel = relative_string(self.workspace, &child.path());
            if rel == ".CodePapr" || rel.starts_with(".CodePapr/") {
                return codepapr_apps_allowed(&rel, self.include_apps).then_some(meta);
            }
        }
        let visible = if meta.is_dir() {
            !(name == ".git" || is_app_state_dir(&name))
        } else {
            !should_ignore_file(&name)
        };
        visible.then_some(meta)
    }

    // Only materialize paths, display names and timestamps for the final page.
    fn entry(&self, path: &Path, name: &OsStr, meta: fs::Metadata) -> FileEntry {
        let is_dir = meta.is_dir();
        FileEntry {
            path: relative_string(self.workspace, path),
            name: name.to_string_lossy().into_owned(),
            is_dir,
            bytes: if is_dir { 0 } else { meta.len() },
            has_children: false,
            mtime_ms: meta
                .modified()
                .ok()
                .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
                .map(|duration| duration.as_millis() as u64)
                .unwrap_or(0),
        }
    }

    // Only probe directories we won't otherwise enumerate, e.g. node_modules
    // and the deepest layer. An inaccessible probe is not a listing failure.
    fn has_visible_children(&self, path: &Path) -> bool {
        fs::read_dir(path).is_ok_and(|children| {
            children
                .flatten()
                .any(|child| self.visible_metadata(&child, &child.file_name()).is_some())
        })
    }

    // Reserve a place for every sibling before spending the remaining budget
    // on subtrees. A partial subtree looks fully loaded to the lazy explorer.
    fn siblings(
        &mut self,
        children: impl Iterator<Item = std::io::Result<fs::DirEntry>>,
        root: bool,
        budget: usize,
    ) -> Result<Option<BTreeMap<OsString, fs::Metadata>>, String> {
        let mut sorted = BTreeMap::new();
        let mut capped = false;
        for child in children {
            let child = child.map_err(|err| format!("读取目录失败: {err}"))?;
            let name = child.file_name();
            if capped
                && sorted
                    .last_key_value()
                    .is_some_and(|(last, _)| &name > last)
            {
                continue;
            }
            let Some(entry) = self.visible_metadata(&child, &name) else {
                continue;
            };
            sorted.insert(name, entry);
            if sorted.len() > budget {
                self.truncated = true;
                if !root {
                    return Ok(None);
                }
                // At the requested root, keep the first N names even if
                // read_dir gives them to us in a different order.
                sorted.pop_last();
                capped = true;
            }
        }
        Ok(Some(sorted))
    }

    fn collect_entries(
        &mut self,
        current: &Path,
        depth: usize,
        budget: usize,
    ) -> Result<bool, String> {
        let children = fs::read_dir(current)
            .map_err(|err| format!("无法读取目录 {}: {err}", current.display()))?;
        let Some(siblings) = self.siblings(children, depth == 0, budget)? else {
            return Ok(true); // expandable in a subsequent targeted listing
        };
        self.append_siblings(current, depth, budget, siblings.into_iter())
    }

    fn append_siblings(
        &mut self,
        current: &Path,
        depth: usize,
        budget: usize,
        siblings: impl ExactSizeIterator<Item = (OsString, fs::Metadata)>,
    ) -> Result<bool, String> {
        let start = self.entries.len();
        let mut spare = budget - siblings.len();
        for (name, meta) in siblings {
            let index = self.entries.len();
            let path = current.join(&name);
            self.entries.push(self.entry(&path, &name, meta));
            if !self.entries[index].is_dir {
                continue;
            }
            // Heavy directories are visible but only opened on explicit request.
            let descend =
                depth < self.max_depth && !is_generic_ignored_dir(&self.entries[index].name);
            let has_children = if descend && spare > 0 {
                let visible = self.collect_entries(&path, depth + 1, spare)?;
                spare -= self.entries.len() - index - 1;
                visible
            } else {
                let visible = self.has_visible_children(&path);
                self.truncated |= descend && visible;
                visible
            };
            self.entries[index].has_children = has_children;
        }
        Ok(self.entries.len() > start)
    }
}

#[cfg(test)]
mod tests;
