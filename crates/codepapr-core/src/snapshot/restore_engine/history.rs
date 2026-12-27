//! New backups keep the original commit and an index commit as their two
//! parents. As with a Git stash, these commits never go on the branch.
use git2::{Commit, Oid, Repository, ResetType, Tree};

use super::backup::BackupSnapshot;

const BACKUP_MESSAGE: &str = "codepapr:backup-before-reset";
const INDEX_PREFIX: &str = "codepapr:backup-index-v1\n";
const INVALID_BACKUP: &str = "无法验证回退备份的原始分支与暂存区，已中止";
const BRANCH_CHANGED: &str = "SNAPSHOT_BRANCH_CHANGED: 当前分支与备份源分支不一致，已中止文件恢复";
const HISTORY_CHANGED: &str =
    "SNAPSHOT_HISTORY_CHANGED: 回退后出现新的提交，已中止文件恢复以保留当前历史";

pub(super) fn program_backup(commit: &Commit<'_>) -> bool {
    matches!(commit.parent_count(), 1 | 2) && commit.message().ok() == Some(BACKUP_MESSAGE)
}

pub(super) fn create_backup(
    repo: &Repository,
    snapshot: &BackupSnapshot<'_>,
    after_head: Oid,
) -> Result<Oid, String> {
    let signature = crate::git_operations::ensure_signature(repo)?;
    let index = repo
        .find_tree(snapshot.index_oid)
        .map_err(|e| e.message().to_owned())?;
    let metadata = format!(
        "{INDEX_PREFIX}{} {after_head}",
        hex::encode(&snapshot.branch)
    );
    let index_id = repo
        .commit(
            None,
            &signature,
            &signature,
            &metadata,
            &index,
            &[&snapshot.head],
        )
        .map_err(|e| format!("backup index commit: {}", e.message()))?;
    let index_commit = repo
        .find_commit(index_id)
        .map_err(|e| e.message().to_owned())?;
    repo.commit(
        None,
        &signature,
        &signature,
        BACKUP_MESSAGE,
        &snapshot.tree,
        &[&snapshot.head, &index_commit],
    )
    .map_err(|e| format!("backup commit: {}", e.message()))
}

pub(super) struct SavedState<'repo> {
    pub(super) head: Commit<'repo>,
    index: Tree<'repo>,
}

impl<'repo> SavedState<'repo> {
    pub(super) fn read(
        repo: &'repo Repository,
        target: &Commit<'repo>,
    ) -> Result<Option<Self>, String> {
        if target
            .message()
            .is_ok_and(|message| message.starts_with(INDEX_PREFIX))
        {
            return Err("不能直接回退到内部暂存区备份".into());
        }
        if !program_backup(target) || target.parent_count() != 2 {
            return Ok(None);
        }
        let head = target.parent(0).map_err(|_| INVALID_BACKUP)?;
        let staged = target.parent(1).map_err(|_| INVALID_BACKUP)?;
        if staged.parent_count() != 1 || staged.parent_id(0).ok() != Some(head.id()) {
            return Err(INVALID_BACKUP.into());
        }
        let (source, after) = staged
            .message()
            .ok()
            .and_then(|message| message.strip_prefix(INDEX_PREFIX))
            .and_then(|value| value.split_once(' '))
            .ok_or(INVALID_BACKUP)?;
        let after = Oid::from_str(after).map_err(|_| INVALID_BACKUP)?;
        let current = repo.head().map_err(|_| HISTORY_CHANGED)?;
        if hex::encode(current.name_bytes()) != source {
            return Err(BRANCH_CHANGED.into());
        }
        let current = current.target().ok_or(HISTORY_CHANGED)?;
        // An earlier checkpoint in the same history is safe: restoring the
        // original tip leaves that entire prefix reachable. Never discard a
        // new commit or move a different branch for an old chat.
        if current != after
            && current != head.id()
            && !repo
                .graph_descendant_of(head.id(), current)
                .unwrap_or(false)
        {
            return Err(HISTORY_CHANGED.into());
        }
        let index = staged.tree().map_err(|_| INVALID_BACKUP)?;
        Ok(Some(Self { head, index }))
    }

    pub(super) fn restore(
        &self,
        repo: &Repository,
        before: &BackupSnapshot<'_>,
    ) -> Result<(), String> {
        let mut index = before.checked_index(repo)?;
        index
            .read_tree(&self.index)
            .and_then(|_| index.write())
            .map_err(|e| format!("恢复暂存区失败：{}", e.message()))?;
        if self.head.id() != before.head.id() {
            repo.reset(self.head.as_object(), ResetType::Soft, None)
                .map_err(|e| format!("恢复原始快照位置失败：{}", e.message()))?;
        }
        Ok(())
    }
}

impl BackupSnapshot<'_> {
    pub(super) fn check_head(&self, repo: &Repository) -> Result<(), String> {
        let current = repo.head().map_err(|_| HISTORY_CHANGED)?;
        if current.name_bytes() != self.branch {
            return Err(BRANCH_CHANGED.into());
        }
        if current.target() != Some(self.head.id()) {
            return Err(HISTORY_CHANGED.into());
        }
        Ok(())
    }
}
