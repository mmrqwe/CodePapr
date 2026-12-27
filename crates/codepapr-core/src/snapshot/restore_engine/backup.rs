//! Build the same in-memory index for preview, rollback and undo. Only publish
//! a backup commit after checking that the requested operation is still valid.
use super::history::{create_backup, program_backup};
use super::paths::check_unbacked;
use super::BACKUP_REF;
use crate::snapshot::disk_files::DiskFiles;
use crate::snapshot::ignore_resolver::{git_relative_path, IgnoreResolver};
use git2::{Commit, Diff, DiffOptions, Index, Oid, Repository, Tree};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

fn empty_marker(id: Oid) -> String {
    format!("refs/codepapr-empty-backups/{id}")
}

pub(super) struct BackupSnapshot<'repo> {
    pub(super) head: Commit<'repo>,
    pub(super) branch: Vec<u8>,
    pub(super) tree: Tree<'repo>,
    pub(super) index_oid: Oid,
    pub(super) previous: Option<Oid>,
    /// Disk path -> index spelling for a case-only rename on an insensitive volume.
    pub(super) aliases: HashMap<PathBuf, PathBuf>,
}

pub(super) fn verified_empty_backup(
    repo: &Repository,
    commit: &Commit<'_>,
    requested: &str,
) -> bool {
    requested.eq_ignore_ascii_case(&commit.id().to_string())
        && program_backup(commit)
        && repo.refname_to_id(&empty_marker(commit.id())).ok() == Some(commit.id())
}

impl<'repo> BackupSnapshot<'repo> {
    pub(super) fn capture(repo: &'repo Repository, workspace: &Path) -> Result<Self, String> {
        let previous = match repo.find_reference(BACKUP_REF) {
            Ok(reference) => Some(reference.target().ok_or("backup ref has no target")?),
            Err(e) if e.code() == git2::ErrorCode::NotFound => None,
            Err(e) => return Err(format!("backup ref: {}", e.message())),
        };
        let reference = repo.head().map_err(|e| format!("HEAD: {}", e.message()))?;
        let branch = reference.name_bytes().to_owned();
        let head = reference
            .peel_to_commit()
            .map_err(|e| format!("HEAD: {}", e.message()))?;
        let files = IgnoreResolver::new(workspace).collect_files_for_backup()?;
        if repo.path().join("index.lock").exists() {
            return Err("index is locked".to_string());
        }
        let mut index = repo
            .index()
            .map_err(|e| format!("index: {}", e.message()))?;
        let index_oid = index
            .write_tree_to(repo)
            .map_err(|e| format!("index tree: {}", e.message()))?;
        let disk = DiskFiles::new(workspace, repo)?;
        let mut unchanged = files.len() == index.len();

        // Reuse the cached blobs for unchanged tracked files. The walker also finds
        // new files hidden by the shadow Git repo's exclude rules.
        let mut backup_index =
            Index::new().map_err(|e| format!("backup index: {}", e.message()))?;
        let mut aliases = HashMap::new();
        let collect = (|| -> Result<(), String> {
            for file in &files {
                let path = git_relative_path(file);
                let name = path.as_os_str().as_encoded_bytes();
                let cached = index.get_path(&path, 0);
                // Git can report Main.ts as modified while the walker sees
                // main.ts. Neither Git's cached blob nor its spelling is current.
                let exact = cached.as_ref().is_some_and(|entry| entry.path == name);
                if let Some(ref entry) = cached {
                    if !exact {
                        let indexed = PathBuf::from(
                            std::str::from_utf8(&entry.path).map_err(|e| e.to_string())?,
                        );
                        let actual = dunce::canonicalize(workspace.join(&path))
                            .map_err(|e| e.to_string())?;
                        if dunce::canonicalize(workspace.join(&indexed)).ok().as_ref()
                            == Some(&actual)
                        {
                            aliases.insert(path.clone(), indexed);
                        }
                    }
                }
                let entry = if cached
                    .as_ref()
                    .is_some_and(|entry| disk.matches(&path, entry))
                {
                    cached
                } else {
                    unchanged = false;
                    // add_path applies the same filters and modes as a normal snapshot.
                    index.add_path(&path).map_err(|e| {
                        format!("备份快照不完整：{}：{}", file.display(), e.message())
                    })?;
                    index.get_path(&path, 0)
                };
                let mut entry =
                    entry.ok_or_else(|| format!("备份快照不完整：找不到 {}", file.display()))?;
                if entry.path != name {
                    entry.path = name.to_vec();
                }
                backup_index.add(&entry).map_err(|e| {
                    format!("backup index entry {}: {}", file.display(), e.message())
                })?;
            }
            Ok(())
        })();
        // Discard backup-only paths from libgit2's cached index without writing them
        // to disk. The next checkout must still see those paths as untracked.
        let reload = index.read(true);
        collect?;
        reload.map_err(|e| format!("reload index: {}", e.message()))?;

        let tree_oid = if unchanged {
            index_oid
        } else {
            backup_index
                .write_tree_to(repo)
                .map_err(|e| format!("write_tree: {}", e.message()))?
        };

        let tree = repo
            .find_tree(tree_oid)
            .map_err(|e| format!("backup tree: {}", e.message()))?;
        Ok(Self {
            head,
            branch,
            tree,
            index_oid,
            previous,
            aliases,
        })
    }

