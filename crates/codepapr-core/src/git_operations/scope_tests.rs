use super::{
    branch::{git_branch_checkout_impl, git_branch_list_impl},
    commit::git_commit_impl,
    diff::git_diff_impl,
    restore_files::git_restore_files_impl,
    stage::git_stage_impl,
    status::git_status_impl,
};
use crate::{snapshot::RestoreEngine, test_helpers::TestWorkspace};
use git2::Repository;
use std::{fs, path::Path};

const SUB: &str = "子 [ab]";
const INSIDE: &str = "子 [ab]/edit.txt";
const DELETE: &str = "子 [ab]/delete.txt";
const OUTSIDE: &str = "edit.txt";
const SIBLING: &str = "子 a/other.txt";

fn fixture() -> (TestWorkspace, Repository) {
    let ws = TestWorkspace::new("git-scope");
    let repo = Repository::init(&ws.path).unwrap();
    let mut index = repo.index().unwrap();
    for path in [INSIDE, DELETE, OUTSIDE, SIBLING] {
        fs::create_dir_all(ws.file_path(path).parent().unwrap()).unwrap();
        fs::write(ws.file_path(path), format!("before {path}")).unwrap();
        index.add_path(Path::new(path)).unwrap();
    }
    let id = index.write_tree().unwrap();
    let sig = git2::Signature::now("fixture", "fixture@local.invalid").unwrap();
    repo.commit(
        Some("HEAD"),
        &sig,
        &sig,
        "base",
        &repo.find_tree(id).unwrap(),
        &[],
    )
    .unwrap();
    for path in [OUTSIDE, SIBLING] {
        fs::write(ws.file_path(path), "parent staging").unwrap();
        index.add_path(Path::new(path)).unwrap();
        fs::write(ws.file_path(path), "parent worktree").unwrap();
    }
    index.write().unwrap();
    (ws, repo)
}

fn parent_untouched(ws: &TestWorkspace, repo: &Repository) {
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    let mut index = repo.index().unwrap();
    index.read(true).unwrap();
    for name in [OUTSIDE, SIBLING] {
        let id = tree.get_path(Path::new(name)).unwrap().id();
        assert_eq!(
            repo.find_blob(id).unwrap().content(),
            format!("before {name}").as_bytes()
        );
        let staged = index.get_path(Path::new(name), 0).unwrap();
        assert_eq!(
            repo.find_blob(staged.id).unwrap().content(),
            b"parent staging"
        );
        assert_eq!(fs::read(ws.file_path(name)).unwrap(), b"parent worktree");
    }
}

#[test]
fn nested_commit_only_updates_the_selected_workspace() {
    for all in [true, false] {
        let (ws, repo) = fixture();
        let sub = ws.file_path(SUB);
        let config = fs::read(repo.path().join("config")).unwrap();
        fs::write(ws.file_path(INSIDE), "subproject").unwrap();
        fs::write(sub.join("new"), "new").unwrap();
        fs::remove_file(ws.file_path(DELETE)).unwrap();
        if !all {
            let stage = git_stage_impl(&sub, true, &[]);
            assert!(stage.ok, "{}", stage.message);
            fs::write(ws.file_path(INSIDE), "later edit").unwrap();
        }
        let result = git_commit_impl(&sub, "only subproject", all, &[], false);
        assert!(result.ok, "{}", result.message);
        parent_untouched(&ws, &repo);
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        let id = tree.get_path(Path::new(INSIDE)).unwrap().id();
        assert_eq!(repo.find_blob(id).unwrap().content(), b"subproject");
        assert!(tree.get_path(Path::new(DELETE)).is_err());
        assert!(tree.get_path(Path::new("子 [ab]/new")).is_ok());
        assert_eq!(fs::read(repo.path().join("config")).unwrap(), config);
        assert!(!git_commit_impl(&sub, "nothing else staged here", false, &[], false).ok);
    }
}

#[test]
fn nested_status_and_diff_return_paths_that_work_for_stage() {
    let (ws, repo) = fixture();
    let sub = ws.file_path(SUB);
    fs::write(ws.file_path(INSIDE), "nested contents").unwrap();
    let status = git_status_impl(&sub);
    assert_eq!(status.entries.len(), 1, "{status:?}");
    assert_eq!(status.entries[0].path, "edit.txt");
    let paths = [status.entries[0].path.clone()];
    for specs in [paths.as_slice(), &[][..]] {
        let diff = git_diff_impl(&sub, false, specs);
        assert!(diff.available, "{diff:?}");
        assert_eq!(diff.files.len(), 1);
        assert_eq!(diff.files[0].path, "edit.txt");
        assert!(diff.diff.contains("nested contents"), "{}", diff.diff);
        assert!(!diff.diff.contains("parent worktree"));
    }
    assert!(git_stage_impl(&sub, false, &paths).ok);
    let staged = git_diff_impl(&sub, true, &["*.txt".into()]);
    assert_eq!(staged.files.len(), 1, "{staged:?}");
    assert_eq!(staged.files[0].path, "edit.txt");
    assert!(!staged.diff.contains("parent staging"));
    assert!(git_commit_impl(&sub, "selected", false, &paths, false).ok);
    parent_untouched(&ws, &repo);
}

