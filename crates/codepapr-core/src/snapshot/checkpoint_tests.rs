use super::{shadow, snapshot_create_blocking, RestoreEngine, SnapshotEngine};
use crate::git_operations::{commit::git_commit_impl, stage::git_stage_impl};
use crate::test_helpers::TestWorkspace;
use git2::{Oid, Repository};
use std::fs;
use std::path::Path;

mod disk;

fn stage(ws: &TestWorkspace, paths: &[&str]) {
    let paths: Vec<_> = paths.iter().map(|p| p.to_string()).collect();
    let result = git_stage_impl(&ws.path, false, &paths);
    assert!(result.ok, "{}", result.message);
}

fn index_tree(ws: &TestWorkspace) -> Oid {
    shadow::open(&ws.path)
        .unwrap()
        .index()
        .unwrap()
        .write_tree()
        .unwrap()
}

fn commit_staged(ws: &TestWorkspace, expected: Oid) {
    let result = git_commit_impl(&ws.path, "staged only", false, &[], false);
    assert!(result.ok, "{}", result.message);
    let repo = shadow::open(&ws.path).unwrap();
    assert_eq!(
        repo.head().unwrap().peel_to_commit().unwrap().tree_id(),
        expected
    );
}

#[test]
fn checkpoint_and_undo_preserve_staged_edits_additions_and_deletions() {
    let ws = TestWorkspace::new("cp-staged");
    let project = Repository::init(&ws.path).unwrap();
    let mut user_index = project.index().unwrap();
    fs::write(ws.file_path("a"), "user Git index").unwrap();
    user_index.add_path(Path::new("a")).unwrap();
    user_index.write().unwrap();
    let user_state = || ["HEAD", "index"].map(|name| fs::read(project.path().join(name)).unwrap());
    let original_git = user_state();
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    for name in ["a", "b", "c", "unchanged"] {
        fs::write(ws.file_path(name), "baseline").unwrap();
    }
    let base = snapshots.create("before edits").unwrap();
    for name in ["a", "b", "new"] {
        fs::write(ws.file_path(name), format!("staged {name}")).unwrap();
    }
    fs::remove_file(ws.file_path("c")).unwrap();
    stage(&ws, &["a", "b", "c", "new"]);
    let staged = index_tree(&ws);
    for name in ["b", "new"] {
        fs::remove_file(ws.file_path(name)).unwrap();
    }
    fs::write(ws.file_path("a"), "later edit").unwrap();
    fs::write(ws.file_path("c"), "restored on disk").unwrap();
    let latest = snapshot_create_blocking(&ws.workspace_arg(), "auto")
        .unwrap()
        .unwrap();
    assert_eq!(latest.file_count, 3);
    assert_eq!(latest.skipped_count, 0);
    assert_eq!(index_tree(&ws), staged);
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    for (path, text) in [
        ("a", "later edit"),
        ("c", "restored on disk"),
        ("unchanged", "baseline"),
    ] {
        let id = tree.get_path(Path::new(path)).unwrap().id();
        assert_eq!(repo.find_blob(id).unwrap().content(), text.as_bytes());
    }
    assert_eq!(snapshots.create("again").unwrap().sha, latest.sha);
    assert_eq!(index_tree(&ws), staged);
    let restore = RestoreEngine::new(&ws.path);
    let backup = restore.execute(&base.sha).unwrap().backup_sha.unwrap();
    assert_eq!(fs::read(ws.file_path("a")).unwrap(), b"baseline");
    restore.undo(Some(&backup)).unwrap();
    assert_eq!(snapshots.head_sha().unwrap(), latest.sha);
    assert_eq!(index_tree(&ws), staged);
    commit_staged(&ws, staged);
    assert_eq!(fs::read(ws.file_path("a")).unwrap(), b"later edit");
    assert_eq!(fs::read(ws.file_path("c")).unwrap(), b"restored on disk");
    assert!(!ws.file_path("b").exists());
    assert!(!ws.file_path("new").exists());
    assert_eq!(user_state(), original_git);
    assert!(project.references().unwrap().next().is_none());
}

