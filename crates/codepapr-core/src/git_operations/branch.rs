use git2::BranchType;
use crate::snapshot::types::{GitBranch, GitOperationResult};
use super::{open_repo, validate_git_ref};

mod switch;
mod switch_index;

/// 校验分支名，与 TS 侧 `assertValidGitBranchName` 对齐，作为纵深防御。
/// 拒绝：空、`@`、以 `-`/`/` 开头、以 `/`/`.`/`.lock` 结尾、含 `..`/`//`/`@{`/`[`/
/// 空白/`~^:?*\\`/控制字符。
fn validate_branch_name(name: &str) -> Result<(), String> {
    let trimmed = name.trim();
    if trimmed.is_empty() {
        return Err("branchName 必须是非空字符串".to_string());
    }
    if trimmed == "@"
        || trimmed.starts_with('-')
        || trimmed.starts_with('/')
        || trimmed.ends_with('/')
        || trimmed.ends_with('.')
        || trimmed.ends_with(".lock")
        || trimmed.contains("..")
        || trimmed.contains("//")
        || trimmed.contains("@{")
        || trimmed.contains('[')
        || trimmed.chars().any(|c| {
            c.is_whitespace() || "~^:?*\\".contains(c) || (c as u32) < 0x20 || c as u32 == 0x7f
        })
    {
        return Err(format!("非法分支名: {}", name));
    }
    Ok(())
}

pub fn git_branch_list_impl(workspace: &std::path::Path) -> Vec<GitBranch> {
    let repo = match open_repo(workspace) {
        Ok(r) => r,
        Err(_) => return vec![],
    };

    let _head_oid = repo.head().ok().and_then(|h| h.target());

    let mut result = Vec::new();
    if let Ok(branches) = repo.branches(Some(BranchType::Local)) {
        for branch_entry in branches {
            let (branch, _bt) = match branch_entry { Ok(b) => b, Err(_) => continue };
            let name = branch.name().ok().flatten().unwrap_or("").to_string();
            let is_current = branch.is_head();
            let target_sha = branch.get().target()
                .map(|oid| oid.to_string())
                .unwrap_or_default();
            result.push(GitBranch {
                name, is_current, is_remote: false, target_sha,
            });
        }
    }

    result
}

pub fn git_branch_checkout_impl(
    workspace: &std::path::Path,
    branch_name: &str,
    create: bool,
    create_if_missing: bool,
    start_point: Option<&str>,
) -> GitOperationResult {
    let fail = |message| super::operation_result("branch_checkout", Err(message));
    if let Err(error) = validate_branch_name(branch_name) {
        return fail(error);
    }
    let result = checkout(workspace, branch_name, create, create_if_missing, start_point)
        .map(|()| format!("已切换到分支 {branch_name}"));
    super::operation_result("branch_checkout", result)
}

fn checkout(
    workspace: &std::path::Path,
    name: &str,
    create: bool,
    create_if_missing: bool,
    start_point: Option<&str>,
) -> Result<(), String> {
    // This operation has always required the independent snapshot repository.
    // Never switch an enclosing project discovered from a nested workspace.
    let (repo, _lease) = crate::snapshot::shadow::open_for_update(workspace)?;
    crate::snapshot::shadow::require_idle(repo.path())?;
    if !git2::Branch::name_is_valid(name).map_err(|e| e.to_string())? {
        return Err(format!("非法分支名: {name}"));
    }

    let ref_name = format!("refs/heads/{name}");
    let mut refs = repo.transaction().map_err(|e| e.to_string())?;
    refs.lock_ref("HEAD").map_err(|e| format!("锁定 HEAD 失败: {e}"))?;
    refs.lock_ref(&ref_name).map_err(|e| format!("锁定分支 {name} 失败: {e}"))?;
    let current = repo.head().and_then(|head| head.peel_to_commit()).map_err(|e| e.to_string())?;
    let target = match repo.find_branch(name, BranchType::Local) {
        Ok(_) if create => return Err(format!("create branch: 分支 {name} 已存在")),
        Ok(branch) => branch.get().peel_to_commit().map_err(|e| e.to_string())?,
        Err(e) if e.code() == git2::ErrorCode::NotFound && (create || create_if_missing) => {
            let start = start_point.unwrap_or("HEAD");
            validate_git_ref(start, "startPoint")?;
            let commit = repo.revparse_single(start).and_then(|obj| obj.peel_to_commit())
                .map_err(|e| format!("resolve startPoint {start}: {}", e.message()))?;
            refs.set_target(&ref_name, commit.id(), None, "create branch")
                .map_err(|e| format!("创建分支 {name} 失败: {e}"))?;
            commit
        }
        Err(e) => return Err(format!("branch not found: {}", e.message())),
    };
    refs.set_symbolic_target("HEAD", &ref_name, None, "switch branch")
        .map_err(|e| format!("设置分支失败: {e}"))?;

    // An identical tree must leave both the worktree and index alone.
    let publish = || refs.commit().map_err(|e| format!("更新分支引用失败: {e}"));
    if current.tree_id() == target.tree_id() {
        return publish();
    }
    switch::apply(&repo, workspace, &current, &target, publish)
}

