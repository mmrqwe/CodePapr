use std::path::Path;

use super::{
    ensure_signature, operation_result, publish::Head, scope::Scope, stage, validate_pathspecs,
};
use crate::snapshot::types::GitOperationResult;

pub fn git_commit_impl(
    workspace: &Path,
    message: &str,
    stage_all: bool,
    pathspecs: &[String],
    allow_empty: bool,
) -> GitOperationResult {
    let result = Scope::open(workspace, true).and_then(|scope| {
        scope.write(|| commit(&scope, message, stage_all, pathspecs, allow_empty))
    });
    operation_result("commit", result)
}

fn commit(
    scope: &Scope<'_>,
    message: &str,
    stage_all: bool,
    pathspecs: &[String],
    allow_empty: bool,
) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("commit message 不能为空".into());
    }
    validate_pathspecs(pathspecs)?;
    let repo = &scope.repo;
    if repo.state() != git2::RepositoryState::Clean {
        return Err("Git 仓库正在合并、变基或处理其他操作，请先完成该操作".into());
    }
    let signature = ensure_signature(repo)?;
    let head = Head::read(repo).map_err(|e| format!("HEAD: {}", e.message()))?;
    let parent = head.parent.as_ref();
    let mut index = repo
        .index()
        .map_err(|e| format!("index: {}", e.message()))?;
    if index.has_conflicts() {
        return Err("暂存区有未解决的冲突，请先处理冲突".into());
    }
    if stage_all {
        stage::stage_all(scope, &mut index)?;
    }
    let selection = if !stage_all && !pathspecs.is_empty() {
        Some(stage::stage_paths(scope, &mut index, pathspecs)?)
    } else if scope.nested() {
        // A staged-only commit has the same workspace boundary as stage-all.
        // Leave pre-existing staged changes in the parent available to its owner.
        let tree = parent
            .map(|p| p.tree())
            .transpose()
            .map_err(|e| e.to_string())?;
        let mut opts = git2::DiffOptions::new();
        opts.disable_pathspec_match(true)
            .pathspec(scope.prefix.as_path());
        let diff = repo
            .diff_tree_to_index(tree.as_ref(), Some(&index), Some(&mut opts))
            .map_err(|e| e.to_string())?;
        let mut paths = Vec::new();
        for delta in diff.deltas() {
            let path = delta.new_file().path().ok_or("无法读取暂存路径")?;
            if path.starts_with(&scope.prefix) {
                paths.push(path.to_owned());
            }
        }
        Some(paths)
    } else {
        None
    };
    let tree_oid = if let Some(paths) = selection {
        // 选择性提交分两份索引：真实索引只更新选中的路径，其余暂存内容原样保留；
        // 内存索引从 HEAD 开始，只叠加选中路径，避免把此前暂存的其它文件带进提交。
        let mut selected = git2::Index::new().map_err(|e| e.to_string())?;
        if let Some(head) = parent {
            let tree = head
                .tree()
                .map_err(|e| format!("HEAD tree: {}", e.message()))?;
            selected
                .read_tree(&tree)
                .map_err(|e| format!("read_tree: {}", e.message()))?;
        }
        for path in paths {
            match index.get_path(&path, 0) {
                Some(entry) => selected.add(&entry),
                None => selected.remove_path(&path),
            }
            .map_err(|e| format!("选择提交路径 {} 失败: {}", path.display(), e.message()))?;
        }
        selected.write_tree_to(repo)
    } else {
        index.write_tree()
    }
    .map_err(|e| format!("write_tree: {}", e.message()))?;

    let tree = repo
        .find_tree(tree_oid)
        .map_err(|e| format!("find_tree: {}", e.message()))?;
    if !allow_empty && parent.map_or_else(|| tree.is_empty(), |head| tree.id() == head.tree_id()) {
        return Err("没有改动可提交（可用 allowEmpty 跳过此检查）".into());
    }
    let write_index = (stage_all || !pathspecs.is_empty()).then_some(&mut index);
    let commit = head
        .publish(&tree, &signature, message, write_index)
        .map_err(|e| format!("commit: {}", e.message()))?;
    Ok(format!("已创建提交 {}", &commit.id().to_string()[..7]))
}

