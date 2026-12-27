use super::super::switch as transaction;
use super::{assert_blocked, fixture, switch};
use crate::git_operations::stage::git_stage_impl;
use crate::snapshot::{shadow, SnapshotEngine};
use crate::test_helpers::TestWorkspace;
use std::fs;

#[cfg(unix)]
#[test]
fn rollback_recreates_deleted_private_files_with_the_original_mode() {
    use std::os::unix::fs::PermissionsExt;
    let (ws, older) = fixture();
    let path = ws.file_path("private");
    fs::write(&path, "private").unwrap();
    fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
    SnapshotEngine::new(&ws.path).create("private").unwrap();
    let (repo, _lease) = shadow::open_for_update(&ws.path).unwrap();
    let head = repo.head().unwrap().peel_to_commit().unwrap();
    let first = repo.find_commit(older.parse().unwrap()).unwrap();
    let error = transaction::apply(&repo, &ws.path, &head, &first, || {
        assert!(!path.exists());
        Err("commit failed".into())
    })
    .unwrap_err();
    assert_eq!(error, "commit failed");
    assert_eq!(fs::read(&path).unwrap(), b"private");
    assert_eq!(
        fs::metadata(&path).unwrap().permissions().mode() & 0o777,
        0o600
    );
}

#[cfg(windows)]
#[test]
fn a_busy_later_file_rolls_back_the_earlier_addition_and_never_publishes_head() {
    use std::os::windows::fs::OpenOptionsExt;
    let (ws, older) = fixture();
    let hold = fs::OpenOptions::new()
        .read(true)
        .share_mode(3)
        .open(ws.file_path("shared.txt"))
        .unwrap();
    assert_blocked(&ws, &older);
    assert!(!ws.file_path("collision").exists());
    drop(hold);
    let result = switch(&ws, &older);
    assert!(result.ok, "{}", result.message);
}

#[test]
fn a_failed_ref_update_preserves_any_late_edits_and_restores_the_index_exactly() {
    for late in [false, true] {
        let (ws, older) = fixture();
        let (repo, _lease) = shadow::open_for_update(&ws.path).unwrap();
        let head = repo.head().unwrap().peel_to_commit().unwrap();
        let target = repo.find_commit(older.parse().unwrap()).unwrap();
        let path = repo.path().join("index");
        let original = fs::read(&path).unwrap();
        let error = transaction::apply(&repo, &ws.path, &head, &target, || {
            assert_eq!(fs::read(ws.file_path("shared.txt")).unwrap(), b"older");
            assert!(ws.file_path("collision").exists());
            if late {
                fs::write(ws.file_path("shared.txt"), "editor save").unwrap();
            }
            Err("commit failed".into())
        })
        .unwrap_err();
        assert!(error.contains("commit failed"));
        assert_eq!(fs::read(path).unwrap(), original);
        assert!(!ws.file_path("collision").exists());
        assert!(!repo.path().join("index.lock").exists());
        let expected = if late { "editor save" } else { "newer" };
        assert_eq!(
            fs::read_to_string(ws.file_path("shared.txt")).unwrap(),
            expected
        );
        if late {
            assert!(error.contains("shared.txt"), "{error}");
            assert!(error.contains(&head.id().to_string()), "{error}");
        }
    }
}

#[test]
fn checkout_never_replaces_a_staged_directory_missing_from_disk() {
    let (ws, older) = fixture();
    fs::create_dir(ws.file_path("collision")).unwrap();
    fs::write(ws.file_path("collision/new"), "only copy").unwrap();
    assert!(git_stage_impl(&ws.path, false, &["collision/new".into()]).ok);
    fs::remove_file(ws.file_path("collision/new")).unwrap();
    fs::remove_dir(ws.file_path("collision")).unwrap();
    assert_blocked(&ws, &older);
    assert!(!ws.file_path("collision").exists());
}

#[test]
fn a_file_and_directory_can_trade_places_in_both_directions() {
    let ws = TestWorkspace::new("branch-swap");
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    fs::write(ws.file_path("entry"), "old").unwrap();
    let older = engine.create("older").unwrap().sha;
    fs::remove_file(ws.file_path("entry")).unwrap();
    fs::create_dir(ws.file_path("entry")).unwrap();
    fs::write(ws.file_path("entry/file"), "new").unwrap();
    let later = engine.create("newer").unwrap().sha;
    let result = switch(&ws, &older);
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(ws.file_path("entry")).unwrap(), b"old");
    let result =
        super::super::git_branch_checkout_impl(&ws.path, "later", true, false, Some(&later));
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(ws.file_path("entry/file")).unwrap(), b"new");
}