#[test]
fn scoped_commit_refuses_merges_and_preserves_parent_metadata() {
    let (ws, repo) = fixture();
    let head = repo.head().unwrap().target().unwrap();
    let config = fs::read(repo.path().join("config")).unwrap();
    let index = fs::read(repo.path().join("index")).unwrap();
    fs::write(repo.path().join("MERGE_HEAD"), format!("{head}\n")).unwrap();
    fs::write(ws.file_path(INSIDE), "local").unwrap();
    assert!(!git_commit_impl(&ws.file_path(SUB), "partial merge", true, &[], false).ok);
    assert_eq!(repo.head().unwrap().target(), Some(head));
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), index);
    assert_eq!(fs::read(repo.path().join("config")).unwrap(), config);
}

#[test]
fn no_shadow_branch_and_restore_cannot_mutate_the_parent_repository() {
    let (ws, repo) = fixture();
    let sub = ws.file_path(SUB);
    let head = repo.head().unwrap().target().unwrap();
    let index = fs::read(repo.path().join("index")).unwrap();
    fs::write(ws.file_path(INSIDE), "local").unwrap();
    assert!(git_branch_list_impl(&sub).iter().any(|b| b.is_current));
    assert!(!git_branch_checkout_impl(&sub, "other", true, false, None).ok);
    assert!(!git_restore_files_impl(&sub, &[], None, Some(true)).ok);
    assert!(RestoreEngine::new(&sub).execute("HEAD").is_err());
    assert_eq!(repo.head().unwrap().target(), Some(head));
    assert!(repo.find_reference("refs/heads/other").is_err());
    assert_eq!(fs::read(repo.path().join("index")).unwrap(), index);
    assert_eq!(fs::read(ws.file_path(INSIDE)).unwrap(), b"local");
    parent_untouched(&ws, &repo);
}

#[test]
fn nested_first_commit_and_detached_commit_preserve_sibling_staging() {
    let ws = TestWorkspace::new("git-first");
    let repo = Repository::init(&ws.path).unwrap();
    let sub = ws.file_path(SUB);
    fs::create_dir(&sub).unwrap();
    fs::write(ws.file_path(OUTSIDE), "pending").unwrap();
    assert!(git_stage_impl(&ws.path, false, &[OUTSIDE.into()]).ok);
    fs::write(ws.file_path(INSIDE), "first").unwrap();
    let first = git_commit_impl(&sub, "first", true, &[], false);
    assert!(first.ok, "{}", first.message);
    let head = repo.head().unwrap();
    let id = head.target().unwrap();
    repo.set_head_detached(id).unwrap();
    fs::write(ws.file_path(INSIDE), "next").unwrap();
    let next = git_commit_impl(&sub, "next", true, &[], false);
    assert!(next.ok, "{}", next.message);
    assert!(repo.head_detached().unwrap());
    assert_eq!(repo.refname_to_id(head.name().unwrap()).unwrap(), id);
    let commit = repo.head().unwrap().peel_to_commit().unwrap();
    assert_eq!(commit.parent_id(0).unwrap(), id);
    assert!(commit.tree().unwrap().get_path(Path::new(OUTSIDE)).is_err());
    assert!(repo
        .index()
        .unwrap()
        .get_path(Path::new(OUTSIDE), 0)
        .is_some());
}

#[test]
fn busy_ref_cannot_consume_staged_work_on_commit_failure() {
    for all in [true, false] {
        let (ws, repo) = fixture();
        let sub = ws.file_path(SUB);
        fs::write(ws.file_path(INSIDE), "preserve this staging").unwrap();
        let paths = ["edit.txt".to_string()];
        assert!(git_stage_impl(&sub, false, &paths).ok);
        fs::write(ws.file_path(INSIDE), "later edit").unwrap();
        let head = repo.head().unwrap();
        let before = fs::read(repo.path().join("index")).unwrap();
        for lock in [
            "index.lock".into(),
            "HEAD.lock".into(),
            format!("{}.lock", head.name().unwrap()),
        ] {
            let path = repo.path().join(lock);
            fs::write(&path, "busy").unwrap();
            let result = git_commit_impl(
                &sub,
                "try commit",
                all,
                if all { &[] } else { &paths },
                false,
            );
            assert!(!result.ok, "{result:?} while {path:?} is locked");
            assert_eq!(repo.head().unwrap().target(), head.target());
            assert!(fs::read(repo.path().join("index")).unwrap() == before);
            assert_eq!(fs::read(&path).unwrap(), b"busy");
            fs::remove_file(path).unwrap();
        }
        assert!(git_commit_impl(&sub, "retry staged only", false, &[], false).ok);
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        let id = tree.get_path(Path::new(INSIDE)).unwrap().id();
        assert_eq!(
            repo.find_blob(id).unwrap().content(),
            b"preserve this staging"
        );
        assert_eq!(fs::read(ws.file_path(INSIDE)).unwrap(), b"later edit");
        parent_untouched(&ws, &repo);
    }
}