pub async fn git_branch_list(workspace_path: String) -> Vec<GitBranch> {
    // git2 分支遍历是重阻塞操作，放阻塞线程池，别卡 tokio 共享 runtime。
    crate::shared::run_blocking_workspace_task(move || -> Result<Vec<GitBranch>, String> {
        let workspace = std::path::PathBuf::from(workspace_path);
        Ok(crate::shared::with_workspace_git_read_lock(&workspace, || {
            git_branch_list_impl(&workspace)
        }))
    })
    .await
    .unwrap_or_default()
}

pub async fn git_branch_checkout(
    workspace_path: String,
    branch_name: String,
    create: Option<bool>,
    create_if_missing: Option<bool>,
    start_point: Option<String>,
) -> GitOperationResult {
    // git2 切换分支是重阻塞操作，放阻塞线程池，别卡 tokio 共享 runtime。
    // 写锁覆盖冲突检查、工作树切换与发布引用。
    crate::shared::run_blocking_workspace_task(move || -> Result<GitOperationResult, String> {
        let workspace = std::path::PathBuf::from(workspace_path);
        Ok(crate::shared::with_workspace_git_write_lock(&workspace, || {
            git_branch_checkout_impl(
                &workspace, &branch_name,
                create.unwrap_or(false),
                create_if_missing.unwrap_or(true),
                start_point.as_deref(),
            )
        }))
    })
    .await
    .unwrap_or_else(|err| GitOperationResult {
        ok: false,
        action: "branch-checkout".to_string(),
        message: err,
        backup_ref: None,
    })
}

