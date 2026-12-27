mod backup;
mod checkout;
mod history;
pub(super) mod paths;
mod plan;
pub(crate) mod worktree;

use backup::{verified_empty_backup, BackupSnapshot};
use git2::{Oid, Repository, ResetType};
use history::{program_backup, SavedState};
use paths::keep_on_undo;
use std::path::{Path, PathBuf};

use super::types::RestoreResult;
use crate::git_operations::validate_git_ref;

const BACKUP_REF: &str = "refs/codepapr-backup-before-reset";

fn resolve_target_commit<'repo>(
    repo: &'repo Repository,
    target_sha: &str,
) -> Result<git2::Commit<'repo>, String> {
    validate_git_ref(target_sha, "targetSha")?;
    repo.revparse_single(target_sha)
        .map_err(|e| format!("无法解析引用 '{target_sha}': {}", e.message()))?
        .peel_to_commit()
        .map_err(|e| format!("'{target_sha}' 不是提交对象: {}", e.message()))
}

#[cfg(test)]
fn code_papr_git_path(workspace: &Path) -> PathBuf {
    workspace.join(".CodePapr/git")
}

pub struct RestoreEngine {
    workspace: PathBuf,
}

impl RestoreEngine {
    pub fn new(workspace: &Path) -> Self {
        Self {
            // Resolve a linked project root once, like the workspace Git lock.
            // Parents inside this root still require ordinary directories.
            workspace: dunce::canonicalize(workspace).unwrap_or_else(|_| workspace.to_path_buf()),
        }
    }

    fn begin(&self) -> Result<(Repository, std::fs::File), String> {
        super::shadow::open_for_update(&self.workspace)
    }

    #[cfg(test)]
    fn open(&self) -> Result<Repository, String> {
        // Tests also simulate a second client changing an already-open index.
        super::shadow::open(&self.workspace)
    }

    pub fn execute(&self, target_sha: &str) -> Result<RestoreResult, String> {
        self.execute_checked(target_sha, None)
    }

    pub fn execute_checked(
        &self,
        target_sha: &str,
        expected_workspace_state: Option<&str>,
    ) -> Result<RestoreResult, String> {
        let (repo, _lease) = self.begin()?;
        let target = resolve_target_commit(&repo, target_sha)?;
        self.apply(&repo, &target, target_sha, expected_workspace_state, false)
    }

