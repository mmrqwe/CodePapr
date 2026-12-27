use super::*;
use crate::snapshot::SnapshotEngine;
use crate::test_helpers::TestWorkspace;
use std::fs;

fn stage(repo: &Repository, file: &str) {
    let mut index = repo.index().unwrap();
    index.add_path(Path::new(file)).unwrap();
    index.write().unwrap();
}

fn user_git(repo: &Repository) -> (Vec<u8>, Vec<u8>, Vec<(String, Oid)>) {
    let mut refs: Vec<_> = repo
        .references()
        .unwrap()
        .map(|r| {
            let r = r.unwrap();
            (r.name().unwrap().to_owned(), r.target().unwrap())
        })
        .collect();
    refs.sort();
    (
        fs::read(repo.path().join("HEAD")).unwrap(),
        fs::read(repo.path().join("index")).unwrap(),
        refs,
    )
}

#[test]
fn undo_restores_three_shadow_states_without_changing_repository_metadata() {
    let ws = TestWorkspace::new("undo-repo");
    let path = ws.file_path("note.txt");
    let project = Repository::init(&ws.path).unwrap();
    let signature = git2::Signature::now("Fixture", "fixture@example.invalid").unwrap();
    fs::write(&path, "project commit").unwrap();
    stage(&project, "note.txt");
    let tree_oid = project.index().unwrap().write_tree().unwrap();
    let tree = project.find_tree(tree_oid).unwrap();
    project
        .commit(Some("HEAD"), &signature, &signature, "user", &tree, &[])
        .unwrap();
    fs::write(&path, "project index").unwrap();
    stage(&project, "note.txt");
    let original_git = user_git(&project);

    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let restore = RestoreEngine::new(&ws.path);
    let old = snapshots.create("first").unwrap();
    fs::write(&path, "shadow commit").unwrap();
    let latest = snapshots.create("second").unwrap();
    let shadow = restore.open().unwrap();
    fs::write(&path, "staged version").unwrap();
    stage(&shadow, "note.txt");
    fs::write(&path, "disk version").unwrap();
    let preview = restore.plan(&old.sha).unwrap();
    let result = restore
        .execute_checked(&old.sha, preview.workspace_state.as_deref())
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"project index");
    assert_eq!(user_git(&project), original_git);
    assert_eq!(snapshots.head_sha().unwrap(), old.sha);

    let backup = result.backup_sha.unwrap();
    let preview = restore.plan(&backup).unwrap();
    restore
        .undo_checked(Some(&backup), preview.workspace_state.as_deref())
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"disk version");
    assert_eq!(user_git(&project), original_git);
    let mut index = shadow.index().unwrap();
    index.read(true).unwrap();
    let staged = index.get_path(Path::new("note.txt"), 0).unwrap();
    assert_eq!(
        shadow.find_blob(staged.id).unwrap().content(),
        b"staged version"
    );
    assert_eq!(snapshots.head_sha().unwrap(), latest.sha);
    assert!(snapshots
        .list(20)
        .iter()
        .all(|s| !s.label.contains("codepapr:backup")));
}

#[test]
fn undo_and_historical_fallback_refuse_branch_or_history_drift() {
    for switch_branch in [true, false] {
        let ws = TestWorkspace::new("undo-drift");
        let snapshots = SnapshotEngine::new(&ws.path);
        assert!(snapshots.ensure().ready);
        let restore = RestoreEngine::new(&ws.path);
        let path = ws.file_path("note");
        fs::write(&path, "base").unwrap();
        let base = snapshots.create("base").unwrap();
        fs::write(&path, "later").unwrap();
        snapshots.create("later").unwrap();
        let backup = restore.execute(&base.sha).unwrap().backup_sha.unwrap();
        let plan = restore.plan(&backup).unwrap();
        let repo = restore.open().unwrap();
        let branch = repo.head().unwrap().name().unwrap().to_owned();
        let expected = if switch_branch {
            let commit = repo.head().unwrap().peel_to_commit().unwrap();
            repo.branch("other-project", &commit, false).unwrap();
            repo.set_head("refs/heads/other-project").unwrap();
            "SNAPSHOT_BRANCH_CHANGED"
        } else {
            fs::write(&path, "new checkpoint").unwrap();
            snapshots.create("new automatic checkpoint").unwrap();
            "SNAPSHOT_HISTORY_CHANGED"
        };
        let original_ref = repo.refname_to_id(&branch).unwrap();
        let old_head = snapshots.head_sha().unwrap();
        let old_contents = fs::read(&path).unwrap();
        let state = plan.workspace_state.as_deref();
        for error in [
            restore.plan(&backup).unwrap_err(),
            restore.execute_checked(&backup, state).unwrap_err(),
            restore.undo_checked(Some(&backup), state).unwrap_err(),
            restore.undo(None).unwrap_err(),
        ] {
            assert!(error.starts_with(expected), "{error}");
        }
        assert_eq!(fs::read(&path).unwrap(), old_contents);
        assert_eq!(repo.refname_to_id(&branch).unwrap(), original_ref);
        assert_eq!(snapshots.head_sha().unwrap(), old_head);
        assert_eq!(repo.refname_to_id(BACKUP_REF).unwrap().to_string(), backup);
    }
}

