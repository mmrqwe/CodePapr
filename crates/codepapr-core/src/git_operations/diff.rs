use git2::DiffOptions;
use crate::snapshot::ignore_resolver::git_relative_path;
use crate::snapshot::types::{GitDiffResult, FileDiff};
use super::scope::Scope;
use std::{collections::HashSet, path::PathBuf};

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

const MAX_DIFF_BYTES: usize = 160_000;

/// Limit both the raw print buffer and the decoded UTF-8 result. A single large
/// patch (even a single long line) can consume the entire response budget.
fn append_patch(diff: &mut String, patch: &mut git2::Patch<'_>) -> bool {
    use crate::workspace_fs::read::{
        decode_text_bytes_with_encoding, decode_text_prefix, detect_text_encoding,
    };

    let remaining = MAX_DIFF_BYTES - diff.len();
    let mut buf = Vec::new();
    let mut truncated = false;
    let printed = patch.print(&mut |_, _, line| {
        // libgit2 returns the leading +/-/space separately from the line body.
        let prefix: &[u8] = match line.origin() {
            '+' => b"+",
            '-' => b"-",
            ' ' => b" ",
            _ => b"",
        };
        for bytes in [prefix, line.content()] {
            let take = bytes.len().min(remaining - buf.len());
            buf.extend_from_slice(&bytes[..take]);
            if take < bytes.len() {
                truncated = true;
                return false;
            }
        }
        true
    });
    let text = if truncated {
        decode_text_prefix(&buf).ok()
    } else {
        detect_text_encoding(&buf)
            .and_then(|encoding| decode_text_bytes_with_encoding(&buf, encoding).ok())
    }
    .unwrap_or_else(|| String::from_utf8_lossy(&buf).into_owned());
    diff.push_str(&text[..text.floor_char_boundary(remaining)]);
    truncated || printed.is_err() || text.len() > remaining
}

fn unavailable(message: impl Into<String>) -> GitDiffResult {
    GitDiffResult {
        available: false,
        stat: String::new(),
        diff: String::new(),
        truncated: false,
        files: Vec::new(),
        message: Some(message.into()),
    }
}

/// Only compare the two selected files. The worktree side can be untracked,
/// so check its size and type before allowing libgit2 to read its contents.
fn rename_sizes(
    scope: &Scope<'_>,
    diff: &git2::Diff<'_>,
    selected: &HashSet<PathBuf>,
    staged: bool,
) -> Option<(u64, u64)> {
    let removed = diff.deltas().find(|d| d.status() == git2::Delta::Deleted)?;
    let added = diff.deltas().find(|d| {
        matches!(d.status(), git2::Delta::Added | git2::Delta::Untracked)
    })?;
    let old = removed.old_file();
    let new = added.new_file();
    let path = new.path()?;
    if !selected.contains(old.path()?) || !selected.contains(path) {
        return None;
    }
    let odb = scope.repo.odb().ok()?;
    let before = odb.read_header(old.id()).ok()?.0 as u64;
    let after = if staged {
        odb.read_header(new.id()).ok()?.0 as u64
    } else {
        let meta = scope.workspace.join(scope.relative(path)?).symlink_metadata().ok()?;
        if !meta.is_file() || meta.len() > MAX_DIFF_BYTES as u64 {
            return None;
        }
        meta.len()
    };
    Some((before, after))
}

pub fn git_diff_impl(
    workspace: &std::path::Path,
    staged: bool,
    pathspecs: &[String],
) -> GitDiffResult {
    // Agent pathspecs support globs, unlike concrete files selected in the UI.
    diff_for_paths(workspace, staged, pathspecs, false)
}