    fn apply<'repo>(
        &self,
        repo: &'repo Repository,
        target: &git2::Commit<'repo>,
        requested: &str,
        expected_state: Option<&str>,
        undo: bool,
    ) -> Result<RestoreResult, String> {
        let tree = target
            .tree()
            .map_err(|e| format!("target tree: {}", e.message()))?;
        if tree.is_empty()
            && ((!undo && expected_state.is_none())
                || !verified_empty_backup(repo, target, requested))
        {
            return Err(
                "target checkpoint has an empty tree; refusing reset to prevent data loss".into(),
            );
        }

        let saved = SavedState::read(repo, target)?;
        let marked = program_backup(target);
        let backup = BackupSnapshot::capture(repo, &self.workspace).map_err(|e| {
            format!("failed to create backup snapshot: {e} (refusing reset without safety net)")
        })?;
        if undo && backup.previous != Some(target.id()) {
            return Err("备份引用在撤销期间发生变化，操作已中止".into());
        }
        backup.check_state(repo, target.id(), expected_state)?;
        if backup.matches(target) {
            // A repeated reset must not displace the last useful undo.
            return Ok(RestoreResult {
                ok: true,
                no_changes: true,
                files_restored: 0,
                files_deleted: 0,
                backup_ref: None,
                backup_sha: None,
                error: None,
            });
        }
        let diff = backup.changes_to(repo, &tree)?;
        let index = repo.index().map_err(|e| e.message().to_owned())?;
        let mut deleted = Vec::new();
        let mut written = Vec::new();
        for delta in diff.deltas() {
            let path = delta.new_file().path().ok_or("missing changed path")?;
            if delta.status() == git2::Delta::Deleted {
                if !(marked || undo) || !keep_on_undo(&index, &tree, path) {
                    deleted.push(path.to_owned());
                }
            } else {
                written.push(path.to_owned());
            }
        }

        let after_head = match &saved {
            Some(state) => state.head.id(),
            None if marked => backup.head.id(),
            None => target.id(),
        };
        let _publication = crate::workspace_fs::write::lock_file_publication(&self.workspace)?;
        let backup_oid = backup.publish(repo, "codepapr backup before reset", after_head)?;
        let result = (|| -> Result<(), String> {
            worktree::apply(
                repo,
                &self.workspace,
                &backup.tree,
                &tree,
                deleted.iter().map(PathBuf::as_path),
                written.iter().map(PathBuf::as_path),
            )?;
            // Only now update the shadow index and HEAD. A hard reset here
            // would rewrite files already restored or edited in the meantime.
            if let Some(state) = saved {
                state.restore(repo, &backup)
            } else if marked {
                // Older backups have no branch metadata. Leave HEAD alone.
                let mut index = backup.checked_index(repo)?;
                index.read_tree(&tree)
                    .and_then(|_| index.write())
                    .map_err(|e| format!("恢复暂存区失败：{e}"))
            } else {
                backup.checked_index(repo)?;
                repo.reset(target.as_object(), ResetType::Mixed, None)
                    .map_err(|e| format!("reset: {}", e.message()))
            }
        })();

        Ok(RestoreResult {
            ok: result.is_ok(),
            no_changes: false,
            files_restored: if result.is_ok() {
                deleted.len() + written.len()
            } else {
                0
            },
            files_deleted: if result.is_ok() { deleted.len() } else { 0 },
            backup_ref: Some(BACKUP_REF.to_string()),
            backup_sha: Some(backup_oid.to_string()),
            error: result
                .err()
                .map(|e| format!("SNAPSHOT_RESTORE_PARTIAL: {backup_oid}: {e}")),
        })
    }

    pub fn backup_current_state(&self) -> Result<String, String> {
        let (repo, _lease) = self.begin()?;
        let backup = BackupSnapshot::capture(&repo, &self.workspace)?;
        let oid = backup.publish(
            &repo,
            "codepapr backup before destructive op",
            backup.head.id(),
        )?;
        Ok(oid.to_string())
    }

    /// Only report an overwritten backup when a valid, explicit SHA no longer
    /// matches the shared reference. Callers must not retry other errors.
    pub fn undo(&self, expected_backup_sha: Option<&str>) -> Result<(), String> {
        self.undo_checked(expected_backup_sha, None)
    }

    pub fn undo_checked(
        &self,
        expected_backup_sha: Option<&str>,
        expected_workspace_state: Option<&str>,
    ) -> Result<(), String> {
        let (repo, _lease) = self.begin()?;
        let target_oid = repo
            .find_reference(BACKUP_REF)
            .map_err(|e| format!("backup ref {BACKUP_REF}: {}", e.message()))?
            .target()
            .ok_or("backup ref has no target")?;
        if let Some(expected) = expected_backup_sha {
            let expected = expected.trim();
            if expected.len() != target_oid.to_string().len() {
                return Err("非法的备份 SHA".into());
            }
            let expected_oid = Oid::from_str(expected).map_err(|_| "非法的备份 SHA")?;
            if target_oid != expected_oid {
                return Err("SNAPSHOT_BACKUP_CHANGED: 备份引用在重置之后已被其它操作覆盖，撤销已中止（避免恢复到错误状态）".into());
            }
        }

        let target = repo
            .find_commit(target_oid)
            .map_err(|e| format!("find backup commit: {}", e.message()))?;
        let result = self.apply(
            &repo,
            &target,
            expected_backup_sha.unwrap_or_default(),
            expected_workspace_state,
            true,
        )?;
        result.error.map_or(Ok(()), Err)
    }
}

#[cfg(test)]
mod preview_tests;

#[cfg(test)]
mod publication_tests;