pub async fn git_commit(
    workspace_path: String,
    message: String,
    stage_all: Option<bool>,
    pathspecs: Option<Vec<String>>,
    allow_empty: Option<bool>,
) -> GitOperationResult {
    // git2 提交是重阻塞操作，放阻塞线程池，别卡 tokio 共享 runtime。
    // 写锁：选择性提交会同时操作真实索引和临时提交树，
    // 中途被其它写者插入会提交错误的树。
    crate::shared::run_blocking_workspace_task(move || -> Result<GitOperationResult, String> {
        let pathspecs = super::requested_paths(pathspecs)?;
        let workspace = std::path::PathBuf::from(workspace_path);
        Ok(crate::shared::with_workspace_git_write_lock(
            &workspace,
            || {
                git_commit_impl(
                    &workspace,
                    &message,
                    stage_all.unwrap_or(false),
                    &pathspecs,
                    allow_empty.unwrap_or(false),
                )
            },
        ))
    })
    .await
    .unwrap_or_else(|err| GitOperationResult {
        ok: false,
        action: "commit".to_string(),
        message: err,
        backup_ref: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use std::fs;

    fn temp_workspace(label: &str) -> std::path::PathBuf {
        let mut path = std::env::temp_dir();
        let unique = format!(
            "codepapr-commit-{label}-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        );
        path.push(unique);
        fs::create_dir_all(&path).unwrap();
        path
    }

    /// 回归 #3：先 stage 文件 A，然后 commit(pathspecs=[B]) 不应把 A 带入提交。
    /// 旧实现不清空 index，A 残留的 staged 状态会污染只提交 B 的意图。
    #[test]
    fn test_selective_commit_excludes_prior_staged_content() {
        let workspace = temp_workspace("selective");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("a.txt"), "a-v1\n").unwrap();
        fs::write(workspace.join("b.txt"), "b-v1\n").unwrap();
        engine.create("baseline").expect("baseline");

        // 修改两个文件
        fs::write(workspace.join("a.txt"), "a-v2\n").unwrap();
        fs::write(workspace.join("b.txt"), "b-v2\n").unwrap();

        // 先 stage a.txt（模拟 agent 调用 git(action: stage, pathspecs: ['a.txt'])）
        let stage_a =
            super::super::stage::git_stage_impl(&workspace, false, &["a.txt".to_string()]);
        assert!(
            stage_a.ok,
            "stage a.txt should succeed: {}",
            stage_a.message
        );
        fs::write(workspace.join("a.txt"), "a-v3\n").unwrap();

        // 现在只 commit b.txt
        let commit_result =
            git_commit_impl(&workspace, "only b", false, &["b.txt".to_string()], false);
        assert!(
            commit_result.ok,
            "commit should succeed: {}",
            commit_result.message
        );

        // 验证：最新提交里应该只有 b.txt 的改动，a.txt 不在提交内
        let repo = git2::Repository::open(workspace.join(".CodePapr/git")).unwrap();
        let head = repo.head().unwrap();
        let head_commit = repo.find_commit(head.target().unwrap()).unwrap();
        let parent = head_commit.parent(0).unwrap();
        let diff = repo
            .diff_tree_to_tree(
                Some(&parent.tree().unwrap()),
                Some(&head_commit.tree().unwrap()),
                None,
            )
            .unwrap();

        let changed_paths: Vec<String> = diff
            .deltas()
            .map(|d| {
                d.new_file()
                    .path()
                    .or_else(|| d.old_file().path())
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_default()
            })
            .collect();

        assert!(
            changed_paths.iter().any(|p| p == "b.txt"),
            "b.txt 应该在提交里, got {:?}",
            changed_paths
        );
        assert!(
            !changed_paths.iter().any(|p| p == "a.txt"),
            "a.txt 不应混入本次选择性提交 (bug #3 回归), got {:?}",
            changed_paths
        );
        let index = repo.index().unwrap();
        let staged = index.get_path(std::path::Path::new("a.txt"), 0).unwrap();
        assert_eq!(repo.find_blob(staged.id).unwrap().content(), b"a-v2\n");
        assert_eq!(fs::read(workspace.join("a.txt")).unwrap(), b"a-v3\n");

        fs::remove_dir_all(&workspace).ok();
    }

    #[test]
    fn selective_commit_can_include_a_previously_staged_deletion() {
        let ws = crate::test_helpers::TestWorkspace::new("selective-prestaged-delete");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        fs::write(ws.file_path("old.txt"), "old").unwrap();
        fs::write(ws.file_path("keep.txt"), "keep").unwrap();
        engine.create("base").unwrap();
        fs::remove_file(ws.file_path("old.txt")).unwrap();
        let paths = ["old.txt".to_string()];
        assert!(stage::git_stage_impl(&ws.path, false, &paths).ok);
        let result = git_commit_impl(&ws.path, "remove", false, &paths, false);
        assert!(result.ok, "{}", result.message);
        let repo = super::super::open_repo(&ws.path).unwrap();
        let head = repo.head().unwrap().peel_to_tree().unwrap();
        assert!(head.get_name("old.txt").is_none());
        assert!(head.get_name("keep.txt").is_some());
    }

    #[test]
    fn test_commit_stage_all_path() {
        let workspace = temp_workspace("stage_all");
        let engine = SnapshotEngine::new(&workspace);
        engine.ensure();

        fs::write(workspace.join("x.txt"), "x-v1\n").unwrap();
        engine.create("baseline").expect("baseline");
        fs::write(workspace.join("x.txt"), "x-v2\n").unwrap();
        fs::write(workspace.join("y.txt"), "y-v1\n").unwrap();

        let result = git_commit_impl(&workspace, "all changes", true, &[], false);
        assert!(
            result.ok,
            "commit stage_all should succeed: {}",
            result.message
        );

        fs::remove_dir_all(&workspace).ok();
    }
}