fn diff_for_paths(
    workspace: &std::path::Path,
    staged: bool,
    pathspecs: &[String],
    literal_paths: bool,
) -> GitDiffResult {
    if let Err(error) = super::validate_pathspecs(pathspecs) {
        return unavailable(error);
    }
    let scope = match Scope::open(workspace, false) {
        Ok(r) => r,
        Err(e) => return unavailable(e),
    };

    let repo = &scope.repo;
    let mut opts = DiffOptions::new();
    if staged {
        opts.include_untracked(false);
    } else {
        opts.include_untracked(true).recurse_untracked_dirs(true);
        opts.show_untracked_content(!pathspecs.is_empty());
    }
    let mut selected = HashSet::new();
    let filter = if literal_paths {
        if pathspecs.is_empty() {
            return unavailable("literalPaths 需要非空的 pathspecs 文件列表");
        }
        opts.disable_pathspec_match(true);
        for spec in pathspecs {
            let relative = match super::literal_path(spec) {
                Ok(path) => path,
                Err(error) => return unavailable(error),
            };
            let path = git_relative_path(&scope.prefix.join(relative));
            opts.pathspec(path.as_path());
            selected.insert(path);
        }
        None
    } else if scope.nested() {
        // The workspace directory itself is always literal, even if it
        // contains wildcard characters. Match user patterns relative to it.
        opts.disable_pathspec_match(true).pathspec(scope.prefix.as_path());
        match git2::Pathspec::new(pathspecs.iter().map(String::as_str)) {
            Ok(spec) => Some(spec),
            Err(e) => return unavailable(e.message()),
        }
    } else {
        for spec in pathspecs {
            opts.pathspec(spec);
        }
        None
    };

    // 仅尚无首个提交的分支以空树为基线。HEAD 或树对象损坏时不能把全部文件算作新增。
    let head_tree = match repo.head() {
        Ok(head) => match head.peel_to_tree() {
            Ok(tree) => Some(tree),
            Err(error) => return unavailable(error.message()),
        },
        Err(error) if error.code() == git2::ErrorCode::UnbornBranch => None,
        Err(error) => return unavailable(error.message()),
    };
    let result = if staged {
        repo.diff_tree_to_index(head_tree.as_ref(), None, Some(&mut opts))
    } else {
        // 「未提交改动」= HEAD vs 工作区（含未跟踪文件）。旧实现用
        // index→workdir：index 与 HEAD 分叉时（例如 agent 调过 stage），
        // 已暂存的改动会从 diff 里消失，与面板"去暂存概念"的语义矛盾。
        repo.diff_tree_to_workdir(head_tree.as_ref(), Some(&mut opts))
    };
    let mut diff = match result {
        Ok(diff) => diff,
        Err(e) => return unavailable(e.message()),
    };
    // Git's default 50% similarity is impossible if one file is more than
    // twice the size of the other. libgit2 alone can overmatch short files.
    if selected.len() == 2 && diff.deltas().len() == 2
        && rename_sizes(&scope, &diff, &selected, staged)
            .is_some_and(|(a, b)| a.min(b) >= a.max(b).div_ceil(2))
    {
        let mut find = git2::DiffFindOptions::new();
        find.renames(true).for_untracked(true);
        if let Err(error) = diff.find_similar(Some(&mut find)) {
            return unavailable(error.message());
        }
    }

    let mut stat = String::new();
    let mut diff_text = String::new();
    let mut truncated = false;

    let mut files = Vec::with_capacity(diff.deltas().len());
    for (i, delta) in diff.deltas().enumerate() {
        let status = delta_status(&delta).to_string();
        let Some(path) = delta.new_file().path().or_else(|| delta.old_file().path()) else {
            continue;
        };
        // libgit2 also accepts directory prefixes. A file that became a
        // directory must not expose the new descendants in a single-file diff.
        if literal_paths && !selected.contains(path) {
            continue;
        }
        let Some(path) = scope.relative(path) else { continue };
        if delta.status() == git2::Delta::Untracked
            && crate::shared::atomic_write::is_staging(&workspace.join(&path))
        {
            continue;
        }
        if !pathspecs.is_empty() && filter.as_ref().is_some_and(|spec| {
            !spec.matches_path(std::path::Path::new(&path), git2::PathspecFlags::DEFAULT)
        }) {
            continue;
        }
        let old_path = if delta.status() == git2::Delta::Renamed {
            delta.old_file().path().and_then(|p| scope.relative(p))
        } else { None };
        // libgit2 loads untracked data when creating a patch. A repository
        // listing, directory or wildcard must never pull in those contents.
        let can_read = delta.status() != git2::Delta::Untracked || (
            (literal_paths || pathspecs.contains(&path))
            && workspace.join(&path).symlink_metadata()
                .is_ok_and(|info| info.is_file() && info.len() <= MAX_DIFF_BYTES as u64)
        );
        let stats = if can_read {
            crate::snapshot::DiffEngine::patch_stats(&diff, i, |patch| {
                if !truncated {
                    truncated = append_patch(&mut diff_text, patch);
                }
            })
        } else {
            None
        };
        let (additions, deletions) = stats.unwrap_or_default();
        if stats.is_some() {
            stat.push_str(&format!(" {path} | {status} +{additions} -{deletions}\n"));
        } else {
            stat.push_str(&format!(" {path} | {status} +? -?\n"));
        }
        files.push(FileDiff {
            path, old_path, status, additions, deletions,
            line_stats_unavailable: stats.is_none(),
            patch: None,
        });
    }

    GitDiffResult {
        available: true,
        stat,
        diff: diff_text,
        truncated,
        files,
        message: None,
    }
}