#[test]
fn confirmed_historical_undo_recovers_an_older_level_after_another_undo() {
    let ws = TestWorkspace::new("restore-stack");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let restore = RestoreEngine::new(&ws.path);
    let note = ws.file_path("note");
    let checkpoint = |text: &str| {
        fs::write(&note, text).unwrap();
        snapshots.create(text).unwrap().sha
    };
    let a = checkpoint("a");
    let b = checkpoint("b");
    let c = checkpoint("c");
    let shadow = restore.open().unwrap();
    fs::write(&note, "to be committed").unwrap();
    stage(&shadow, "note");
    fs::write(&note, "unsaved").unwrap();
    let old = restore.execute(&b).unwrap().backup_sha.unwrap();
    let latest = restore.execute(&a).unwrap().backup_sha.unwrap();
    fs::write(ws.file_path("late"), "new work").unwrap();
    let preview = restore.plan(&latest).unwrap();
    restore
        .undo_checked(Some(&latest), preview.workspace_state.as_deref())
        .unwrap();
    assert_eq!(snapshots.head_sha(), Some(b));
    let preview = restore.plan(&old).unwrap();
    let token = preview.workspace_state.as_deref();
    assert!(restore
        .undo_checked(Some(&old), token)
        .unwrap_err()
        .starts_with("SNAPSHOT_BACKUP_CHANGED"));
    restore.execute_checked(&old, token).unwrap();
    assert_eq!(snapshots.head_sha(), Some(c));
    assert_eq!(fs::read(&note).unwrap(), b"unsaved");
    let mut index = shadow.index().unwrap();
    index.read(true).unwrap();
    let staged = index.get_path(Path::new("note"), 0).unwrap();
    assert_eq!(
        shadow.find_blob(staged.id).unwrap().content(),
        b"to be committed"
    );
    assert_eq!(fs::read(ws.file_path("late")).unwrap(), b"new work");
    assert!(snapshots
        .list(20)
        .iter()
        .all(|s| !s.label.contains("codepapr:backup")));
}

#[test]
fn repeated_clean_restore_keeps_the_last_real_backup() {
    let ws = TestWorkspace::new("repeat-restore");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let restore = RestoreEngine::new(&ws.path);
    let path = ws.file_path("note");
    fs::write(&path, "base").unwrap();
    let base = snapshots.create("base").unwrap();
    fs::write(&path, "unsaved").unwrap();
    let first = restore.execute(&base.sha).unwrap();
    let plan = restore.plan(&base.sha).unwrap();
    assert!(plan.no_changes);
    let second = restore.execute(&base.sha).unwrap();
    assert!(second.no_changes);
    assert!(second.backup_ref.is_none() && second.backup_sha.is_none());
    restore.undo(first.backup_sha.as_deref()).unwrap();
    assert_eq!(fs::read(path).unwrap(), b"unsaved");
}

#[test]
fn replaced_file_with_the_same_timestamp_never_loses_unpreviewed_bytes() {
    use std::time::{Duration, SystemTime};
    for (label, target_value, staged) in [
        ("target-changed", "old contents", false),
        ("staged-target", "base", true),
        ("unchanged", "base", false),
    ] {
        let ws = TestWorkspace::new(label);
        let snapshots = SnapshotEngine::new(&ws.path);
        assert!(snapshots.ensure().ready);
        let restore = RestoreEngine::new(&ws.path);
        let note = ws.file_path("note");
        let other = ws.file_path("other");
        let write = |content: &str| {
            fs::write(&note, content).unwrap();
            let time = SystemTime::UNIX_EPOCH + Duration::from_secs(1_720_000_000);
            fs::File::options()
                .write(true)
                .open(&note)
                .unwrap()
                .set_modified(time)
                .unwrap();
        };
        write(target_value);
        fs::write(&other, "first").unwrap();
        let target = snapshots.create("target").unwrap();
        write(if staged { "different in HEAD" } else { "base" });
        fs::write(&other, "second version").unwrap();
        snapshots.create("current").unwrap();
        if staged {
            write("base");
            stage(&restore.open().unwrap(), "note");
        }
        let preview = restore.plan(&target.sha).unwrap();
        write("user");
        let result = restore.execute_checked(&target.sha, preview.workspace_state.as_deref());
        match result {
            Err(error) => assert!(error.starts_with("SNAPSHOT_WORKSPACE_CHANGED:"), "{error}"),
            Ok(result) => {
                assert_eq!(fs::read(&note).unwrap(), b"user", "{label}");
                restore.undo(result.backup_sha.as_deref()).unwrap();
            }
        }
        assert_eq!(fs::read(&note).unwrap(), b"user", "{label}");
        assert_eq!(fs::read(&other).unwrap(), b"second version", "{label}");
    }
}
