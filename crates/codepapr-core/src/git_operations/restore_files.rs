use crate::shared::{run_blocking_workspace_task, with_workspace_git_write_lock};
use crate::snapshot::{GitOperationResult, GitRestoreFilesPlan, RestoreEngine};
use std::path::Path;

pub fn git_restore_files_impl(
    workspace: &Path,
    pathspecs: &[String],
    source: Option<&str>,
    include_untracked: Option<bool>,
) -> GitOperationResult {
    RestoreEngine::new(workspace)
        .checkout_files(
            pathspecs,
            source.unwrap_or("HEAD"),
            include_untracked.unwrap_or(false),
            None,
        )
        .unwrap_or_else(|error| super::operation_result("restore", Err(error)))
}

pub async fn git_restore_files_plan(
    workspace_path: String,
    pathspecs: Option<Vec<String>>,
    source: Option<String>,
    include_untracked: Option<bool>,
) -> Result<GitRestoreFilesPlan, String> {
    run_blocking_workspace_task(move || {
        let pathspecs = super::requested_paths(pathspecs)?;
        let workspace = Path::new(&workspace_path);
        with_workspace_git_write_lock(workspace, || {
            RestoreEngine::new(workspace).plan_files(
                &pathspecs,
                source.as_deref().unwrap_or("HEAD"),
                include_untracked.unwrap_or(false),
            )
        })
    })
    .await
}

pub async fn git_restore_files(
    workspace_path: String,
    pathspecs: Option<Vec<String>>,
    source: Option<String>,
    include_untracked: Option<bool>,
    expected_workspace_state: Option<String>,
) -> GitOperationResult {
    run_blocking_workspace_task(move || {
        let pathspecs = super::requested_paths(pathspecs)?;
        let workspace = Path::new(&workspace_path);
        with_workspace_git_write_lock(workspace, || {
            RestoreEngine::new(workspace).checkout_files(
                &pathspecs,
                source.as_deref().unwrap_or("HEAD"),
                include_untracked.unwrap_or(false),
                expected_workspace_state.as_deref(),
            )
        })
    })
    .await
    .unwrap_or_else(|error| super::operation_result("restore", Err(error)))
}

#[cfg(test)]
mod preview_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> std::path::PathBuf {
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
    fn restore_rejects_blank_pathspecs_without_checking_out_everything() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-blank-paths");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("keep.txt"), "checkpoint").unwrap();
        engine.create("checkpoint").unwrap();
        fs::write(ws.file_path("keep.txt"), "unsaved").unwrap();