pub async fn git_diff(
    workspace_path: String,
    staged: Option<bool>,
    pathspecs: Option<Vec<String>>,
    literal_paths: Option<bool>,
) -> GitDiffResult {
    // git2 diff 是重阻塞操作，放阻塞线程池，别卡 tokio 共享 runtime。
    crate::shared::run_blocking_workspace_task(move || -> Result<GitDiffResult, String> {
        let workspace = std::path::PathBuf::from(workspace_path);
        Ok(crate::shared::with_workspace_git_read_lock(&workspace, || {
            diff_for_paths(
                &workspace,
                staged.unwrap_or(false),
                &pathspecs.unwrap_or_default(),
                literal_paths.unwrap_or(false),
            )
        }))
    })
    .await
    .unwrap_or_else(unavailable)
}

#[cfg(test)]
mod literal_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "codepapr-git-diff-{label}-{}",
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
    fn line_stats_can_compare_a_new_repository_before_its_first_commit() {
        let ws = crate::test_helpers::TestWorkspace::new("first-git-diff");
        let repo = git2::Repository::init(&ws.path).unwrap();
        fs::write(ws.file_path("a.txt"), "new code\n").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(std::path::Path::new("a.txt")).unwrap();
        index.write().unwrap();
        let staged = git_diff_impl(&ws.path, true, &[]);
        assert!(staged.available);
        assert_eq!(staged.files[0].additions, 1);
    }

    #[test]
    fn diff_limits_a_single_large_utf8_patch_but_keeps_all_stats() {
        let ws = crate::test_helpers::TestWorkspace::new("diff-byte-limit");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("a.txt"), "old\n").unwrap();
        fs::write(ws.file_path("z.txt"), "same\n").unwrap();
        engine.create("baseline").unwrap();
        fs::write(ws.file_path("a.txt"), "新内容\n".repeat(20_000)).unwrap();
        fs::write(ws.file_path("z.txt"), "changed\n").unwrap();

        let result = git_diff_impl(&ws.path, false, &[]);
        assert!(result.truncated);
        assert!(result.diff.len() <= MAX_DIFF_BYTES);
        assert!(!result.diff.contains('\u{fffd}'));
        assert_eq!(result.files.len(), 2);
        assert_eq!(result.files[0].additions, 20_000);
        assert_eq!(result.files[1].deletions, 1);

        let single = git_diff_impl(&ws.path, false, &["a.txt".into()]);
        assert!(single.truncated);
        assert!(single.diff.len() <= MAX_DIFF_BYTES);
    }

    /// 回归 #1：line_stats() 返回 (context, additions, deletions)，
    /// 之前代码把 context 当 additions 返回。这里用真实 diff 验证 additions 计数正确。
    #[test]
    fn test_diff_line_stats_additions_deletions() {
        let workspace = temp_workspace("stats");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        // 基线快照：a.txt 3 行，b.txt 1 行。
        // engine.create 会 stage 所有文件并提交，提交后 index 持有基线内容。
        fs::write(workspace.join("a.txt"), "line1\nline2\nline3\n").unwrap();
        fs::write(workspace.join("b.txt"), "to-remove\n").unwrap();
        engine.create("baseline").expect("create baseline");

        // 在工作区修改 a.txt（+2 行，不删除旧行），删除 b.txt。
        // 不再 engine.create，让 index 保留基线，这样 unstaged diff (index vs workdir)
        // 才能看到 a.txt 的修改和 b.txt 的删除。
        fs::write(
            workspace.join("a.txt"),
            "line1\nline2\nline3\nadded1\nadded2\n",
        )
        .unwrap();
        fs::remove_file(workspace.join("b.txt")).unwrap();

        let result = git_diff_impl(&workspace, false, &[]);
        assert!(result.available, "diff should be available");

        // a.txt 修改：additions=2, deletions=0
        let a_entry = result.files.iter().find(|f| f.path == "a.txt");
        assert!(a_entry.is_some(), "a.txt should appear in diff");
        let a_entry = a_entry.unwrap();
        assert_eq!(
            a_entry.additions, 2,
            "a.txt additions should be 2 (got {} - line_stats bug regression?)",
            a_entry.additions
        );
        assert_eq!(a_entry.deletions, 0, "a.txt deletions should be 0");

        // b.txt 被删除：additions=0, deletions=1
        let b_entry = result.files.iter().find(|f| f.path == "b.txt");
        assert!(b_entry.is_some(), "b.txt should appear in diff");
        let b_entry = b_entry.unwrap();
        assert_eq!(b_entry.additions, 0, "b.txt additions should be 0");
        assert_eq!(b_entry.deletions, 1, "b.txt deletions should be 1");

        fs::remove_dir_all(&workspace).ok();
    }

    /// 验证 staged=true 走 HEAD→index 路径不 panic，且返回结构完整。
    #[test]
    fn test_diff_staged_mode_smoke() {
        let workspace = temp_workspace("staged");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("x.txt"), "hello\n").unwrap();
        engine.create("baseline").expect("baseline");

        fs::write(workspace.join("x.txt"), "hello world\n").unwrap();
        // stage_all 路径
        super::super::stage::git_stage_impl(&workspace, true, &[]);

        let result = git_diff_impl(&workspace, true, &[]);
        assert!(result.available, "staged diff should be available");
        assert!(result.files.iter().any(|f| f.path == "x.txt"));

        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归：stage 使 index 与 HEAD 分叉后，unstaged diff 仍必须相对 HEAD
    /// 计算（展示完整未提交改动）。旧实现用 index→workdir，已暂存的改动
    /// 会从 diff 里消失，与面板"去暂存概念"（HEAD vs 工作区）语义矛盾。
    #[test]
    fn test_unstaged_diff_shows_staged_changes_against_head() {
        let workspace = temp_workspace("staged-vs-head");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("x.txt"), "v1\n").unwrap();
        engine.create("baseline").expect("baseline");

        fs::write(workspace.join("x.txt"), "v2\n").unwrap();
        super::super::stage::git_stage_impl(&workspace, false, &["x.txt".to_string()]);

        // 此时 index == worktree != HEAD：旧实现（index→workdir）得到空 diff
        let result = git_diff_impl(&workspace, false, &[]);
        assert!(result.available);
        assert!(
            result.files.iter().any(|f| f.path == "x.txt"),
            "stage 之后 unstaged diff 仍应显示相对 HEAD 的改动: {:?}",
            result.files
        );
        assert!(
            result.diff.contains("+v2"),
            "diff 内容应包含工作区版本: {}",
            result.diff
        );

        fs::remove_dir_all(&workspace).ok();
    }
}