    // A commit includes a timestamp. Use the tree ID so an unchanged workspace
    // still matches a preview that was opened several seconds earlier.
    pub(super) fn state(&self, repo: &Repository, target: Oid) -> Result<String, String> {
        let mut hash = Sha256::new();
        hash.update(repo.path().as_os_str().as_encoded_bytes());
        hash.update([0]);
        self.check_head(repo)?;
        hash.update(&self.branch);
        for id in [
            target,
            self.head.id(),
            self.index_oid,
            self.tree.id(),
            self.previous.unwrap_or(Oid::ZERO_SHA1),
        ] {
            hash.update(id.as_bytes());
        }
        Ok(hex::encode(hash.finalize()))
    }

    pub(super) fn check_state(
        &self,
        repo: &Repository,
        target: Oid,
        expected: Option<&str>,
    ) -> Result<(), String> {
        if let Some(expected) = expected {
            if expected != self.state(repo, target)? {
                return Err(
                    "SNAPSHOT_WORKSPACE_CHANGED: 工作区或回退目标已变动，请重新预览后重试".into(),
                );
            }
        }
        Ok(())
    }

    pub(super) fn changes_to(
        &self,
        repo: &'repo Repository,
        target: &Tree<'_>,
    ) -> Result<Diff<'repo>, String> {
        // Keep both exact spellings of a case-only rename. On a case-insensitive
        // volume removing the old spelling must precede creating the new one.
        let mut opts = DiffOptions::new();
        opts.ignore_case(false);
        let workspace = repo.workdir().ok_or("missing workdir")?;
        // Refuse to drop tracked, locally ignored files from the safety net.
        let tracked = repo
            .diff_tree_to_index(Some(&self.tree), None, Some(&mut opts))
            .map_err(|e| format!("backup index diff: {}", e.message()))?;
        let diff = repo
            .diff_tree_to_tree(Some(&self.tree), Some(target), Some(&mut opts))
            .map_err(|e| format!("restore diff: {}", e.message()))?;
        for delta in diff.deltas() {
            let file = delta.new_file();
            let mode = (delta.status() != git2::Delta::Deleted).then_some(i32::from(file.mode()));
            super::worktree::validate(file.path().ok_or("missing changed path")?, mode)?;
        }
        for delta in tracked.deltas().chain(diff.deltas()) {
            if delta.status() == git2::Delta::Added {
                let path = delta.new_file().path().ok_or("missing added path")?;
                check_unbacked(workspace, &self.tree, path)?;
            }
        }
        Ok(diff)
    }

    pub(super) fn matches(&self, target: &Commit<'_>) -> bool {
        !program_backup(target)
            && self.head.id() == target.id()
            && self.index_oid == target.tree_id()
            && self.tree.id() == target.tree_id()
    }

    pub(super) fn checked_index(&self, repo: &Repository) -> Result<Index, String> {
        self.check_head(repo)?;
        let mut index = repo.index().map_err(|e| e.to_string())?;
        index.read(true).map_err(|e| e.to_string())?;
        if index.write_tree_to(repo).map_err(|e| e.to_string())? != self.index_oid {
            return Err("SNAPSHOT_WORKSPACE_CHANGED: 暂存区在恢复期间发生变化，已保留".into());
        }
        Ok(index)
    }

    pub(super) fn publish(
        &self,
        repo: &Repository,
        reason: &str,
        after_head: Oid,
    ) -> Result<Oid, String> {
        self.check_head(repo)?;
        let oid = create_backup(repo, self, after_head)?;
        if self.tree.is_empty() {
            // An empty working directory is a real state. Never confuse its
            // backup with an arbitrary empty checkpoint or baseline commit.
            repo.reference(&empty_marker(oid), oid, true, reason)
                .map_err(|e| format!("empty backup marker: {}", e.message()))?;
        }
        match self.previous {
            Some(previous) => repo.reference_matching(BACKUP_REF, oid, true, previous, reason),
            None => repo.reference(BACKUP_REF, oid, false, reason),
        }
        .map_err(|e| format!("failed to update backup ref: {}", e.message()))?;
        Ok(oid)
    }
}