#[cfg(test)]
mod history_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "codepapr-restore-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        path.push(unique);
        fs::create_dir_all(&path).unwrap();
        path
    }

    #[test]
    fn restore_keeps_ignored_files_when_target_changes_ignore_rules() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-ignore-change");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path(".gitignore"), "other/\n").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();
        fs::write(ws.file_path(".gitignore"), "local/\n").unwrap();
        fs::create_dir(ws.file_path("local")).unwrap();
        let ignored = ws.file_path("local/notes.txt");
        fs::write(&ignored, "private notes").unwrap();

        let restore = RestoreEngine::new(&ws.path);
        assert!(restore.plan(&checkpoint.sha).unwrap().untracked_to_delete.is_empty());
        let result = restore.execute(&checkpoint.sha).unwrap();
        assert_eq!(fs::read_to_string(&ignored).unwrap(), "private notes");
        restore.undo(result.backup_sha.as_deref()).unwrap();
        assert_eq!(fs::read_to_string(&ignored).unwrap(), "private notes");
    }

    #[test]
    fn undo_keeps_files_ignored_at_the_time_of_undo() {
        let ws = crate::test_helpers::TestWorkspace::new("undo-ignore-change");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path(".gitignore"), "local.log\n").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();
        fs::write(ws.file_path(".gitignore"), "other.log\n").unwrap();

        let restore = RestoreEngine::new(&ws.path);
        let result = restore.execute(&checkpoint.sha).unwrap();
        let ignored = ws.file_path("local.log");
        fs::write(&ignored, "new log").unwrap();
        restore.undo(result.backup_sha.as_deref()).unwrap();
        assert_eq!(fs::read_to_string(&ignored).unwrap(), "new log");
    }

    #[test]
    fn restore_deletes_exactly_the_backed_up_paths_even_if_newly_ignored() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-newly-ignored");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path(".gitignore"), "local.restore-fixture\n").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();
        fs::write(ws.file_path(".gitignore"), "other.restore-fixture\n").unwrap();
        fs::write(ws.file_path("local.restore-fixture"), "back me up").unwrap();
        let restore = RestoreEngine::new(&ws.path);
        assert_eq!(restore.plan(&checkpoint.sha).unwrap().untracked_to_delete, ["local.restore-fixture"]);
        let result = restore.execute(&checkpoint.sha).unwrap();
        assert!(!ws.file_path("local.restore-fixture").exists());
        restore.undo(result.backup_sha.as_deref()).unwrap();
        assert_eq!(fs::read(ws.file_path("local.restore-fixture")).unwrap(), b"back me up");
    }

    #[test]
    fn reset_never_deletes_a_tracked_file_excluded_from_the_backup() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-tracked-ignored");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("keep.txt"), "keep").unwrap();
        let target = engine.create("target").unwrap();
        fs::write(ws.file_path("local.txt"), "tracked").unwrap();
        engine.create("track local").unwrap();
        fs::write(ws.file_path(".gitignore"), "local.txt\n").unwrap();
        fs::write(ws.file_path("local.txt"), "only copy").unwrap();
        let restore = RestoreEngine::new(&ws.path);
        let result = restore.execute(&target.sha);
        assert!(result.is_err());
        assert_eq!(fs::read(ws.file_path("local.txt")).unwrap(), b"only copy");
    }

    #[test]
    fn nested_file_counts_agree_on_create_reuse_list_and_restore_preview() {
        let ws = crate::test_helpers::TestWorkspace::new("snapshot-nested-counts");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::create_dir_all(ws.file_path("src/nested")).unwrap();
        for file in ["src/a.txt", "src/nested/b.txt", "src/nested/c.txt"] {
            fs::write(ws.file_path(file), file).unwrap();
        }
        let first = engine.create("first").unwrap();
        let reused = engine.create("unchanged").unwrap();
        assert_eq!(first.file_count, 3);
        assert_eq!(reused.file_count, 3);
        fs::remove_file(ws.file_path("src/nested/b.txt")).unwrap();
        engine.create("delete").unwrap();
        let snapshots = engine.list(2);
        assert_eq!(snapshots[0].file_count, 2);
        assert_eq!(snapshots[1].file_count, 3);
        let plan = RestoreEngine::new(&ws.path).plan(&first.sha).unwrap();
        assert_eq!(plan.target_file_count, 3);
        assert_eq!(plan.files_unchanged, 2);
    }

    #[test]
    fn restore_refuses_to_overwrite_an_unbacked_ignored_file() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-ignored-collision");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("local.txt"), "template").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();
        fs::remove_file(ws.file_path("local.txt")).unwrap();
        fs::write(ws.file_path(".gitignore"), "local.txt\n").unwrap();
        engine.create("ignore local").unwrap();
        fs::write(ws.file_path("local.txt"), "only copy").unwrap();
        let restore = RestoreEngine::new(&ws.path);
        assert!(restore.execute(&checkpoint.sha).is_err());
        assert_eq!(fs::read(ws.file_path("local.txt")).unwrap(), b"only copy");
    }

    #[test]
    fn reset_to_clean_head_leaves_the_backup_alone() {
        let workspace = temp_workspace("clean-head");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("tracked.txt"), "initial\n").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();
        let restore = RestoreEngine::new(&workspace);

        let result = restore.execute(&checkpoint.sha).unwrap();
        assert_eq!(result.files_restored, 0);
        assert!(result.no_changes);
        assert!(result.backup_ref.is_none() && result.backup_sha.is_none());
        assert!(restore.open().unwrap().find_reference(BACKUP_REF).is_err());
        assert_eq!(fs::read_to_string(workspace.join("tracked.txt")).unwrap(), "initial\n");

        // The same target still requires a full backup when there are newer files.
        fs::write(workspace.join("new.txt"), "not in checkpoint\n").unwrap();
        let result = restore.execute(&checkpoint.sha).unwrap();
        assert_ne!(result.backup_sha.as_deref(), Some(checkpoint.sha.as_str()));
        assert!(!workspace.join("new.txt").exists());
        restore.undo(result.backup_sha.as_deref()).unwrap();
        assert!(workspace.join("new.txt").exists());
        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn reset_counts_one_unsnapshotted_change_and_keeps_unchanged_files() {
        let workspace = temp_workspace("single-change");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        let changed = workspace.join("changed.txt");
        let unchanged = workspace.join("unchanged.bin");
        fs::write(&changed, b"original").unwrap();
        fs::write(&unchanged, b"unchanged bytes").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();
        let unchanged_mtime = fs::metadata(&unchanged).unwrap().modified().unwrap();
        fs::write(&changed, b"modified locally").unwrap();
        let restore = RestoreEngine::new(&workspace);

        let result = restore.execute(&checkpoint.sha).unwrap();
        assert_eq!(result.files_restored, 1);
        assert_eq!(result.files_deleted, 0);
        assert_eq!(fs::read(&changed).unwrap(), b"original");
        assert_eq!(fs::metadata(&unchanged).unwrap().modified().unwrap(), unchanged_mtime);
        restore.undo(result.backup_sha.as_deref()).unwrap();
        assert_eq!(fs::read(&changed).unwrap(), b"modified locally");
        assert_eq!(fs::metadata(&unchanged).unwrap().modified().unwrap(), unchanged_mtime);
        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn undo_preserves_disk_edits_and_deletions_made_after_staging() {
        let workspace = temp_workspace("staged-and-disk-changes");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        let edited = workspace.join("edited.txt");
        let removed = workspace.join("removed.txt");
        fs::write(&edited, b"checkpoint version").unwrap();
        fs::write(&removed, b"tracked content").unwrap();
        let checkpoint = engine.create("checkpoint").unwrap();

        fs::write(&edited, b"staged version").unwrap();
        {
            let repo = Repository::open(code_papr_git_path(&workspace)).unwrap();
            let mut index = repo.index().unwrap();
            index.add_path(Path::new("edited.txt")).unwrap();
            index.write().unwrap();
        }
        fs::write(&edited, b"later uncommitted disk version").unwrap();
        fs::remove_file(&removed).unwrap();

        let restore = RestoreEngine::new(&workspace);
        let result = restore.execute(&checkpoint.sha).unwrap();
        assert_eq!(result.files_restored, 2);
        assert_eq!(result.files_deleted, 0);
        assert_eq!(fs::read(&edited).unwrap(), b"checkpoint version");
        assert_eq!(fs::read(&removed).unwrap(), b"tracked content");

        restore.undo(result.backup_sha.as_deref()).unwrap();
        assert_eq!(fs::read(&edited).unwrap(), b"later uncommitted disk version");
        assert!(!removed.exists());
        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn test_undo_recovers_changes_made_after_last_snapshot() {
        let workspace = temp_workspace("post-snapshot-changes");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("tracked.txt"), "v1\n").unwrap();
        let cp = engine.create("baseline").expect("baseline snapshot");

        // 最后一次快照之后：修改已跟踪文件 + 新增文件（都未快照）
        fs::write(workspace.join("tracked.txt"), "v2-unsnapshotted\n").unwrap();
        fs::write(workspace.join("brand-new.txt"), "new-unsnapshotted\n").unwrap();

        let restore = RestoreEngine::new(&workspace);
        let exec = restore.execute(&cp.sha).expect("restore should succeed");
        assert!(exec.ok);
        assert_eq!(exec.files_restored, 2);
        assert_eq!(exec.files_deleted, 1);
        assert_eq!(fs::read_to_string(workspace.join("tracked.txt")).unwrap(), "v1\n");
        assert!(!workspace.join("brand-new.txt").exists());

        // undo 必须找回"最后一次快照之后"的改动（旧实现备份仅指向 HEAD 快照，会永久丢失）
        restore.undo(None).expect("undo should succeed");
        assert_eq!(
            fs::read_to_string(workspace.join("tracked.txt")).unwrap(),
            "v2-unsnapshotted\n",
            "post-snapshot modification must survive undo"
        );
        assert!(
            workspace.join("brand-new.txt").exists(),
            "post-snapshot new file must survive undo"
        );

        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn test_undo_refuses_empty_tree_backup() {
        let workspace = temp_workspace("empty-tree-undo");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure(); // 创建空 tree 的 baseline 提交

        fs::write(workspace.join("file.txt"), "content\n").unwrap();
        let cp = engine.create("with-file").expect("snapshot with file");

        let restore = RestoreEngine::new(&workspace);
        // 人为把 BACKUP_REF 指向空 baseline（模拟 force checkout 到空分支后的旧备份语义）
        let repo = Repository::open(code_papr_git_path(&workspace)).unwrap();
        let mut revwalk = repo.revwalk().unwrap();
        revwalk.push_head().unwrap();
        let baseline = revwalk
            .map(|o| o.unwrap())
            .last()
            .expect("should have baseline commit");
        repo.reference(BACKUP_REF, baseline, true, "test").unwrap();

        // 先正常 restore 一次（会重建备份），再强制把备份指回空 baseline 验证 undo 拒绝
        restore.execute(&cp.sha).expect("restore should succeed");
        repo.reference(BACKUP_REF, baseline, true, "test").unwrap();
        drop(repo);

        let err = restore.undo(None).expect_err("undo must refuse empty-tree backup");
        assert!(err.contains("empty tree"), "unexpected error: {err}");
        assert!(
            workspace.join("file.txt").exists(),
            "workspace must be untouched after refused undo"
        );

        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归：BACKUP_REF 是所有破坏性操作共用的单一引用。重置之后若又发生
    /// 其它破坏性操作（备份被覆盖），带期望 SHA 的 undo 必须拒绝执行，
    /// 否则会静默恢复到错误状态。
    #[test]
    fn test_undo_refuses_when_backup_ref_was_overwritten() {
        let workspace = temp_workspace("backup-overwritten");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("file.txt"), "v1\n").unwrap();
        let cp1 = engine.create("cp1").expect("cp1");
        fs::write(workspace.join("file.txt"), "v2\n").unwrap();
        let cp2 = engine.create("cp2").expect("cp2");

        let restore = RestoreEngine::new(&workspace);
        let exec = restore.execute(&cp1.sha).expect("restore should succeed");
        let original_backup = exec.backup_sha.expect("execute must report backup sha");

        // 又一次破坏性操作覆盖了 BACKUP_REF
        restore.execute(&cp2.sha).expect("second restore should succeed");

        let err = restore
            .undo(Some(&original_backup))
            .expect_err("undo must refuse when backup ref was overwritten");
        assert!(err.contains("覆盖"), "unexpected error: {err}");
        assert_eq!(
            fs::read_to_string(workspace.join("file.txt")).unwrap(),
            "v2\n",
            "workspace must be untouched after refused undo"
        );

        // 不传期望 SHA 时保持旧语义（agent 工具依赖此行为）
        restore.undo(None).expect("unchecked undo should still work");

        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归：execute 返回的 backup_sha 必须与 BACKUP_REF 实际指向一致，
    /// 传入该 SHA 的 undo 必须成功。
    #[test]
    fn test_undo_with_matching_expected_sha_succeeds() {
        let workspace = temp_workspace("backup-matching");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("file.txt"), "v1\n").unwrap();
        let cp = engine.create("cp").expect("cp");
        fs::write(workspace.join("file.txt"), "v2\n").unwrap();

        let restore = RestoreEngine::new(&workspace);
        let exec = restore.execute(&cp.sha).expect("restore should succeed");
        let backup = exec.backup_sha.expect("execute must report backup sha");

        restore
            .undo(Some(&backup))
            .expect("undo with matching sha should succeed");
        assert_eq!(
            fs::read_to_string(workspace.join("file.txt")).unwrap(),
            "v2\n",
            "undo must restore the pre-reset worktree state"
        );

        fs::remove_dir_all(&workspace).ok();
    }
}
