use super::{shadow, RestoreEngine, SnapshotEngine};
use crate::git_operations::branch::git_branch_checkout_impl;
use crate::test_helpers::TestWorkspace;
use git2::Repository;
use std::fs;
use std::path::Path;

fn head_bytes(repo: &Repository, path: &str) -> Vec<u8> {
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    let id = tree.get_path(Path::new(path)).unwrap().id();
    repo.find_blob(id).unwrap().content().to_vec()
}

fn write_files(ws: &TestWorkspace, version: &str) -> Vec<(&'static str, String)> {
    let expected = vec![
        ("file.txt", format!("{version}\r\n")),
        ("目录/a/b.rs", format!("{version}\n")),
        ("目录/a/c.txt", format!("{version}\r\nmixed\n")),
        ("目录/id.txt", format!("$Id: {version} $\r\n")),
    ];
    for (path, text) in &expected {
        fs::write(ws.file_path(path), text).unwrap();
    }
    expected
}

fn check_files(ws: &TestWorkspace, expected: &[(&str, String)]) {
    for (path, text) in expected {
        assert_eq!(
            fs::read(ws.file_path(path)).unwrap(),
            text.as_bytes(),
            "{path}"
        );
    }
}

#[test]
fn checkpoints_switch_and_undo_keep_exact_bytes_under_project_attributes() {
    let ws = TestWorkspace::new("raw-bytes");
    let user = Repository::init(&ws.path).unwrap();
    let user_rules = user.path().join("info/attributes");
    fs::write(&user_rules, b"*.txt text eol=lf\n").unwrap();
    let original = fs::read(user.path().join("config")).unwrap();
    fs::create_dir_all(ws.file_path("目录/a")).unwrap();
    fs::write(
        ws.file_path(".gitattributes"),
        "*.txt text eol=lf\n**/*.rs text eol=crlf\n",
    )
    .unwrap();
    fs::write(
        ws.file_path("目录/.gitattributes"),
        "a/*.txt text eol=lf\nid.txt ident\n",
    )
    .unwrap();
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let base = write_files(&ws, "baseline");
    let first = snapshots.create("first").unwrap();
    let repo = shadow::open(&ws.path).unwrap();
    let branch = repo.head().unwrap().shorthand().unwrap().to_owned();
    for (path, text) in &base {
        assert_eq!(head_bytes(&repo, path), text.as_bytes(), "{path}");
    }
    let second = write_files(&ws, "second");
    snapshots.create("second").unwrap();
    let result = git_branch_checkout_impl(&ws.path, "back", true, false, Some(&first.sha));
    assert!(result.ok, "{}", result.message);
    check_files(&ws, &base);
    let result = git_branch_checkout_impl(&ws.path, &branch, false, false, None);
    assert!(result.ok, "{}", result.message);
    check_files(&ws, &second);
    let latest = write_files(&ws, "uncommitted");
    let restore = RestoreEngine::new(&ws.path);
    let backup = restore.execute(&first.sha).unwrap().backup_sha.unwrap();
    check_files(&ws, &base);
    restore.undo(Some(&backup)).unwrap();
    check_files(&ws, &latest);
    assert_eq!(fs::read(&user_rules).unwrap(), b"*.txt text eol=lf\n");
    assert_eq!(fs::read(user.path().join("config")).unwrap(), original);
    assert!(!user.path().join("index").exists());
    // The project's own Git still applies its attributes.
    let mut index = user.index().unwrap();
    let file = Path::new("file.txt");
    index.add_path(file).unwrap();
    let id = index.get_path(file, 0).unwrap().id;
    assert_eq!(user.find_blob(id).unwrap().content(), b"uncommitted\n");
}

#[test]
fn upgrading_an_old_filtered_index_does_not_reuse_normalized_blobs() {
    let ws = TestWorkspace::new("raw-upgrade");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let dir = ws.file_path(".CodePapr/git/.git");
    let attributes = dir.join("info/attributes");
    let custom = b"# existing rules\r\n*.txt text eol=lf";
    fs::write(&attributes, custom).unwrap();
    fs::write(ws.file_path("legacy.txt"), b"actual\r\n").unwrap();
    let repo = Repository::open_bare(&dir).unwrap();
    repo.set_workdir(&ws.path, false).unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(Path::new("legacy.txt")).unwrap();
    index.write().unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = git2::Signature::now("fixture", "fixture@local.invalid").unwrap();
    let parent = repo.head().unwrap().peel_to_commit().unwrap();
    repo.commit(Some("HEAD"), &sig, &sig, "old", &tree, &[&parent])
        .unwrap();
    assert_eq!(head_bytes(&repo, "legacy.txt"), b"actual\n");
    let result = snapshots.ensure();
    assert!(result.ready, "{result:?}");
    let updated = fs::read(&attributes).unwrap();
    assert!(updated.starts_with(custom));
    snapshots.create("first after upgrade").unwrap();
    assert_eq!(head_bytes(&repo, "legacy.txt"), b"actual\r\n");
    for _ in 0..3 {
        assert!(snapshots.ensure().ready);
    }
    assert_eq!(fs::read(&attributes).unwrap(), updated);
}

#[test]
fn filter_upgrade_retries_after_lock_without_losing_staged_changes() {
    use crate::git_operations::{stage::git_stage_impl, status::git_status_impl};
    let ws = TestWorkspace::new("raw-lock");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("keep"), "base").unwrap();
    fs::write(ws.file_path("deleted"), "base").unwrap();
    let head = snapshots.create("original").unwrap();
    fs::write(ws.file_path("keep"), "staged version").unwrap();
    fs::remove_file(ws.file_path("deleted")).unwrap();
    assert!(git_stage_impl(&ws.path, true, &[]).ok);
    fs::write(ws.file_path("keep"), "later version").unwrap();
    let git = ws.file_path(".CodePapr/git/.git");
    let attributes = git.join("info/attributes");
    let index = git.join("index");
    let lock = git.join("index.lock");
    let original = fs::read(&index).unwrap();
    fs::write(&attributes, b"# custom\r\n").unwrap();
    fs::write(&lock, b"busy").unwrap();
    assert!(git_status_impl(&ws.path).available);
    let busy = snapshots.ensure();
    assert!(!busy.ready && !busy.rebuilt, "{busy:?}");
    assert_eq!(fs::read(&attributes).unwrap(), b"# custom\r\n");
    assert_eq!(fs::read(&index).unwrap(), original);
    assert_eq!(fs::read(&lock).unwrap(), b"busy");
    fs::remove_file(lock).unwrap();
    assert!(snapshots.ensure().ready);
    assert_eq!(snapshots.head_sha().unwrap(), head.sha);
    let repo = shadow::open(&ws.path).unwrap();
    let index = repo.index().unwrap();
    assert_eq!(index.len(), 1);
    let id = index.get_path(Path::new("keep"), 0).unwrap().id;
    assert_eq!(repo.find_blob(id).unwrap().content(), b"staged version");
    assert_eq!(fs::read(ws.file_path("keep")).unwrap(), b"later version");
    assert!(!ws.file_path("deleted").exists());
}
