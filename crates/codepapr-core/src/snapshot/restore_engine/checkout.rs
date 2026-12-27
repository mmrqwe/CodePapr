//! Git sidebar discard. The preview, backup and checkout use the same
//! literal paths, including entries that exist only in the staging area.
use super::{paths::check_unbacked, resolve_target_commit, BackupSnapshot, RestoreEngine};
use crate::snapshot::{GitOperationResult, GitRestoreFilesPlan};
use git2::{ObjectType, Repository, Tree};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashSet};
use std::path::{Path, PathBuf};

struct Checkout<'repo> {
    target: Tree<'repo>,
    backup: BackupSnapshot<'repo>,
    plan: GitRestoreFilesPlan,
}

fn selected_paths(specs: &[String]) -> Result<HashSet<PathBuf>, String> {
    crate::git_operations::validate_pathspecs(specs)?;
    specs
        .iter()
        .map(|spec| crate::git_operations::literal_path(spec))
        .collect()
}

fn ancestor_in(path: &Path, files: &HashSet<PathBuf>) -> bool {
    path.ancestors()
        .skip(1)
        .any(|parent| files.contains(parent))
}

impl RestoreEngine {
    pub(crate) fn plan_files(
        &self,
        specs: &[String],
        source: &str,
        include_untracked: bool,
    ) -> Result<GitRestoreFilesPlan, String> {
        let (repo, _lease) = self.begin()?;
        let checkout = self.prepare_files(&repo, specs, source, include_untracked, None)?;
        Ok(checkout.plan)
    }

    pub(crate) fn checkout_files(
        &self,
        specs: &[String],
        source: &str,
        include_untracked: bool,
        expected_state: Option<&str>,
    ) -> Result<GitOperationResult, String> {
        let (repo, _lease) = self.begin()?;
        let checkout =
            self.prepare_files(&repo, specs, source, include_untracked, expected_state)?;
        let count = checkout.plan.files_to_restore.len() + checkout.plan.files_to_delete.len();
        if count == 0 {
            return Ok(GitOperationResult {
                ok: true,
                action: "restore".into(),
                message: "没有需要恢复的改动。".into(),
                backup_ref: None,
            });
        }
        let _publication = crate::workspace_fs::write::lock_file_publication(&self.workspace)?;
        let oid = checkout.backup.publish(
            &repo,
            "codepapr backup before file restore",
            checkout.backup.head.id(),
        )?;
        let result = checkout.apply(&repo, &self.workspace);
        Ok(GitOperationResult {
            ok: result.is_ok(),
            action: "restore".into(),
            message: match result {
                Ok(()) => format!("已从 {source} 恢复 {count} 个路径（改动已备份，可撤销恢复）"),
                Err(error) => format!("恢复失败，改动已备份：{error}"),
            },
            backup_ref: Some(oid.to_string()),
        })
    }