#[test]
fn checkpoint_keeps_only_user_staging_and_skips_redundant_snapshots() {
    let ws = TestWorkspace::new("cp-select");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("edit"), "initial").unwrap();
    let base = snapshots.create("base").unwrap();
    fs::write(ws.file_path("edit"), "staged").unwrap();
    stage(&ws, &["edit"]);
    let staged = index_tree(&ws);
    fs::write(ws.file_path("edit"), "initial").unwrap();
    assert_eq!(snapshots.create("same tree").unwrap().sha, base.sha);
    assert_eq!(index_tree(&ws), staged);
    fs::write(ws.file_path("unrelated"), "unstaged edit").unwrap();
    snapshots.create("new file on disk").unwrap();
    let result = git_commit_impl(&ws.path, "staged only", false, &[], false);
    assert!(result.ok, "{}", result.message);
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    for (name, text) in [("edit", "staged"), ("unrelated", "unstaged edit")] {
        let id = tree.get_path(Path::new(name)).unwrap().id();
        assert_eq!(repo.find_blob(id).unwrap().content(), text.as_bytes());
    }
    assert_eq!(fs::read(ws.file_path("edit")).unwrap(), b"initial");
}

#[test]
fn staged_only_commit_survives_last_file_removed_before_checkpoint() {
    let ws = TestWorkspace::new("cp-empty");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("a"), "only copy").unwrap();
    stage(&ws, &["a"]);
    let staged = index_tree(&ws);
    fs::remove_file(ws.file_path("a")).unwrap();
    assert!(snapshot_create_blocking(&ws.workspace_arg(), "auto")
        .unwrap()
        .is_none());
    commit_staged(&ws, staged);
    assert!(!ws.file_path("a").exists());
}

#[test]
fn checkpoint_does_not_consume_staging_or_rewrite_index_when_ref_is_locked() {
    let ws = TestWorkspace::new("cp-busy");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("a"), "staged").unwrap();
    stage(&ws, &["a"]);
    fs::write(ws.file_path("a"), "later").unwrap();
    let repo = shadow::open(&ws.path).unwrap();
    let head = repo.head().unwrap();
    let index = repo.path().join("index");
    let before = fs::read(&index).unwrap();
    let lock = repo.path().join(format!("{}.lock", head.name().unwrap()));
    fs::write(&lock, b"busy").unwrap();
    assert!(snapshots.create("busy").is_err());
    assert_eq!(repo.head().unwrap().target(), head.target());
    assert_eq!(fs::read(&index).unwrap(), before);
    assert_eq!(fs::read(&lock).unwrap(), b"busy");
    fs::remove_file(lock).unwrap();
    snapshots.create("retry").unwrap();
}

#[test]
fn unreadable_exclusions_cannot_masquerade_as_empty_workspace() {
    let ws = TestWorkspace::new("cp-ignore");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("a"), "protected").unwrap();
    let rules = ws.file_path(".CodePapr/git/.git/info/exclude");
    let valid = fs::read(&rules).unwrap();
    fs::write(&rules, [0xff, 0xfe, 0xff]).unwrap();
    let result = snapshot_create_blocking(&ws.workspace_arg(), "auto");
    assert!(result.is_err(), "{result:?}");
    for _ in 0..2 {
        let ensure = snapshots.ensure();
        assert!(!ensure.ready && !ensure.rebuilt, "{ensure:?}");
        assert_eq!(fs::read(&rules).unwrap(), [0xff, 0xfe, 0xff]);
    }
    fs::write(&rules, valid).unwrap();
    assert!(snapshot_create_blocking(&ws.workspace_arg(), "retry")
        .unwrap()
        .is_some());
}

#[cfg(windows)]
#[test]
fn locked_work_file_cannot_produce_a_partial_checkpoint() {
    use std::os::windows::fs::OpenOptionsExt;
    let ws = TestWorkspace::new("cp-read");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("busy.txt"), "keep").unwrap();
    let base = snapshots.create("before").unwrap();
    fs::write(ws.file_path("other.txt"), "edit").unwrap();
    let locked = fs::File::options()
        .read(true)
        .share_mode(0)
        .open(ws.file_path("busy.txt"))
        .unwrap();
    let result = snapshots.create("while locked");
    assert!(result.is_err(), "{result:?}");
    assert_eq!(snapshots.head_sha().unwrap(), base.sha);
    drop(locked);
    assert_eq!(snapshots.create("retry").unwrap().file_count, 2);
}
