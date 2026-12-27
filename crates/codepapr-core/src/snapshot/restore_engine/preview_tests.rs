use super::*;
use crate::snapshot::SnapshotEngine;
use crate::test_helpers::TestWorkspace;
use std::fs;

fn fixture(label: &str) -> (TestWorkspace, SnapshotEngine, RestoreEngine) {
    let ws = TestWorkspace::new(label);
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let restore = RestoreEngine::new(&ws.path);
    (ws, snapshots, restore)
}

#[test]
fn preview_lists_modified_disk_files_and_colliding_untracked_files() {
    let (ws, snapshots, restore) = fixture("preview-disk");
    fs::write(ws.file_path("tracked"), "v1").unwrap();
    fs::write(ws.file_path("returning"), "original").unwrap();
    let target = snapshots.create("target").unwrap();
    fs::remove_file(ws.file_path("returning")).unwrap();
    snapshots.create("later").unwrap();
    fs::write(ws.file_path("returning"), "untracked now").unwrap();
    fs::write(ws.file_path("tracked"), "edited").unwrap();
    fs::write(ws.file_path("extra"), "new").unwrap();

    let plan = restore.plan(&target.sha).unwrap();
    let changes: Vec<_> = plan
        .files_to_restore
        .iter()
        .map(|f| (f.path.as_str(), f.status.as_str()))
        .collect();
    assert_eq!(changes, [("returning", "M"), ("tracked", "M")]);
    assert_eq!(plan.dirty_overwritten, 2);
    assert_eq!(plan.files_unchanged, 0);
    assert_eq!(plan.untracked_to_delete, ["extra"]);
    assert!(plan.files_to_delete.is_empty());
}

#[test]
fn shadow_ignored_local_data_is_not_deleted_when_it_was_never_snapshotted() {
    let (ws, snapshots, restore) = fixture("shadow-excluded");
    fs::write(ws.file_path("source"), "tracked").unwrap();
    let base = snapshots.create("base").unwrap();
    fs::create_dir_all(ws.file_path("node_modules/pkg")).unwrap();
    fs::write(ws.file_path("node_modules/pkg/dependency.js"), "dependency").unwrap();
    fs::write(ws.file_path("local.sqlite"), "untouched").unwrap();
    assert_eq!(snapshots.create("next").unwrap().sha, base.sha);
    let plan = restore.plan(&base.sha).unwrap();
    assert!(plan.untracked_to_delete.is_empty(), "{plan:?}");
    restore.execute(&base.sha).unwrap();
    assert_eq!(
        fs::read(ws.file_path("local.sqlite")).unwrap(),
        b"untouched"
    );
    assert!(ws.file_path("node_modules/pkg/dependency.js").exists());
    fs::write(ws.file_path("source"), "changed").unwrap();
    assert_eq!(snapshots.create("changed").unwrap().file_count, 1);
    restore.execute(&base.sha).unwrap();
    assert_eq!(
        fs::read(ws.file_path("local.sqlite")).unwrap(),
        b"untouched"
    );
    assert!(ws.file_path("node_modules/pkg/dependency.js").exists());
}

#[test]
fn shadow_exclusions_keep_project_negations_and_previously_tracked_files() {
    let (ws, snapshots, restore) = fixture("shadow-existing");
    fs::write(
        ws.file_path(".gitignore"),
        "!wanted.sqlite\n!node_modules/\n",
    )
    .unwrap();
    fs::write(ws.file_path("wanted.sqlite"), "tracked").unwrap();
    fs::create_dir_all(ws.file_path("node_modules/pkg")).unwrap();
    fs::write(ws.file_path("node_modules/pkg/a"), "old").unwrap();
    let target = snapshots.create("override").unwrap();
    assert_eq!(target.file_count, 3);
    fs::write(ws.file_path(".gitignore"), "other\n").unwrap();
    fs::write(ws.file_path("wanted.sqlite"), "staged separately").unwrap();
    fs::write(ws.file_path("node_modules/pkg/a"), "modified").unwrap();
    fs::write(ws.file_path("node_modules/pkg/b"), "not tracked").unwrap();
    let plan = restore.plan(&target.sha).unwrap();
    assert_eq!(plan.files_to_restore.len(), 3);
    assert!(plan.untracked_to_delete.is_empty());
    let result = restore
        .execute_checked(&target.sha, plan.workspace_state.as_deref())
        .unwrap();
    assert_eq!(
        fs::read(ws.file_path("node_modules/pkg/a")).unwrap(),
        b"old"
    );
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(
        fs::read(ws.file_path("wanted.sqlite")).unwrap(),
        b"staged separately"
    );
    assert_eq!(
        fs::read(ws.file_path("node_modules/pkg/b")).unwrap(),
        b"not tracked"
    );
}

