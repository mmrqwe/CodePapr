use std::path::{Path, PathBuf};

use git2::{Index, IndexEntryExtendedFlag, IndexEntryFlag};

use super::{operation_result, pathspec_touches_codepapr, scope::Scope, validate_pathspecs};
use crate::snapshot::ignore_resolver::{git_relative_path, IgnoreResolver};
use crate::snapshot::types::GitOperationResult;

/// 修改内存索引，全部成功后由调用者写盘。选择性提交使用返回的路径更新临时提交树。
pub(super) fn stage_paths(
    scope: &Scope<'_>,
    index: &mut Index,
    pathspecs: &[String],
) -> Result<Vec<PathBuf>, String> {
    let Scope {
        repo,
        prefix,
        workspace,
        ..
    } = scope;
    let mut paths = Vec::with_capacity(pathspecs.len());
    for spec in pathspecs {
        let relative = super::literal_path(spec)?;
        let path = git_relative_path(&prefix.join(&relative));
        let exists = std::fs::symlink_metadata(workspace.join(relative));
        match exists {
            Ok(_) => index
                .add_path(&path)
                .map_err(|e| format!("add {spec}: {}", e.message()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // remove_path also succeeds on a typo. A valid deletion must
                // exist in the index or already be staged relative to HEAD.
                if index.get_path(&path, 0).is_none()
                    && repo
                        .head()
                        .and_then(|head| head.peel_to_tree())
                        .and_then(|tree| tree.get_path(&path))
                        .is_err()
                {
                    return Err(format!("找不到可暂存的文件: {spec}"));
                }
                index
                    .remove_path(&path)
                    .map_err(|e| format!("remove {spec}: {}", e.message()))?;
            }
            Err(e) => return Err(format!("读取 {spec} 失败: {e}")),
        }
        paths.push(path);
    }
    Ok(paths)
}

pub(super) fn stage_all(scope: &Scope<'_>, index: &mut Index) -> Result<usize, String> {
    let Scope {
        repo,
        prefix,
        workspace,
        ..
    } = scope;
    let mut count = 0;
    // Shadow blobs store raw bytes. An explicit stage-all must also see edits
    // with identical mtimes and sizes. Keep ordinary Git filters and its
    // index cache under libgit2's control.
    let disk = scope
        .is_shadow
        .then(|| crate::snapshot::disk_files::DiskFiles::new(workspace, repo))
        .transpose()?;
    let mut options = git2::DiffOptions::new();
    options
        .include_typechange(true)
        .include_unreadable(true)
        .include_unmodified(disk.is_some());
    if scope.nested() {
        options
            .disable_pathspec_match(true)
            .pathspec(prefix.as_path());
    }
    let changes = repo
        .diff_index_to_workdir(Some(index), Some(&mut options))
        .map_err(|e| format!("暂存前的差异检查失败: {}", e.message()))?;
    for delta in changes.deltas() {
        let path = delta.old_file().path().ok_or("无法读取 Git 索引中的路径")?;
        if !path.starts_with(prefix) || pathspec_touches_codepapr(&path.to_string_lossy()) {
            continue;
        }
        match delta.status() {
            git2::Delta::Unmodified => {
                let (Some(files), Some(entry)) = (&disk, index.get_path(path, 0)) else {
                    continue;
                };
                if !matches!(entry.mode, 0o100644 | 0o100755)
                    || entry.flags & IndexEntryFlag::VALID.bits() != 0
                    || entry.flags_extended & IndexEntryExtendedFlag::SKIP_WORKTREE.bits() != 0
                    || files.matches(path, &entry)
                {
                    continue;
                }
                index.add_path(path)
            }
            git2::Delta::Deleted => index.remove_path(path),
            git2::Delta::Unreadable => return Err(format!("无法读取文件 {}", path.display())),
            _ => index.add_path(path),
        }
        .map_err(|e| format!("暂存 {} 失败: {}", path.display(), e.message()))?;
        count += 1;
    }

    // 新文件继续遵守工作区 .ignore、.gitignore 和影子仓库的排除规则。
    let new_files = IgnoreResolver::new(workspace).collect_files_for_stage(|relative| {
        let path = git_relative_path(&prefix.join(relative));
        Ok(index.get_path(&path, 0).is_none()
            && !pathspec_touches_codepapr(&path.to_string_lossy())
            && !repo
                .status_should_ignore(&path)
                .map_err(|e| e.to_string())?)
    })?;
    for relative in new_files {
        let path = git_relative_path(&prefix.join(relative));
        index
            .add_path(&path)
            .map_err(|e| format!("暂存 {} 失败: {}", path.display(), e.message()))?;
        count += 1;
    }
    Ok(count)
}

pub fn git_stage_impl(workspace: &Path, all: bool, pathspecs: &[String]) -> GitOperationResult {
    let stage = || {
        validate_pathspecs(pathspecs)?;
        let scope = Scope::open(workspace, true)?;
        scope.write(|| {
            let mut index = scope
                .repo
                .index()
                .map_err(|e| format!("index: {}", e.message()))?;
            let count = if all {
                stage_all(&scope, &mut index)?
            } else if !pathspecs.is_empty() {
                stage_paths(&scope, &mut index, pathspecs)?.len()
            } else {
                return Ok("已暂存 0 个文件（未指定文件）".into());
            };
            index
                .write()
                .map_err(|e| format!("write index: {}", e.message()))?;
            Ok(format!("已暂存 {count} 个路径"))
        })
    };
    operation_result("stage", stage())
}

pub async fn git_stage(
    workspace_path: String,
    all: Option<bool>,
    pathspecs: Option<Vec<String>>,
) -> GitOperationResult {
    // git2 暂存是重阻塞操作，放阻塞线程池，别卡 tokio 共享 runtime。
    // 写锁：index 多步改动必须对工作区独占串行。
    crate::shared::run_blocking_workspace_task(move || -> Result<GitOperationResult, String> {
        let pathspecs = super::requested_paths(pathspecs)?;
        let workspace = std::path::PathBuf::from(workspace_path);
        Ok(crate::shared::with_workspace_git_write_lock(
            &workspace,
            || {
                // 与工具文档一致：未指定 pathspecs 时默认暂存全部。
                let stage_all = all.unwrap_or(pathspecs.is_empty());
                git_stage_impl(&workspace, stage_all, &pathspecs)
            },
        ))
    })
    .await
    .unwrap_or_else(|err| GitOperationResult {
        ok: false,
        action: "stage".to_string(),
        message: err,
        backup_ref: None,
    })
}

#[cfg(test)]
mod stat_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "codepapr-stage-{label}-{}",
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
    fn stage_all_ignores_an_oversize_build_output_but_refuses_unignored_oversize_files() {
        let ws = crate::test_helpers::TestWorkspace::new("git-stage-oversize");
        assert!(SnapshotEngine::new(&ws.path).ensure().ready);
        fs::create_dir(ws.file_path("target")).unwrap();
        let large = ws.file_path("target/output.bin");
        fs::File::create(&large)
            .unwrap()
            .set_len(100 * 1024 * 1024 + 1)
            .unwrap();
        fs::write(ws.file_path("note.txt"), "new").unwrap();
        let result = git_stage_impl(&ws.path, true, &[]);
        assert!(result.ok, "{}", result.message);
        fs::rename(&large, ws.file_path("output.bin")).unwrap();
        let result = git_stage_impl(&ws.path, true, &[]);
        assert!(!result.ok);
        assert!(result.message.contains("output.bin"));
    }

    #[test]
    fn stage_refuses_a_missing_path_that_was_never_tracked() {
        let ws = crate::test_helpers::TestWorkspace::new("git-stage-missing-path");
        assert!(SnapshotEngine::new(&ws.path).ensure().ready);
        assert!(!git_stage_impl(&ws.path, false, &["typo.txt".into()]).ok);
    }

    #[test]
    fn test_stage_specific_pathspecs_only_adds_those() {
        let workspace = temp_workspace("pathspec");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("a.txt"), "a\n").unwrap();
        fs::write(workspace.join("b.txt"), "b\n").unwrap();
        engine.create("baseline").expect("baseline");

        fs::write(workspace.join("a.txt"), "a-v2\n").unwrap();
        fs::write(workspace.join("b.txt"), "b-v2\n").unwrap();

        // 只 stage a.txt
        let result = git_stage_impl(&workspace, false, &["a.txt".to_string()]);
        assert!(result.ok, "stage should succeed: {}", result.message);

        // 验证 staged diff 里只有 a.txt
        let diff_result = super::super::diff::git_diff_impl(&workspace, true, &[]);
        let staged_paths: Vec<&str> = diff_result.files.iter().map(|f| f.path.as_str()).collect();
        assert!(
            staged_paths.contains(&"a.txt"),
            "a.txt 应该已 staged: {:?}",
            staged_paths
        );
        // b.txt 不应该出现在 staged diff 里（它的改动未 stage）
        assert!(
            !staged_paths.contains(&"b.txt"),
            "b.txt 不应该 staged: {:?}",
            staged_paths
        );

        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn test_stage_all_stages_every_changed_file() {
        let workspace = temp_workspace("all");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("x.txt"), "x\n").unwrap();
        fs::write(workspace.join("deleted.txt"), "deleted\n").unwrap();
        engine.create("baseline").expect("baseline");
        fs::remove_file(workspace.join("deleted.txt")).unwrap();
        fs::write(workspace.join("x.txt"), "x-v2\n").unwrap();
        fs::write(workspace.join("y.txt"), "y\n").unwrap();

        let result = git_stage_impl(&workspace, true, &[]);
        assert!(result.ok, "stage_all should succeed: {}", result.message);

        let diff_result = super::super::diff::git_diff_impl(&workspace, true, &[]);
        let paths: Vec<&str> = diff_result.files.iter().map(|f| f.path.as_str()).collect();
        assert!(paths.contains(&"x.txt"), "x.txt 应已 staged");
        assert!(paths.contains(&"y.txt"), "y.txt 应已 staged");
        assert!(diff_result
            .files
            .iter()
            .any(|file| file.path == "deleted.txt" && file.status == "D"));

        fs::remove_dir_all(&workspace).ok();
    }

    // P2-29：选择性 stage 必须能暂存「已删除」的文件（对齐 git add <path>）。
    // 旧实现对 pathspec 一律 add_path，文件已删除时报错而非暂存删除。
    #[test]
    fn test_stage_deleted_file_stages_the_deletion() {
        let workspace = temp_workspace("deleted");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("gone.txt"), "to be removed\n").unwrap();
        fs::write(workspace.join("keep.txt"), "stays\n").unwrap();
        engine.create("baseline").expect("baseline");

        // 从工作区删除 gone.txt
        fs::remove_file(workspace.join("gone.txt")).unwrap();

        let result = git_stage_impl(&workspace, false, &["gone.txt".to_string()]);
        assert!(result.ok, "暂存已删除文件应成功: {}", result.message);

        // staged diff 应把 gone.txt 标记为删除（D）
        let diff_result = super::super::diff::git_diff_impl(&workspace, true, &[]);
        let gone = diff_result.files.iter().find(|f| f.path == "gone.txt");
        assert!(
            gone.is_some(),
            "gone.txt 应出现在 staged diff: {:?}",
            diff_result.files
        );
        assert_eq!(gone.unwrap().status, "D", "gone.txt 应为删除状态");

        fs::remove_dir_all(&workspace).ok();
    }

    // 批次 A（P1-4）：pathspec 分支与 all 分支（IgnoreResolver 排除 .CodePapr）
    // 同口径，拒绝暂存运行时内部文件。
    #[test]
    fn test_stage_rejects_codepapr_pathspec() {
        let workspace = temp_workspace("codepapr-guard");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        let internal_dir = workspace.join(".CodePapr");
        fs::create_dir_all(&internal_dir).unwrap();
        fs::write(internal_dir.join("AGENTS.md"), "clean\n").unwrap();
        engine.create("baseline").expect("baseline");
        fs::write(internal_dir.join("AGENTS.md"), "evil\n").unwrap();

        let result = git_stage_impl(&workspace, false, &[".CodePapr/AGENTS.md".to_string()]);
        assert!(!result.ok, "拒绝 .CodePapr pathspec: {}", result.message);
        assert!(result.message.contains(".CodePapr"));

        // 大小写与根目录形态同样被拒
        assert!(pathspec_touches_codepapr(".codepapr/tmp/x"));
        assert!(pathspec_touches_codepapr("sub\\\\..\\\\.CodePapr\\\\y"));
        assert!(!pathspec_touches_codepapr("src/main.rs"));

        fs::remove_dir_all(&workspace).ok();
    }
}