    fn prepare_files<'repo>(
        &self,
        repo: &'repo Repository,
        specs: &[String],
        source: &str,
        include_untracked: bool,
        expected_state: Option<&str>,
    ) -> Result<Checkout<'repo>, String> {
        let mut selected = selected_paths(specs)?;
        let commit = resolve_target_commit(repo, source)?;
        let target = commit.tree().map_err(|e| e.message().to_owned())?;
        let backup = BackupSnapshot::capture(repo, &self.workspace)?;
        let mut hash = Sha256::new();
        hash.update(backup.state(repo, commit.id())?);
        hash.update(
            serde_json::to_vec(&(source, specs, include_untracked)).map_err(|e| e.to_string())?,
        );
        let workspace_state = hex::encode(hash.finalize());
        if expected_state.is_some_and(|expected| expected != workspace_state) {
            return Err(
                "SNAPSHOT_WORKSPACE_CHANGED: 工作区或恢复目标已变动，请重新预览后重试".into(),
            );
        }
        let index = repo
            .find_tree(backup.index_oid)
            .map_err(|e| e.message().to_owned())?;
        for (disk, indexed) in &backup.aliases {
            if disk
                .ancestors()
                .chain(indexed.ancestors())
                .any(|p| selected.contains(p))
            {
                selected.insert(disk.clone());
                selected.insert(indexed.clone());
            }
        }
        for path in &selected {
            if [&backup.tree, &index, &target]
                .iter()
                .all(|tree| tree.get_path(path).is_err())
            {
                return Err(format!("找不到可恢复的路径: {}", path.display()));
            }
        }

        // Do not pass the selection to Git's pattern parser. Even a valid
        // filename such as "[a].txt" could otherwise select another file.
        let mut restore = HashSet::new();
        let mut delete = BTreeSet::new();
        let mut keep = HashSet::new();
        for before in [&backup.tree, &index] {
            if before.id() == target.id() {
                continue;
            }
            let diff = repo
                .diff_tree_to_tree(Some(before), Some(&target), None)
                .map_err(|e| format!("restore diff: {}", e.message()))?;
            for delta in diff.deltas() {
                let path = delta
                    .new_file()
                    .path()
                    .or_else(|| delta.old_file().path())
                    .ok_or("无法读取 Git 文件路径")?;
                let matches = selected.is_empty() || path.ancestors().any(|p| selected.contains(p));
                if delta.status() == git2::Delta::Deleted {
                    let tracked = index
                        .get_path(path)
                        .is_ok_and(|e| e.kind() == Some(ObjectType::Blob));
                    if matches
                        && (include_untracked || tracked || backup.aliases.contains_key(path))
                    {
                        delete.insert(path.to_owned());
                    } else {
                        keep.insert(path.to_owned());
                    }
                } else if matches {
                    restore.insert(path.to_owned());
                }
            }
        }
        // Restoring a/b can physically replace a, and restoring a can remove
        // a whole subtree. Never let Git discard a path outside the preview.
        if keep.iter().any(|p| ancestor_in(p, &restore))
            || restore.iter().any(|p| ancestor_in(p, &keep))
        {
            return Err("恢复会同时覆盖未选择的文件，请检查同名文件和目录".into());
        }
        let validate = |path: PathBuf, write: bool| {
            let mode = if write {
                Some(
                    target
                        .get_path(&path)
                        .map_err(|e| e.to_string())?
                        .filemode(),
                )
            } else {
                None
            };
            super::worktree::validate(&path, mode)?;
            check_unbacked(&self.workspace, &backup.tree, &path)?;
            path.into_os_string()
                .into_string()
                .map_err(|_| "无法预览非 UTF-8 文件名".to_owned())
        };
        let mut files_to_restore = restore
            .into_iter()
            .map(|p| validate(p, true))
            .collect::<Result<Vec<_>, _>>()?;
        files_to_restore.sort_unstable();
        let plan = GitRestoreFilesPlan {
            workspace_state,
            files_to_restore,
            files_to_delete: delete
                .into_iter()
                .map(|p| validate(p, false))
                .collect::<Result<_, _>>()?,
        };
        crate::git_operations::validate_pathspecs(&plan.files_to_restore)?;
        crate::git_operations::validate_pathspecs(&plan.files_to_delete)?;
        Ok(Checkout {
            target,
            backup,
            plan,
        })
    }
}

impl Checkout<'_> {
    fn apply(&self, repo: &Repository, workspace: &Path) -> Result<(), String> {
        let files = &self.plan.files_to_restore;
        super::worktree::apply(
            repo,
            workspace,
            &self.backup.tree,
            &self.target,
            self.plan.files_to_delete.iter().map(Path::new),
            files.iter().map(Path::new),
        )?;
        let mut index = self.backup.checked_index(repo)?;
        for name in &self.plan.files_to_delete {
            let path = Path::new(name);
            if index.get_path(path, 0).is_some() {
                index
                    .remove_path(path)
                    .map_err(|e| e.message().to_owned())?;
            }
        }
        if !files.is_empty() {
            for name in files {
                let path = Path::new(name);
                let expected = self
                    .target
                    .get_path(path)
                    .map_err(|e| e.message().to_owned())?;
                index
                    .add_path(path)
                    .map_err(|e| format!("恢复 {name} 失败：{}", e.message()))?;
                let mut entry = index
                    .get_path(path, 0)
                    .ok_or_else(|| format!("暂存区找不到已恢复的文件：{name}"))?;
                if entry.id != expected.id() {
                    return Err(format!("未能恢复 {name} 的原始内容"));
                }
                // core.filemode=false keeps the previous mode on add_path
                // (notably on Windows). Restore the selected Git mode too.
                if entry.mode != expected.filemode() as u32 {
                    entry.mode = expected.filemode() as u32;
                    index.add(&entry).map_err(|e| e.message().to_owned())?;
                }
            }
        }
        index
            .write()
            .map_err(|e| format!("恢复暂存区失败：{}", e.message()))
    }
}
