use std::path::{Path, PathBuf};
use git2::{Repository, Oid, DiffOptions};
use super::types::{FileDiff, CommitChangedFiles, FileChange};
use crate::git_operations::validate_git_ref;

#[cfg(test)]
fn code_papr_git_path(workspace: &Path) -> PathBuf {
    workspace.join(".CodePapr/git")
}

const WORKTREE_REF: &str = "WORKTREE";

fn delta_status(delta: &git2::DiffDelta) -> &'static str {
    match delta.status() {
        git2::Delta::Added | git2::Delta::Untracked => "A",
        git2::Delta::Deleted => "D",
        git2::Delta::Modified | git2::Delta::Typechange => "M",
        git2::Delta::Renamed => "R",
        git2::Delta::Copied => "C",
        _ => "U",
    }
}

fn resolve_commit_oid(repo: &Repository, spec: &str) -> Result<Oid, String> {
    repo.revparse_single(spec)
        .map_err(|e| format!("resolve '{spec}': {}", e.message()))?
        .peel_to_commit()
        .map_err(|e| format!("'{spec}' 不是提交对象: {}", e.message()))
        .map(|c| c.id())
}

fn file_diffs_from_diff(diff: &git2::Diff<'_>) -> Vec<FileDiff> {
    let mut files = Vec::with_capacity(diff.deltas().len());
    for (i, delta) in diff.deltas().enumerate() {
        let status = delta_status(&delta).to_string();
        let path = delta.new_file().path()
            .or_else(|| delta.old_file().path())
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_default();
        let old_path = if delta.status() == git2::Delta::Renamed {
            delta.old_file().path().map(|p| p.to_string_lossy().to_string())
        } else {
            None
        };

        // WORKTREE comparisons enumerate untracked files without loading their contents.
        let stats = if delta.status() == git2::Delta::Untracked {
            None
        } else {
            DiffEngine::patch_stats(diff, i, |_| {})
        };
        let (additions, deletions) = stats.unwrap_or_default();

        files.push(FileDiff {
            path,
            old_path,
            status,
            additions,
            deletions,
            line_stats_unavailable: stats.is_none(),
            patch: None,
        });
    }
    files
}

pub struct DiffEngine {
    workspace: PathBuf,
}

