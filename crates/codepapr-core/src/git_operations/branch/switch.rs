//! A checkout must never unlink an edit made after the initial conflict check.
//! Only the changed paths are read. Their originals already exist in HEAD.
use super::switch_index;
use crate::snapshot::{check_unbacked, worktree};
use git2::{Commit, ObjectType, Oid, Repository, Tree};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};

pub(super) struct Change {
    pub(super) path: PathBuf,
    pub(super) write: bool,
    original: Option<fs::Permissions>,
}

fn check(
    repo: &Repository,
    workspace: &Path,
    before: &Tree<'_>,
    after: &Tree<'_>,
) -> Result<Vec<Change>, String> {
    let index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err("暂存区有未解决的冲突，请先处理冲突".into());
    }
    // A new file can evict an entire staged directory and vice versa,
    // even when the staged content no longer exists on disk.
    let ignore_case = repo
        .config()
        .and_then(|cfg| cfg.get_bool("core.ignorecase"))
        .unwrap_or(false);
    let key = |path: &Path| {
        if ignore_case {
            PathBuf::from(path.to_string_lossy().to_lowercase())
        } else {
            path.to_owned()
        }
    };
    let staged = repo
        .diff_tree_to_index(Some(before), Some(&index), None)
        .map_err(|e| e.to_string())?;
    let paths = staged
        .deltas()
        .map(|delta| delta.new_file().path().map(key).ok_or("无法读取暂存路径"))
        .collect::<Result<HashSet<_>, _>>()?;
    let directories = paths
        .iter()
        .flat_map(|path| path.ancestors().skip(1))
        .collect::<HashSet<_>>();

    // Keep exact spellings. A case-only rename deletes one entry and adds
    // another, even if the filesystem treats both as the same file.
    let diff = repo
        .diff_tree_to_tree(Some(before), Some(after), None)
        .map_err(|e| e.to_string())?;
    let mut changes = Vec::new();
    for change in diff.deltas() {
        let old = change.old_file();
        let new = change.new_file();
        let path = old.path().ok_or("无法读取分支差异路径")?;
        let existed = !old.id().is_zero();
        let write = !new.id().is_zero();
        worktree::validate(path, write.then(|| u32::from(new.mode()) as i32))?;
        check_unbacked(workspace, before, path)?;
        let normalized = key(path);
        if directories.contains(normalized.as_path())
            || normalized.ancestors().any(|p| paths.contains(p))
        {
            return Err(format!(
                "切换分支将覆盖 {} 的暂存改动，请先提交",
                path.display()
            ));
        }
        let original = if existed {
            worktree::validate(path, Some(u32::from(old.mode()) as i32))?;
            let absolute = workspace.join(path);
            let meta = fs::symlink_metadata(&absolute)
                .map_err(|e| format!("无法确认 {} 的本地状态: {e}", path.display()))?;
            if !meta.is_file() || meta.permissions().readonly() {
                return Err(format!("无法覆盖只读或特殊文件 {}", path.display()));
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if (meta.permissions().mode() & 0o100 != 0) != (u32::from(old.mode()) == 0o100755) {
                    return Err(format!(
                        "切换分支将覆盖 {} 的可执行权限改动",
                        path.display()
                    ));
                }
            }
            let disk = Oid::hash_file(ObjectType::Blob, &absolute)
                .map_err(|e| format!("无法读取 {}: {e}", path.display()))?;
            if disk != old.id() {
                return Err(format!(
                    "切换分支将覆盖 {} 的本地改动，请先提交",
                    path.display()
                ));
            }
            Some(meta.permissions())
        } else {
            None
        };
        changes.push(Change {
            path: path.to_owned(),
            write,
            original,
        });
    }
    changes.sort_by_key(|change| change.write);
    Ok(changes)
}

pub(super) fn apply(
    repo: &Repository,
    workspace: &Path,
    head: &Commit<'_>,
    target: &Commit<'_>,
    commit: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    let workspace = dunce::canonicalize(workspace).map_err(|e| e.to_string())?;
    let _publication = crate::workspace_fs::write::lock_file_publication(&workspace)?;
    let before = head.tree().map_err(|e| e.to_string())?;
    let after = target.tree().map_err(|e| e.to_string())?;
    let index = repo.path().join("index");
    let original = fs::read(&index).map_err(|e| format!("无法读取暂存区: {e}"))?;
    let changes = check(repo, &workspace, &before, &after)?;
    let update = |path: &Path, from: &Tree, to: &Tree, write: bool| {
        worktree::apply(
            repo,
            &workspace,
            from,
            to,
            (!write).then_some(path),
            write.then_some(path),
        )
    };
    let mut done = 0;
    let result = (|| {
        for change in &changes {
            update(&change.path, &before, &after, change.write)?;
            done += 1;
        }
        switch_index::publish(&index, &original, &changes, &after, commit)
    })();
    let Err(error) = result else { return Ok(()) };
    // The same checks protect an edit to an already published file during
    // rollback. Continue restoring the remaining paths if one cannot revert.
    let mut failures = Vec::new();
    for change in changes[..done].iter().rev() {
        let rollback = match &change.original {
            Some(saved) => {
                worktree::write(repo, &workspace, &after, &before, &change.path, Some(saved))
            }
            None => update(&change.path, &after, &before, false),
        };
        if rollback.is_err() {
            failures.push(change.path.display().to_string());
        }
    }
    if failures.is_empty() {
        return Err(error);
    }
    Err(format!(
        "{error}。{} 个文件无法自动还原（{}），请检查工作区，可从原提交 {} 恢复。",
        failures.len(),
        failures
            .iter()
            .take(3)
            .cloned()
            .collect::<Vec<_>>()
            .join("、"),
        head.id()
    ))
}
