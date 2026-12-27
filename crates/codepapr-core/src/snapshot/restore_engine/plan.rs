//! Derive the preview from the same disk tree and validated deltas as reset.
use super::{
    backup::{verified_empty_backup, BackupSnapshot},
    history::{program_backup, SavedState},
    paths::keep_on_undo,
    resolve_target_commit, RestoreEngine,
};
use crate::snapshot::{snapshot_engine::tree_file_count, FileChange, RestorePlan};
use std::collections::HashSet;

impl RestoreEngine {
    pub fn plan(&self, target_sha: &str) -> Result<RestorePlan, String> {
        let (repo, _lease) = self.begin()?;
        let target = resolve_target_commit(&repo, target_sha)?;
        let tree = target
            .tree()
            .map_err(|e| format!("target tree: {}", e.message()))?;
        if tree.is_empty() && !verified_empty_backup(&repo, &target, target_sha) {
            return Err("target checkpoint has an empty tree; refusing to plan reset".into());
        }

        SavedState::read(&repo, &target)?;
        let before = BackupSnapshot::capture(&repo, &self.workspace)?;
        let diff = before.changes_to(&repo, &tree)?;
        let head = before
            .head
            .tree()
            .map_err(|e| format!("HEAD tree: {}", e.message()))?;
        let index = repo
            .index()
            .map_err(|e| format!("index: {}", e.message()))?;
        let mut dirty = HashSet::new();
        if head.id() != before.index_oid {
            // A reset also replaces staged changes, even when the on-disk
            // file already matches the requested checkpoint.
            let staged = repo
                .diff_tree_to_index(Some(&head), Some(&index), None)
                .map_err(|e| format!("index diff: {}", e.message()))?;
            for delta in staged.deltas() {
                if let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) {
                    dirty.insert(path.to_owned());
                }
            }
        }

        let mut files_to_restore = Vec::new();
        let mut files_to_delete = Vec::new();
        let mut untracked_to_delete = Vec::new();
        let undo = program_backup(&target);
        for (i, delta) in diff.deltas().enumerate() {
            let relative = delta
                .new_file()
                .path()
                .or_else(|| delta.old_file().path())
                .ok_or("missing changed path")?;
            let path = relative.to_string_lossy().into_owned();
            let entry = head
                .get_path(relative)
                .ok()
                .filter(|entry| entry.kind() == Some(git2::ObjectType::Blob));
            let status = match delta.status() {
                git2::Delta::Deleted if undo && keep_on_undo(&index, &tree, relative) => continue,
                git2::Delta::Deleted
                    if entry.is_none() && index.get_path(relative, 0).is_none() =>
                {
                    untracked_to_delete.push(path);
                    continue;
                }
                git2::Delta::Deleted => {
                    files_to_delete.push(path.clone());
                    "D"
                }
                git2::Delta::Added => "A",
                git2::Delta::Modified => "M",
                _ => "U",
            };
            let from = delta.old_file();
            let disk = (!from.id().is_zero()).then(|| (from.id(), i32::from(from.mode())));
            if disk != entry.map(|e| (e.id(), e.filemode())) {
                dirty.insert(relative.to_owned());
            }
            let stats = crate::snapshot::DiffEngine::patch_stats(&diff, i, |_| {});
            let (additions, deletions) = stats.unwrap_or_default();
            files_to_restore.push(FileChange {
                path,
                old_path: None,
                status: status.into(),
                additions,
                deletions,
                line_stats_unavailable: stats.is_none(),
            });
        }

        let target_file_count = tree_file_count(&repo, &tree, &mut Default::default())
            .map_err(|e| format!("count target files: {}", e.message()))?;
        let files_unchanged =
            target_file_count.saturating_sub(files_to_restore.len() - files_to_delete.len());
        Ok(RestorePlan {
            no_changes: before.matches(&target),
            target_sha: target_sha.to_owned(),
            target_label: target
                .message()
                .unwrap_or_default()
                .lines()
                .next()
                .unwrap_or_default()
                .to_owned(),
            target_file_count,
            files_to_restore,
            files_to_delete,
            files_unchanged,
            untracked_to_delete,
            dirty_overwritten: dirty.len(),
            workspace_state: Some(before.state(&repo, target.id())?),
        })
    }
}