#[test]
fn undo_preserves_original_ignore_file_rules() {
    let (ws, snapshots, restore) = fixture("undo-dot-ignore");
    fs::write(ws.file_path(".ignore"), "other/\n").unwrap();
    let target = snapshots.create("target").unwrap();
    fs::write(ws.file_path(".ignore"), "local/\n").unwrap();
    fs::create_dir(ws.file_path("local")).unwrap();
    fs::write(ws.file_path("local/notes"), "keep me").unwrap();
    let result = restore.execute(&target.sha).unwrap();
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(fs::read(ws.file_path("local/notes")).unwrap(), b"keep me");
}

#[test]
fn missing_backup_blocks_file_directory_collisions_in_both_directions() {
    for current_is_dir in [false, true] {
        let (ws, snapshots, restore) = fixture("restore-obstruction");
        let name = ws.file_path("module");
        let child = name.join("notes");
        if current_is_dir {
            fs::write(&name, "template").unwrap();
        } else {
            fs::create_dir(&name).unwrap();
            fs::write(&child, "template").unwrap();
        }
        let target = snapshots.create("target").unwrap();
        if current_is_dir {
            fs::remove_file(&name).unwrap();
        } else {
            fs::remove_file(&child).unwrap();
            fs::remove_dir(&name).unwrap();
        }
        fs::write(ws.file_path(".gitignore"), "module\n").unwrap();
        snapshots.create("ignore module").unwrap();
        if current_is_dir {
            fs::create_dir(&name).unwrap();
        }
        let original = if current_is_dir { &child } else { &name };
        fs::write(original, "only copy").unwrap();

        let preview = restore.plan(&target.sha);
        let execution = restore.execute(&target.sha);
        assert_eq!(fs::read(original).unwrap(), b"only copy");
        assert!(execution.unwrap_err().contains("未备份"));
        assert!(preview.unwrap_err().contains("未备份"));
    }
}

#[test]
fn undo_of_restore_into_empty_workspace_recovers_the_deletion() {
    let (ws, snapshots, restore) = fixture("restore-empty-worktree");
    let file = ws.file_path("removed");
    fs::write(&file, "checkpoint").unwrap();
    let target = snapshots.create("target").unwrap();
    fs::remove_file(&file).unwrap();
    let plan = restore.plan(&target.sha).unwrap();
    let result = restore.execute(&target.sha).unwrap();
    assert!(file.exists());
    assert!(restore.undo(None).unwrap_err().contains("empty tree"));
    assert!(file.exists());
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert!(!file.exists());
    assert_eq!(plan.files_unchanged, 0);
    assert_eq!(plan.files_to_restore.len(), 1);
    assert_eq!(plan.dirty_overwritten, 1);
}

#[test]
fn stale_preview_never_replaces_work_or_the_existing_backup() {
    let (ws, snapshots, restore) = fixture("preview-check");
    let path = ws.file_path("file");
    fs::write(&path, "base").unwrap();
    let target = snapshots.create("base").unwrap();
    fs::write(&path, "one old copy").unwrap();
    let backup = restore.backup_current_state().unwrap();
    fs::write(&path, "disk").unwrap();
    let plan = restore.plan(&target.sha).unwrap();
    let token = plan.workspace_state.as_deref().unwrap();
    assert_eq!(
        token,
        restore.plan(&target.sha).unwrap().workspace_state.unwrap()
    );
    let repo = restore.open().unwrap();
    let must_be_stale = |reference: &str| {
        let error = restore.execute_checked(reference, Some(token)).unwrap_err();
        assert!(error.starts_with("SNAPSHOT_WORKSPACE_CHANGED:"), "{error}");
    };
    fs::write(&path, "edit").unwrap();
    must_be_stale(&target.sha);
    assert_eq!(fs::read(&path).unwrap(), b"edit");
    fs::write(&path, "disk").unwrap();
    fs::write(ws.file_path("late"), "user change").unwrap();
    must_be_stale(&target.sha);
    assert_eq!(fs::read(ws.file_path("late")).unwrap(), b"user change");
    fs::remove_file(ws.file_path("late")).unwrap();
    must_be_stale(&backup);
    assert_eq!(repo.refname_to_id(BACKUP_REF).unwrap().to_string(), backup);
    assert_eq!(snapshots.head_sha().as_deref(), Some(target.sha.as_str()));

    let mut index = repo.index().unwrap();
    index.add_path(Path::new("file")).unwrap();
    index.write().unwrap();
    must_be_stale(&target.sha);
    assert_eq!(fs::read(&path).unwrap(), b"disk");
    assert_eq!(repo.refname_to_id(BACKUP_REF).unwrap().to_string(), backup);
    let confirmed = restore.plan(&target.sha).unwrap();
    let result = restore
        .execute_checked(&target.sha, confirmed.workspace_state.as_deref())
        .unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"base");
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"disk");
}

