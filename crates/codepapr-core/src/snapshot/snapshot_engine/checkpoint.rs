use super::{ensure_signature, SnapshotEngine, SnapshotInfo};
use crate::git_operations::publish::Head;
use crate::snapshot::disk_files::DiskFiles;
use crate::snapshot::ignore_resolver::{git_relative_path, index_path, IgnoreResolver};
use git2::{Commit, Index, Repository};
use std::collections::HashSet;
use std::path::{Path, PathBuf};

mod initial;

fn add_path(index: &mut Index, path: &Path) -> Result<(), String> {
    index
        .add_path(path)
        .map_err(|e| format!("无法将 {} 加入检查点: {}", path.display(), e.message()))
}

fn info(commit: &Commit<'_>, label: &str, file_count: usize) -> SnapshotInfo {
    let sha = commit.id().to_string();
    SnapshotInfo {
        short_hash: sha[..7].to_string(),
        sha,
        label: label.to_string(),
        timestamp: commit.time().seconds(),
        file_count,
        is_head: true,
        skipped_count: 0,
    }
}

// The sidebar stages in the shadow repo, which also supplies the stat cache
// for checkpoints. Keep only deliberate differences from the old HEAD, not
// the full old index (that would stage the inverse of every checkpoint).
fn staged_paths(
    repo: &Repository,
    parent: &Commit<'_>,
    index: &Index,
) -> Result<Vec<(PathBuf, Option<git2::IndexEntry>)>, git2::Error> {
    let tree = parent.tree()?;
    let diff = repo.diff_tree_to_index(Some(&tree), Some(index), None)?;
    diff.deltas()
        .map(|delta| {
            let file = delta.new_file();
            let path = file
                .path()
                .ok_or_else(|| git2::Error::from_str("无法读取暂存路径"))?;
            let entry = match delta.status() {
                git2::Delta::Deleted => None,
                _ => Some(
                    index
                        .get_path(path, 0)
                        .ok_or_else(|| git2::Error::from_str("无法读取暂存内容"))?,
                ),
            };
            Ok((path.to_owned(), entry))
        })
        .collect()
}

// Remove paths no longer selected by the workspace rules. Let Git apply
// its normal filters and mode rules to new and changed files.
fn refresh_index(
    workspace: &Path,
    repo: &Repository,
    index: &mut Index,
    files: &[PathBuf],
) -> Result<bool, String> {
    let selected: HashSet<&Path> = files.iter().map(PathBuf::as_path).collect();
    let mut removed = Vec::new();
    for entry in index.iter() {
        let path = index_path(&entry.path)?;
        if !selected.contains(path) {
            removed.push(path.to_path_buf());
        }
    }
    // Remove old spellings before file/directory and case-only replacements.
    let mut changed = !removed.is_empty();
    for path in removed {
        index.remove_path(&path).map_err(|e| e.to_string())?;
    }
    let disk = DiskFiles::new(workspace, repo)?;
    for file in files {
        let path = git_relative_path(file);
        if index
            .get_path(&path, 0)
            .is_some_and(|entry| disk.matches(&path, &entry))
        {
            continue;
        }
        add_path(index, &path)?;
        changed = true;
    }
    Ok(changed)
}

impl SnapshotEngine {
    /// Best-effort legacy probe. Callers guarding an operation must propagate
    /// the result of try_has_snapshotable_files instead of assuming an empty tree.
    pub fn has_snapshotable_files(&self) -> bool {
        self.try_has_snapshotable_files().unwrap_or(false)
    }

    pub fn try_has_snapshotable_files(&self) -> Result<bool, String> {
        IgnoreResolver::new(&self.workspace).has_files()
    }

    pub fn create(&self, label: &str) -> Result<SnapshotInfo, String> {
        let (repo, _lease) = crate::snapshot::shadow::open_for_update(&self.workspace)?;
        let head = Head::read(&repo).map_err(|e| format!("HEAD: {e}"))?;
        let parent = head.parent.as_ref().ok_or("快照仓库尚未初始化")?;
        let mut index = repo.index().map_err(|e| format!("index: {e}"))?;
        if index.has_conflicts() {
            return Err("暂存区有未解决的冲突，无法创建检查点".into());
        }

        let files = IgnoreResolver::new(&self.workspace).checkpoint_files()?;
        if files.is_empty() {
            if index.is_empty() && parent.tree().is_ok_and(|tree| tree.is_empty()) {
                return Ok(info(parent, label, 0));
            }
            return Err(
                "no files to snapshot (workspace may be empty or all files ignored)".into(),
            );
        }

        let staged =
            staged_paths(&repo, parent, &index).map_err(|e| format!("读取暂存区失败: {e}"))?;
        if staged.is_empty() && index.is_empty() {
            initial::populate(&self.workspace, &mut index, &files)?;
        } else if !refresh_index(&self.workspace, &repo, &mut index, &files)? && staged.is_empty() {
            return Ok(info(parent, label, files.len()));
        }
        if index.len() != files.len() {
            return Err("检查点存在名称冲突，无法完整保存所有文件".into());
        }
        let tree_id = index.write_tree().map_err(|e| format!("write_tree: {e}"))?;
        if tree_id == parent.tree_id() {
            return Ok(info(parent, label, files.len()));
        }
        // The checkpoint contains the disk versions. Restore staged versions
        // (including staged deletions) before making any index changes visible.
        for (path, entry) in staged {
            match entry {
                Some(entry) => index.add(&entry),
                None if index.get_path(&path, 0).is_some() => index.remove_path(&path),
                None => continue,
            }
            .map_err(|e| format!("保留 {} 的暂存内容失败: {e}", path.display()))?;
        }
        let tree = repo
            .find_tree(tree_id)
            .map_err(|e| format!("find_tree: {e}"))?;
        let sig = ensure_signature(&repo).map_err(|e| format!("signature: {e}"))?;
        let commit = head
            .publish(&tree, &sig, label, Some(&mut index))
            .map_err(|e| format!("保存检查点失败: {e}"))?;
        Ok(info(&commit, label, files.len()))
    }
}
