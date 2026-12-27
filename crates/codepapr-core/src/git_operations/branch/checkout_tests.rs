use super::*;
use crate::snapshot::SnapshotEngine;
use crate::test_helpers::TestWorkspace;
use std::{fs, path::Path};

mod transaction;

fn fixture() -> (TestWorkspace, String) {
    let ws = TestWorkspace::new("safe-switch");
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    fs::write(ws.file_path("other.txt"), "unchanged").unwrap();
    fs::write(ws.file_path("shared.txt"), "older").unwrap();
    fs::write(ws.file_path("collision"), "older").unwrap();
    let older = engine.create("older").unwrap().sha;
    fs::write(ws.file_path("shared.txt"), "newer").unwrap();
    fs::remove_file(ws.file_path("collision")).unwrap();
    engine.create("newer").unwrap();
    (ws, older)
}

fn switch(ws: &TestWorkspace, older: &str) -> GitOperationResult {
    git_branch_checkout_impl(&ws.path, "older", true, false, Some(older))
}

fn assert_blocked(ws: &TestWorkspace, older: &str) {
    let git = ws.file_path(".CodePapr/git/.git");
    let head = fs::read(git.join("HEAD")).unwrap();
    let index = fs::read(git.join("index")).unwrap();
    let content = fs::read(ws.file_path("shared.txt")).unwrap();
    let result = switch(ws, older);
    assert!(!result.ok, "{}", result.message);
    assert_eq!(fs::read(git.join("HEAD")).unwrap(), head);
    assert!(!git.join("refs/heads/older").exists());
    assert_eq!(fs::read(git.join("index")).unwrap(), index);
    assert_eq!(fs::read(ws.file_path("shared.txt")).unwrap(), content);
    assert!(!git.join("refs/codepapr-backup-before-reset").exists());
}

#[test]
fn unrelated_staging_and_worktree_survive_switch_to_a_different_commit() {
    let (ws, older) = fixture();
    let current = open_repo(&ws.path)
        .unwrap()
        .head()
        .unwrap()
        .shorthand()
        .unwrap()
        .to_owned();
    fs::write(ws.file_path("other.txt"), "staged").unwrap();
    assert!(
        crate::git_operations::stage::git_stage_impl(&ws.path, false, &["other.txt".into()],).ok
    );
    fs::write(ws.file_path("other.txt"), "on disk").unwrap();
    let result = switch(&ws, &older);
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(ws.file_path("shared.txt")).unwrap(), b"older");
    assert_eq!(fs::read(ws.file_path("collision")).unwrap(), b"older");
    assert_eq!(fs::read(ws.file_path("other.txt")).unwrap(), b"on disk");
    let repo = open_repo(&ws.path).unwrap();
    let index = repo.index().unwrap();
    let entry = index.get_path(Path::new("other.txt"), 0).unwrap();
    assert_eq!(repo.find_blob(entry.id).unwrap().content(), b"staged");
    assert_eq!(repo.head().unwrap().shorthand().unwrap(), "older");
    assert!(!repo
        .path()
        .join("refs/codepapr-backup-before-reset")
        .exists());
    let result = git_branch_checkout_impl(&ws.path, &current, false, false, None);
    assert!(result.ok, "{}", result.message);
    assert!(!ws.file_path("collision").exists());
    assert_eq!(fs::read(ws.file_path("shared.txt")).unwrap(), b"newer");
    assert_eq!(fs::read(ws.file_path("other.txt")).unwrap(), b"on disk");
    let repo = open_repo(&ws.path).unwrap();
    let index = repo.index().unwrap();
    assert_eq!(
        index.get_path(Path::new("other.txt"), 0).unwrap().id,
        entry.id
    );
    assert_eq!(repo.head().unwrap().shorthand().unwrap(), current);
}