#[test]
fn stale_backup_is_distinct_from_an_invalid_or_missing_backup() {
    let (ws, snapshots, restore) = fixture("undo-stale");
    fs::write(ws.file_path("file"), "base").unwrap();
    let target = snapshots.create("base").unwrap();
    let invalid = restore.undo(Some(&target.sha)).unwrap_err();
    assert!(!invalid.contains("SNAPSHOT_BACKUP_CHANGED"));
    fs::write(ws.file_path("file"), "user change").unwrap();
    let result = restore.execute(&target.sha).unwrap();
    for invalid in ["", " ", "x", "1234", &"z".repeat(40)] {
        let error = restore.undo(Some(invalid)).unwrap_err();
        assert!(error.contains("非法"), "{error}");
    }
    let error = restore.undo(Some(&target.sha)).unwrap_err();
    assert!(error.starts_with("SNAPSHOT_BACKUP_CHANGED:"), "{error}");
    assert_eq!(fs::read(ws.file_path("file")).unwrap(), b"base");
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(fs::read(ws.file_path("file")).unwrap(), b"user change");
}

#[test]
fn undo_requires_a_fresh_preview_and_keeps_unrelated_new_files() {
    let (ws, snapshots, restore) = fixture("checked-undo");
    let note = ws.file_path("note");
    fs::write(&note, "first").unwrap();
    let first = snapshots.create("first").unwrap();
    fs::write(&note, "second").unwrap();
    let second = snapshots.create("second").unwrap();
    let backup = restore.execute(&first.sha).unwrap().backup_sha.unwrap();
    let preview = restore.plan(&backup).unwrap();
    fs::write(ws.file_path("later"), "written after restore").unwrap();
    let error = restore
        .undo_checked(Some(&backup), preview.workspace_state.as_deref())
        .unwrap_err();
    assert!(error.starts_with("SNAPSHOT_WORKSPACE_CHANGED:"), "{error}");
    assert_eq!(fs::read(&note).unwrap(), b"first");

    // Restoring a normal checkpoint and undoing a reset are distinct even
    // when they happen to contain exactly the same files.
    assert_eq!(
        restore.plan(&second.sha).unwrap().untracked_to_delete,
        ["later"]
    );
    let preview = restore.plan(&backup).unwrap();
    assert!(preview.untracked_to_delete.is_empty());
    restore
        .undo_checked(Some(&backup), preview.workspace_state.as_deref())
        .unwrap();
    assert_eq!(fs::read(&note).unwrap(), b"second");
    assert_eq!(
        fs::read(ws.file_path("later")).unwrap(),
        b"written after restore"
    );
}

#[test]
fn historical_empty_backup_requires_exact_identity_and_preview() {
    let (ws, snapshots, restore) = fixture("historic-empty");
    let file = ws.file_path("note");
    fs::write(&file, "second").unwrap();
    let older = snapshots.create("older").unwrap();
    fs::write(&file, "first").unwrap();
    let recent = snapshots.create("recent").unwrap();
    let empty_backup = |target: &str| {
        fs::remove_file(&file).unwrap();
        restore.execute(target).unwrap().backup_sha.unwrap()
    };
    let first = empty_backup(&recent.sha);
    let second = empty_backup(&older.sha);
    assert_ne!(first, second);
    fs::write(ws.file_path("late"), "unrelated").unwrap();
    assert!(restore.plan(&first[..10]).is_err());
    assert!(restore.execute(&first).is_err());
    let preview = restore.plan(&first).unwrap();
    assert_eq!(preview.target_file_count, 0);
    assert_eq!(preview.files_to_delete, ["note"]);
    assert!(preview.untracked_to_delete.is_empty());
    let token = preview.workspace_state.as_deref();
    let stale = restore.undo_checked(Some(&first), token).unwrap_err();
    assert!(stale.starts_with("SNAPSHOT_BACKUP_CHANGED:"), "{stale}");
    assert_eq!(fs::read(&file).unwrap(), b"second");
    let restored = restore.execute_checked(&first, token).unwrap();
    assert_eq!(restored.files_deleted, 1);
    assert_eq!(restored.files_restored, 1);
    assert!(!file.exists());
    assert_eq!(fs::read(ws.file_path("late")).unwrap(), b"unrelated");
}

#[test]
fn a_marker_like_commit_message_cannot_authorize_an_empty_reset() {
    let (ws, snapshots, restore) = fixture("unmarked-empty");
    let repo = restore.open().unwrap();
    let baseline = repo.head().unwrap().peel_to_commit().unwrap();
    fs::write(ws.file_path("note"), "only copy").unwrap();
    snapshots.create("tracked").unwrap();
    let head = repo.head().unwrap().peel_to_commit().unwrap();
    let sig = crate::git_operations::ensure_signature(&repo).unwrap();
    let fake = repo
        .commit(
            None,
            &sig,
            &sig,
            "codepapr:backup-before-reset",
            &baseline.tree().unwrap(),
            &[&head],
        )
        .unwrap();
    repo.reference(BACKUP_REF, fake, true, "test fixture")
        .unwrap();
    let fake = fake.to_string();
    assert!(restore.plan(&fake).is_err());
    assert!(restore.undo(Some(&fake)).is_err());
    assert!(restore.execute_checked(&fake, Some("mock")).is_err());
    assert_eq!(fs::read(ws.file_path("note")).unwrap(), b"only copy");
}