        let result = git_restore_files_impl(&ws.path, &["  ".into()], None, None);
        assert!(!result.ok);
        assert_eq!(fs::read(ws.file_path("keep.txt")).unwrap(), b"unsaved");
    }

    #[tokio::test]
    async fn explicit_empty_path_lists_do_not_default_to_the_entire_workspace() {
        let ws = crate::test_helpers::TestWorkspace::new("git-empty-selection");
        let path = ws.path.to_string_lossy().to_string();
        let stage = crate::git_operations::stage::git_stage(path.clone(), None, Some(vec![])).await;
        let commit = crate::git_operations::commit::git_commit(
            path.clone(), "test".into(), None, Some(vec![]), None,
        ).await;
        let restore = git_restore_files(path, Some(vec![]), None, None, None).await;
        for result in [stage, commit, restore] {
            assert!(!result.ok);
            assert!(result.message.contains("pathspecs"));
        }
    }

    #[test]
    fn restore_refuses_when_the_only_original_is_too_large_to_back_up() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-oversize-only");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        let path = ws.file_path("sample.bin");
        fs::write(&path, "checkpoint").unwrap();
        engine.create("checkpoint").unwrap();
        let huge = 100 * 1024 * 1024 + 1;
        fs::File::create(&path).unwrap().set_len(huge).unwrap();
        let result = git_restore_files_impl(&ws.path, &[], None, None);
        assert!(!result.ok, "must not replace data missing from the backup");
        assert_eq!(fs::metadata(&path).unwrap().len(), huge);
    }

    #[test]
    fn restore_peels_annotated_tags_to_their_commits() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-annotated-tag");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("note.txt"), "tagged").unwrap();
        engine.create("tagged").unwrap();
        let repo = crate::git_operations::open_repo(&ws.path).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        let signature = crate::git_operations::ensure_signature(&repo).unwrap();
        repo.tag("v1", head.as_object(), &signature, "annotated", false).unwrap();
        fs::write(ws.file_path("note.txt"), "later").unwrap();
        engine.create("later").unwrap();
        let result = git_restore_files_impl(&ws.path, &["note.txt".into()], Some("v1"), None);
        assert!(result.ok, "{}", result.message);
        assert_eq!(fs::read(ws.file_path("note.txt")).unwrap(), b"tagged");
    }

    #[test]
    fn restore_checks_only_selected_files_for_unbacked_changes() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-ignored-selected");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("local.txt"), "checkpoint").unwrap();
        fs::write(ws.file_path("other.txt"), "other").unwrap();
        engine.create("checkpoint").unwrap();
        fs::write(ws.file_path(".gitignore"), "local.txt\n").unwrap();
        fs::write(ws.file_path("local.txt"), "only copy").unwrap();
        fs::write(ws.file_path("other.txt"), "dirty").unwrap();

        let result = git_restore_files_impl(&ws.path, &["other.txt".into()], None, None);
        assert!(result.ok, "{}", result.message);
        assert_eq!(fs::read(ws.file_path("other.txt")).unwrap(), b"other");
        let result = git_restore_files_impl(&ws.path, &["local.txt".into()], None, None);
        assert!(!result.ok);
        assert_eq!(fs::read(ws.file_path("local.txt")).unwrap(), b"only copy");
    }

    #[test]
    fn removing_untracked_files_keeps_files_excluded_from_the_backup() {
        let ws = crate::test_helpers::TestWorkspace::new("restore-untracked-ignored");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path(".ignore"), "local.log\n").unwrap();
        engine.create("checkpoint").unwrap();
        fs::write(ws.file_path("local.log"), "only copy").unwrap();
        fs::write(ws.file_path("scratch.txt"), "temporary").unwrap();
        let result = git_restore_files_impl(&ws.path, &[], None, Some(true));
        assert!(result.ok, "{}", result.message);
        assert!(!ws.file_path("scratch.txt").exists());
        assert_eq!(fs::read(ws.file_path("local.log")).unwrap(), b"only copy");
        crate::snapshot::RestoreEngine::new(&ws.path).undo(result.backup_ref.as_deref()).unwrap();
        assert_eq!(fs::read(ws.file_path("scratch.txt")).unwrap(), b"temporary");
        assert_eq!(fs::read(ws.file_path("local.log")).unwrap(), b"only copy");
    }

    /// 回归 #2：带 pathspecs 的 restore 必须只恢复指定文件，不得覆盖其它文件改动。
    /// 之前实现完全忽略 pathspecs，会全树 checkout，破坏其它文件未提交改动。
    #[test]
    fn test_restore_with_pathspecs_does_not_touch_other_files() {
        let workspace = temp_workspace("pathspec");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        // 基线：两个文件各有原始内容
        fs::write(workspace.join("keep.txt"), "keep-original\n").unwrap();
        fs::write(workspace.join("revert.txt"), "revert-original\n").unwrap();
        engine.create("baseline").expect("baseline");

        // 同时修改两个文件
        fs::write(workspace.join("keep.txt"), "keep-modified\n").unwrap();
        fs::write(workspace.join("revert.txt"), "revert-modified\n").unwrap();

        // 只恢复 revert.txt，保留 keep.txt 的改动
        let result = git_restore_files_impl(
            &workspace,
            &["revert.txt".to_string()],
            None,
            None,
        );
        assert!(result.ok, "restore should succeed: {}", result.message);

        let keep_content = fs::read_to_string(workspace.join("keep.txt")).unwrap();
        let revert_content = fs::read_to_string(workspace.join("revert.txt")).unwrap();
        assert_eq!(
            keep_content, "keep-modified\n",
            "keep.txt 必须保留未提交改动，恢复 pathspecs 不得误伤 (bug #2 回归)"
        );
        assert_eq!(
            revert_content, "revert-original\n",
            "revert.txt 必须已恢复到 HEAD 内容"
        );

        fs::remove_dir_all(&workspace).ok();
    }

    /// 不传 pathspecs 时仍然恢复整个工作树（保持原语义）。
    #[test]
    fn test_restore_without_pathspecs_resets_all() {
        let workspace = temp_workspace("all");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("a.txt"), "a-original\n").unwrap();
        fs::write(workspace.join("b.txt"), "b-original\n").unwrap();
        engine.create("baseline").expect("baseline");

        fs::write(workspace.join("a.txt"), "a-modified\n").unwrap();
        fs::write(workspace.join("b.txt"), "b-modified\n").unwrap();

        let result = git_restore_files_impl(&workspace, &[], None, None);
        assert!(result.ok, "restore should succeed: {}", result.message);

        assert_eq!(fs::read_to_string(workspace.join("a.txt")).unwrap(), "a-original\n");
        assert_eq!(fs::read_to_string(workspace.join("b.txt")).unwrap(), "b-original\n");

        fs::remove_dir_all(&workspace).ok();
    }

    /// include_untracked=true 时恢复会一并移除挡路的未跟踪文件；
    /// 默认（false）保留未跟踪文件（三层契约：TS 传 ?? false，Rust 参数生效）。
    #[test]
    fn test_restore_include_untracked_removes_untracked_files() {
        let workspace = temp_workspace("untracked");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("tracked.txt"), "original\n").unwrap();
        engine.create("baseline").expect("baseline");

        // 修改已跟踪文件 + 新增一个未跟踪文件
        fs::write(workspace.join("tracked.txt"), "modified\n").unwrap();
        fs::write(workspace.join("new-untracked.txt"), "scratch\n").unwrap();

        // 默认（include_untracked=false）：未跟踪文件保留
        let result = git_restore_files_impl(&workspace, &[], None, None);
        assert!(result.ok);
        assert!(workspace.join("new-untracked.txt").exists());
        assert_eq!(
            fs::read_to_string(workspace.join("tracked.txt")).unwrap(),
            "original\n"
        );

        // include_untracked=true：恢复时移除未跟踪文件
        fs::write(workspace.join("tracked.txt"), "modified-again\n").unwrap();
        fs::write(workspace.join("new-untracked.txt"), "scratch\n").unwrap();
        let result = git_restore_files_impl(&workspace, &[], None, Some(true));
        assert!(result.ok);
        assert!(
            !workspace.join("new-untracked.txt").exists(),
            "include_untracked=true 应移除未跟踪文件"
        );
        assert_eq!(
            fs::read_to_string(workspace.join("tracked.txt")).unwrap(),
            "original\n"
        );

        fs::remove_dir_all(&workspace).ok();
    }
}