impl DiffEngine {
    /// A binary delta has no text lines. A failed patch is unknown, not zero.
    pub(crate) fn patch_stats(
        diff: &git2::Diff<'_>,
        index: usize,
        visit: impl FnOnce(&mut git2::Patch<'_>),
    ) -> Option<(usize, usize)> {
        let Some(mut patch) = git2::Patch::from_diff(diff, index).ok()? else {
            return Some((0, 0));
        };
        let counts = patch.line_stats();
        visit(&mut patch);
        counts.ok().map(|(_, added, removed)| (added, removed))
    }

    pub fn new(workspace: &Path) -> Self {
        Self { workspace: workspace.to_path_buf() }
    }

    pub fn changed_files(&self, sha: &str) -> Result<CommitChangedFiles, String> {
        validate_git_ref(sha, "sha")?;

        let repo = super::shadow::open(&self.workspace)?;

        let oid = Oid::from_str(sha)
            .map_err(|e| format!("parse sha: {}", e.message()))?;
        let commit = repo.find_commit(oid)
            .map_err(|e| format!("find commit: {}", e.message()))?;
        let tree = commit.tree()
            .map_err(|e| format!("commit tree: {}", e.message()))?;

        let parent_tree = if commit.parent_count() == 0 {
            None
        } else {
            Some(commit.parent(0).and_then(|parent| parent.tree())
                .map_err(|e| format!("parent tree: {}", e.message()))?)
        };
        let mut diff = repo.diff_tree_to_tree(parent_tree.as_ref(), Some(&tree), None)
            .map_err(|e| format!("diff: {}", e.message()))?;
        let _ = diff.find_similar(None);

        let files: Vec<_> = file_diffs_from_diff(&diff).into_iter().map(|f| FileChange {
            path: f.path,
            old_path: f.old_path,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
            line_stats_unavailable: f.line_stats_unavailable,
        }).collect();
        Ok(CommitChangedFiles {
            sha: sha.to_string(),
            parent_sha: commit.parent_id(0).ok().map(|oid| oid.to_string()),
            total_additions: files.iter().map(|f| f.additions).sum(),
            total_deletions: files.iter().map(|f| f.deletions).sum(),
            files,
        })
    }

    /// 对比两个引用之间的文件改动。
    ///
    /// `from_sha` / `to_sha` 走 revparse，支持完整 SHA、短 SHA、`HEAD`、
    /// `abc123~1` 这类相对引用。特殊值 `WORKTREE` 作为 `to_sha` 时，对比
    /// 的是 from 树与当前工作区（含未跟踪文件）——Git 面板「与当前对比」用。
    /// 必须打开 `.CodePapr/git` 影子仓库：工作区本身常常不是 git 仓库，
    /// 在 cwd=workspace 跑 `git diff` 会得到 "Not a git repository / --no-index"。
    pub fn diff_snapshots(&self, from_sha: &str, to_sha: &str) -> Result<Vec<FileDiff>, String> {
        validate_git_ref(from_sha, "fromSha")?;
        let to_worktree = to_sha == WORKTREE_REF;
        if !to_worktree {
            validate_git_ref(to_sha, "toSha")?;
        }

        // Two mutable references must resolve against the same HEAD. A
        // pinned commit plus a single lookup cannot mix two moving values.
        let pinned = |spec: &str| spec.len() == 40 && spec.bytes().all(|b| b.is_ascii_hexdigit());
        let lease = if to_worktree || (!pinned(from_sha) && !pinned(to_sha)) {
            super::shadow::access::read(&self.workspace)?
        } else {
            None
        };
        let repo = super::shadow::open(&self.workspace)?;

        let from_oid = resolve_commit_oid(&repo, from_sha)?;
        let from_tree = repo
            .find_commit(from_oid)
            .map_err(|e| format!("find from commit: {}", e.message()))?
            .tree()
            .map_err(|e| format!("from commit tree: {}", e.message()))?;

        let diff = if to_worktree {
            let mut opts = DiffOptions::new();
            opts.include_untracked(true);
            opts.recurse_untracked_dirs(true);
            repo.diff_tree_to_workdir(Some(&from_tree), Some(&mut opts))
                .map_err(|e| format!("diff worktree: {}", e.message()))?
        } else {
            let to_oid = resolve_commit_oid(&repo, to_sha)?;
            drop(lease);
            let to_tree = repo
                .find_commit(to_oid)
                .map_err(|e| format!("find to commit: {}", e.message()))?
                .tree()
                .map_err(|e| format!("to commit tree: {}", e.message()))?;
            repo.diff_tree_to_tree(Some(&from_tree), Some(&to_tree), None)
                .map_err(|e| format!("diff: {}", e.message()))?
        };

        Ok(file_diffs_from_diff(&diff))
    }

    pub fn file_content(&self, sha: &str, path: &str) -> Result<String, String> {
        self.preview_content(Some(sha), path, None)
    }

    pub fn index_file_content(&self, path: &str) -> Result<String, String> {
        self.preview_content(None, path, None)
    }

    pub(super) fn preview_content(
        &self,
        sha: Option<&str>,
        path: &str,
        max_bytes: Option<usize>,
    ) -> Result<String, String> {
        if let Some(sha) = sha {
            validate_git_ref(sha, "sha")?;
        }
        let repo = super::shadow::open(&self.workspace)?;
        let rel = super::ignore_resolver::git_relative_path(Path::new(path));
        let id = if let Some(sha) = sha {
            // revparse 同时支持完整 SHA、短 SHA、分支名、HEAD 与 `sha~1`。
            let oid = resolve_commit_oid(&repo, sha)?;
            let commit = repo.find_commit(oid)
                .map_err(|e| format!("find commit: {}", e.message()))?;
            let tree = commit.tree().map_err(|e| format!("commit tree: {}", e.message()))?;
            let entry = tree.get_path(&rel)
                .map_err(|e| format!("get_path {}: {}", path, e.message()))?;
            entry.id()
        } else {
            let index = repo.index().map_err(|e| format!("index: {}", e.message()))?;
            index.get_path(&rel, 0)
                .ok_or_else(|| format!("路径不在索引中: {path}"))?.id
        };

        // Check the size of the immutable object, not the (possibly newer)
        // workspace file. A rejected blob must not be copied into an IPC reply.
        if let Some(limit) = max_bytes {
            let (size, kind) = repo.odb().and_then(|odb| odb.read_header(id))
                .map_err(|e| format!("find_blob: {}", e.message()))?;
            if kind == git2::ObjectType::Blob && size > limit {
                return Err(format!("SNAPSHOT_FILE_TOO_LARGE: {size} bytes (limit {limit})"));
            }
        }
        let blob = repo.find_blob(id).map_err(|e| format!("find_blob: {}", e.message()))?;
        let content = blob.content();
        if content.contains(&0) {
            return if max_bytes.is_some() {
                Err(format!("SNAPSHOT_BINARY_FILE: {} bytes", content.len()))
            } else {
                Ok(format!("[binary file: {} bytes, content omitted]", content.len()))
            };
        }
        std::str::from_utf8(content)
            .map(str::to_owned)
            .map_err(|e| format!("utf8: {e}"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "codepapr-diffengine-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        path.push(unique);
        fs::create_dir_all(&path).unwrap();
        path
    }

    fn hide_object(ws: &crate::test_helpers::TestWorkspace, reference: &str) {
        let git = code_papr_git_path(&ws.path);
        let oid = {
            let repo = Repository::open(&git).unwrap();
            let id = repo.revparse_single(reference).unwrap().id();
            id.to_string()
        };
        let object = git.join(".git/objects").join(&oid[..2]).join(&oid[2..]);
        fs::rename(object, ws.file_path(&format!("fixture-{oid}"))).unwrap();
    }

    #[test]
    fn line_stats_do_not_compare_a_missing_parent_or_head_against_an_empty_tree() {
        let ws = crate::test_helpers::TestWorkspace::new("missing-diff-tree");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("a.txt"), "existing\n").unwrap();
        let first = engine.create("base").unwrap();
        fs::write(ws.file_path("a.txt"), "updated\n").unwrap();
        let second = engine.create("update").unwrap();
        hide_object(&ws, &format!("{}^{{tree}}", first.sha));
        assert!(DiffEngine::new(&ws.path).changed_files(&second.sha).is_err());

        hide_object(&ws, "HEAD^{tree}");
        for staged in [false, true] {
            let result = crate::git_operations::diff::git_diff_impl(&ws.path, staged, &[]);
            assert!(!result.available && result.files.is_empty() && result.message.is_some());
        }
    }

    #[test]
    fn line_stats_keep_other_files_when_one_snapshot_blob_is_unavailable() {
        let ws = crate::test_helpers::TestWorkspace::new("missing-diff-blob");
        let engine = SnapshotEngine::new(&ws.path);
        let initialized = engine.ensure();
        assert!(initialized.ready, "{:?}", initialized.error);
        fs::write(ws.file_path("removed.txt"), "unique text in the previous revision\n").unwrap();
        fs::write(ws.file_path("valid.txt"), "one\n").unwrap();
        let first = engine.create("base").unwrap();
        fs::write(ws.file_path("removed.txt"), "replacement\n").unwrap();
        fs::write(ws.file_path("valid.txt"), "one\ntwo\n").unwrap();
        fs::write(ws.file_path("image.bin"), [0, 1, 2, 3]).unwrap();
        let last = engine.create("update").unwrap();

        // Keep both trees and commits readable but simulate a missing loose
        // object for one entry. All files belong to this test workspace.
        hide_object(&ws, &format!("{}:removed.txt", first.sha));

        let diff = DiffEngine::new(&ws.path);
        let results = diff.diff_snapshots(&first.sha, &last.sha).unwrap();
        let changes = diff.changed_files(&last.sha).unwrap();
        for files in [serde_json::to_value(&results).unwrap(), serde_json::to_value(&changes.files).unwrap()] {
            let row = |name: &str| files.as_array().unwrap().iter().find(|f| f["path"] == name).unwrap();
            assert_eq!(row("valid.txt")["additions"], 1);
            assert!(row("valid.txt").get("lineStatsUnavailable").is_none());
            assert!(row("image.bin").get("lineStatsUnavailable").is_none());
            assert_eq!(row("removed.txt")["lineStatsUnavailable"], true);
        }
    }

    #[test]
    fn line_stats_only_read_untracked_text_for_an_explicit_file() {
        let ws = crate::test_helpers::TestWorkspace::new("new-worktree-lines");
        let engine = SnapshotEngine::new(&ws.path);
        let initialized = engine.ensure();
        assert!(initialized.ready, "{:?}", initialized.error);
        fs::write(ws.file_path("base.txt"), "base\n").unwrap();
        let first = engine.create("base").unwrap();
        fs::write(ws.file_path("new.txt"), "one\ntwo\n").unwrap();
        let files = DiffEngine::new(&ws.path).diff_snapshots(&first.sha, WORKTREE_REF).unwrap();
        let direct = crate::git_operations::diff::git_diff_impl(&ws.path, false, &["new.txt".into()]);
        assert!(files.iter().find(|f| f.path == "new.txt").unwrap().line_stats_unavailable);
        assert_eq!(direct.files[0].additions, 2);
        assert!(direct.diff.contains("+two"));
        for specs in [vec![], vec!["*.txt".into()]] {
            let broad = crate::git_operations::diff::git_diff_impl(&ws.path, false, &specs);
            assert!(broad.files.iter().find(|f| f.path == "new.txt").unwrap().line_stats_unavailable);
            assert!(!broad.diff.contains("+two"));
        }
        fs::write(ws.file_path("new.txt"), "x".repeat(200_000)).unwrap();
        let large = crate::git_operations::diff::git_diff_impl(&ws.path, false, &["new.txt".into()]);
        assert!(large.files[0].line_stats_unavailable);
        assert!(large.diff.is_empty());
    }

    #[test]
    fn preview_checks_historical_blob_size_before_interpreting_any_prefix() {
        let ws = crate::test_helpers::TestWorkspace::new("bounded-snapshot");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        let path = ws.file_path("version.txt");
        let mut bytes = vec![b'a'; 300_000];
        bytes.push(0);
        fs::write(&path, bytes).unwrap();
        engine.create("large").unwrap();
        fs::write(&path, "ok").unwrap();
        engine.create("small").unwrap();

        let engine = DiffEngine::new(&ws.path);
        let preview = |revision, limit| engine.preview_content(Some(revision), "version.txt", Some(limit));
        assert_eq!(preview("HEAD", 2).unwrap(), "ok");
        assert!(preview("HEAD~1", 300_000).unwrap_err().starts_with("SNAPSHOT_FILE_TOO_LARGE"));
        assert!(preview("HEAD~1", 300_001).unwrap_err().starts_with("SNAPSHOT_BINARY_FILE"));
    }

    /// 回归：file_content 必须支持 "HEAD" 等引用（编辑器 diff 用 HEAD 取基线）。
    /// 旧实现 Oid::from_str 只认完整 40 位 SHA，"HEAD" 必然失败。
    #[test]
    fn test_file_content_accepts_head_ref() {
        let workspace = temp_workspace("head-ref");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "committed\n").unwrap();
        engine.create("baseline").expect("baseline");

        let diff_engine = DiffEngine::new(&workspace);
        let content = diff_engine
            .file_content("HEAD", "a.txt")
            .expect("file_content('HEAD') should succeed");
        assert_eq!(content, "committed\n");

        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归：index_file_content 读取 shadow 索引中的内容（staged diff 视图）。
    #[test]
    fn test_index_file_content_reads_staged_version() {
        let workspace = temp_workspace("index-content");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "v1\n").unwrap();
        engine.create("baseline").expect("baseline");

        fs::write(workspace.join("a.txt"), "v2-staged\n").unwrap();
        let stage = crate::git_operations::stage::git_stage_impl(
            &workspace,
            false,
            &["a.txt".to_string()],
        );
        assert!(stage.ok, "stage should succeed: {}", stage.message);

        let diff_engine = DiffEngine::new(&workspace);
        let content = diff_engine
            .index_file_content("a.txt")
            .expect("index_file_content should succeed");
        assert_eq!(content, "v2-staged\n");

        // 未暂存/不在索引中的路径必须报错而非 panic
        assert!(diff_engine.index_file_content("missing.txt").is_err());

        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归：Git 面板「与之前对比」传的是 `{sha}~1`，必须走 revparse
    /// 而不是 Oid::from_str（后者只认完整 40 位 SHA）。
    #[test]
    fn test_diff_snapshots_accepts_parent_revparse() {
        let workspace = temp_workspace("parent-rev");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "v1\n").unwrap();
        engine.create("first").expect("first");
        fs::write(workspace.join("a.txt"), "v2\n").unwrap();
        let second = engine.create("second").expect("second");

        let diff_engine = DiffEngine::new(&workspace);
        let files = diff_engine
            .diff_snapshots(&format!("{}~1", second.sha), &second.sha)
            .expect("parent revparse should succeed");
        assert!(
            files.iter().any(|f| f.path == "a.txt" && f.status == "M"),
            "parent..commit 应包含 a.txt 修改: {:?}",
            files
        );

        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归：Git 面板「与当前对比」必须 diff 影子仓库的提交树 vs 工作区，
    /// 不能在用户工作区 cwd 跑 `git diff`（工作区常常不是 git 仓库）。
    #[test]
    fn test_diff_snapshots_to_worktree_shows_workdir_changes() {
        let workspace = temp_workspace("worktree");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "v1\n").unwrap();
        let snap = engine.create("baseline").expect("baseline");

        fs::write(workspace.join("a.txt"), "v2\n").unwrap();
        fs::write(workspace.join("new.txt"), "new\n").unwrap();
        fs::create_dir_all(workspace.join("nested")).unwrap();
        fs::write(workspace.join("nested/added.ts"), "added\n").unwrap();

        let diff_engine = DiffEngine::new(&workspace);
        let files = diff_engine
            .diff_snapshots(&snap.sha, "WORKTREE")
            .expect("diff to worktree should succeed");
        assert!(
            files.iter().any(|f| f.path == "a.txt" && f.status == "M"),
            "工作区修改应出现: {:?}",
            files
        );
        assert!(
            files.iter().any(|f| f.path == "new.txt" && f.status == "A"),
            "未跟踪新文件应出现: {:?}",
            files
        );
        assert!(
            files.iter().any(|f| f.path == "nested/added.ts" && f.status == "A"),
            "未跟踪子目录文件应出现: {:?}",
            files
        );

        fs::remove_dir_all(&workspace).ok();
    }
}