#[cfg(test)]
mod checkout_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "codepapr-branch-{label}-{}",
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
    fn test_validate_branch_name_accepts_valid() {
        assert!(validate_branch_name("main").is_ok());
        assert!(validate_branch_name("feature/foo").is_ok());
        assert!(validate_branch_name("release-1.0").is_ok());
        assert!(validate_branch_name("bugfix/fix-123").is_ok());
    }

    #[test]
    fn test_validate_branch_name_rejects_invalid() {
        // 回归 #8：Tauri 命令缺少分支名校验，恶意/异常 agent 可传特殊字符。
        assert!(validate_branch_name("").is_err());
        assert!(validate_branch_name("   ").is_err());
        assert!(validate_branch_name("@").is_err());
        assert!(validate_branch_name("-foo").is_err());
        assert!(validate_branch_name("/foo").is_err());
        assert!(validate_branch_name("foo/").is_err());
        assert!(validate_branch_name("foo.").is_err());
        assert!(validate_branch_name("foo.lock").is_err());
        assert!(validate_branch_name("foo..bar").is_err());
        assert!(validate_branch_name("foo//bar").is_err());
        assert!(validate_branch_name("foo@{bar").is_err());
        assert!(validate_branch_name("foo[bar").is_err());
        assert!(validate_branch_name("foo bar").is_err());
        assert!(validate_branch_name("foo*bar").is_err());
        assert!(validate_branch_name("foo?bar").is_err());
        assert!(validate_branch_name("foo\\bar").is_err());
    }

    /// 回归 #8：调用 git_branch_checkout_impl 时，非法分支名应被拒绝在 Tauri 命令层，
    /// 不应到达 libgit2。
    #[test]
    fn test_branch_checkout_rejects_invalid_name_at_impl_layer() {
        let workspace = temp_workspace("reject");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        let result = git_branch_checkout_impl(&workspace, "bad name", false, true, None);
        assert!(!result.ok, "非法分支名必须被拒绝");
        assert!(result.message.contains("非法分支名"), "错误消息应说明非法分支名");

        let result = git_branch_checkout_impl(&workspace, "-leading-dash", false, true, None);
        assert!(!result.ok, "以 - 开头的分支名必须被拒绝");

        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn test_branch_checkout_create_and_switch() {
        let workspace = temp_workspace("create");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "a\n").unwrap();
        engine.create("baseline").expect("baseline");

        let result = git_branch_checkout_impl(
            &workspace,
            "feature/test",
            false,  // 不强制 create
            true,   // create_if_missing=true
            None,   // start_point=None
        );
        assert!(result.ok, "创建并切换分支应成功: {}", result.message);

        let branches = git_branch_list_impl(&workspace);
        assert!(
            branches.iter().any(|b| b.name == "feature/test"),
            "新分支应在列表中: {:?}", branches.iter().map(|b| &b.name).collect::<Vec<_>>()
        );

        fs::remove_dir_all(&workspace).ok();
    }

    /// 索引锁定时，既不能把 HEAD 指向新分支，也不能创建目标分支。
    #[test]
    fn test_branch_checkout_abort_leaves_head_untouched_when_index_locked() {
        let workspace = temp_workspace("backup-fail");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "a\n").unwrap();
        engine.create("baseline").expect("baseline");

        let repo = git2::Repository::open(workspace.join(".CodePapr/git")).unwrap();
        let original_branch = repo
            .head()
            .unwrap()
            .shorthand()
            .unwrap_or("")
            .to_string();
        drop(repo);

        // 新鲜的 index.lock 不得被清理。
        let lock_path = workspace.join(".CodePapr/git/.git/index.lock");
        fs::write(&lock_path, "locked").unwrap();

        let result = git_branch_checkout_impl(&workspace, "feature/x", false, true, None);
        assert!(!result.ok, "索引锁定时必须中止切换: {}", result.message);
        assert!(result.message.contains("index"), "{}", result.message);

        let repo = git2::Repository::open(workspace.join(".CodePapr/git")).unwrap();
        assert_eq!(
            repo.head().unwrap().shorthand().unwrap_or(""),
            original_branch,
            "中止切换后 HEAD 必须仍在原分支"
        );
        assert!(repo.find_branch("feature/x", BranchType::Local).is_err());
        drop(repo);
        assert_eq!(fs::read_to_string(workspace.join("a.txt")).unwrap(), "a\n");

        fs::remove_file(&lock_path).ok();
        fs::remove_dir_all(&workspace).ok();
    }

    /// 回归 #12：创建分支不覆盖本地未提交工作，也不顶掉上次可用的备份。
    #[test]
    fn test_branch_checkout_with_dirty_worktree_keeps_changes() {
        let workspace = temp_workspace("dirty");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();
        fs::write(workspace.join("a.txt"), "a\n").unwrap();
        engine.create("baseline").expect("baseline");

        fs::write(workspace.join("a.txt"), "staged\n").unwrap();
        assert!(crate::git_operations::stage::git_stage_impl(
            &workspace, false, &["a.txt".into()],
        ).ok);
        let git = workspace.join(".CodePapr/git/.git");
        let previous = crate::snapshot::RestoreEngine::new(&workspace).backup_current_state().unwrap();
        let index = fs::read(git.join("index")).unwrap();
        fs::write(workspace.join("a.txt"), "a-modified\n").unwrap();
        fs::write(workspace.join("b.txt"), "b\n").unwrap();

        let result = git_branch_checkout_impl(
            &workspace,
            "feature/dirty",
            false,
            true,
            None,
        );
        assert!(result.ok, "切换应成功: {}", result.message);
        assert_eq!(fs::read(workspace.join("a.txt")).unwrap(), b"a-modified\n");
        assert_eq!(fs::read(workspace.join("b.txt")).unwrap(), b"b\n");
        assert_eq!(fs::read(git.join("index")).unwrap(), index);
        assert!(result.backup_ref.is_none());
        assert_eq!(fs::read_to_string(git.join("refs/codepapr-backup-before-reset")).unwrap().trim(), previous);

        fs::remove_dir_all(&workspace).ok();
    }
}