#[test]
fn checkout_rejects_overlapping_staging_and_same_stat_worktree_edits() {
    for stage in [true, false] {
        let (ws, older) = fixture();
        let path = ws.file_path("shared.txt");
        let mtime = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, "local").unwrap();
        if stage {
            assert!(
                crate::git_operations::stage::git_stage_impl(
                    &ws.path,
                    false,
                    &["shared.txt".into()],
                )
                .ok
            );
            fs::write(&path, "newer").unwrap();
        }
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(mtime)
            .unwrap();
        assert_blocked(&ws, &older);
        assert!(!ws.file_path("collision").exists());
    }
}

#[test]
fn untracked_or_ignored_files_and_directories_cannot_be_replaced() {
    for kind in ["untracked", "ignored", "directory"] {
        let (ws, older) = fixture();
        if kind != "untracked" {
            fs::write(ws.file_path(".gitignore"), "collision\n").unwrap();
        }
        let mut path = ws.file_path("collision");
        if kind == "directory" {
            fs::create_dir(&path).unwrap();
            path.push("local.txt");
        }
        fs::write(&path, "only copy").unwrap();
        assert_blocked(&ws, &older);
        assert_eq!(fs::read(path).unwrap(), b"only copy");
    }
}

#[test]
fn checkout_does_not_publish_a_branch_if_head_or_destination_is_busy() {
    for name in ["HEAD.lock", "refs/heads/older.lock"] {
        let (ws, older) = fixture();
        let lock = ws.file_path(".CodePapr/git/.git").join(name);
        fs::write(&lock, "in use").unwrap();
        assert_blocked(&ws, &older);
        assert_eq!(fs::read(lock).unwrap(), b"in use");
    }
}

#[test]
fn checkout_refuses_to_replace_a_read_only_file() {
    let (ws, older) = fixture();
    let path = ws.file_path("shared.txt");
    let original = fs::metadata(&path).unwrap().permissions();
    let mut readonly = original.clone();
    readonly.set_readonly(true);
    fs::set_permissions(&path, readonly).unwrap();
    assert_blocked(&ws, &older);
    fs::set_permissions(path, original).unwrap();
}

#[test]
fn branch_checkout_never_uses_the_project_git_directory() {
    let ws = TestWorkspace::new("branch-own-git");
    let repo = git2::Repository::init(&ws.path).unwrap();
    let sig = git2::Signature::now("test", "test@localhost").unwrap();
    let tree = repo
        .find_tree(repo.index().unwrap().write_tree().unwrap())
        .unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "own", &tree, &[])
        .unwrap();
    let original = fs::read(repo.path().join("HEAD")).unwrap();
    let result = git_branch_checkout_impl(&ws.path, "new", true, false, None);
    assert!(!result.ok);
    assert!(!repo.path().join("refs/heads/new").exists());
    assert_eq!(fs::read(repo.path().join("HEAD")).unwrap(), original);
}

#[test]
fn checkout_can_restore_an_earlier_spelling_after_a_case_only_rename() {
    let ws = TestWorkspace::new("branch-case");
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    fs::write(ws.file_path("旧 Name.txt"), "before").unwrap();
    let older = engine.create("older").unwrap();
    fs::rename(ws.file_path("旧 Name.txt"), ws.file_path("middle.txt")).unwrap();
    fs::rename(ws.file_path("middle.txt"), ws.file_path("旧 name.txt")).unwrap();
    fs::write(ws.file_path("旧 name.txt"), "after").unwrap();
    engine.create("newer").unwrap();
    let result = switch(&ws, &older.sha);
    assert!(result.ok, "{}", result.message);
    let names = fs::read_dir(&ws.path)
        .unwrap()
        .map(|entry| entry.unwrap().file_name())
        .collect::<Vec<_>>();
    assert!(names.iter().any(|name| name == "旧 Name.txt"), "{names:?}");
    assert!(names.iter().all(|name| name != "旧 name.txt"), "{names:?}");
    assert_eq!(fs::read(ws.file_path("旧 Name.txt")).unwrap(), b"before");
}
