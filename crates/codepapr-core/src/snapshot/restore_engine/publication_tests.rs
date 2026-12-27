//! Simulate a late save without relying on scheduler timing. Exercise real
//! sharing violations on Windows, including both recovery paths.
use super::*;
use crate::snapshot::SnapshotEngine;
use crate::test_helpers::TestWorkspace;
use std::fs;

fn fixture(label: &str) -> (TestWorkspace, SnapshotEngine, RestoreEngine) {
    let ws = TestWorkspace::new(label);
    let snapshot = SnapshotEngine::new(&ws.path);
    assert!(snapshot.ensure().ready);
    let restore = RestoreEngine::new(&ws.path);
    (ws, snapshot, restore)
}

#[test]
fn same_stat_change_is_visible_to_selective_and_full_restore() {
    use std::time::{Duration, UNIX_EPOCH};
    let (ws, snapshots, restore) = fixture("restore-same-stat");
    let file = ws.file_path("[a].txt");
    let selected = ["[a].txt".to_owned()];
    let write = |text| {
        fs::write(&file, text).unwrap();
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
            .unwrap();
    };
    write("old\r\n");
    fs::write(ws.file_path("a.txt"), "unselected").unwrap();
    snapshots.create("base").unwrap();
    let original = restore.plan("HEAD").unwrap();
    let original_file = restore.plan_files(&selected, "HEAD", false).unwrap();
    assert!(original.no_changes && original_file.files_to_restore.is_empty());

    write("new\r\n");
    let current = restore.plan("HEAD").unwrap();
    let current_file = restore.plan_files(&selected, "HEAD", false).unwrap();
    assert!(!current.no_changes);
    assert_eq!(current.dirty_overwritten, 1);
    assert_eq!(current_file.files_to_restore, selected);
    let stale = restore.execute_checked("HEAD", original.workspace_state.as_deref());
    assert!(stale.unwrap_err().contains("SNAPSHOT_WORKSPACE_CHANGED"));
    let stale = restore.checkout_files(
        &selected,
        "HEAD",
        false,
        Some(&original_file.workspace_state),
    );
    assert!(stale.unwrap_err().contains("SNAPSHOT_WORKSPACE_CHANGED"));
    assert_eq!(fs::read(&file).unwrap(), b"new\r\n");

    let checked = restore
        .checkout_files(
            &selected,
            "HEAD",
            false,
            Some(&current_file.workspace_state),
        )
        .unwrap();
    assert!(checked.ok, "{}", checked.message);
    assert_eq!(fs::read(&file).unwrap(), b"old\r\n");
    let backup = checked.backup_ref.unwrap();
    let undo = restore.plan(&backup).unwrap();
    restore
        .undo_checked(Some(&backup), undo.workspace_state.as_deref())
        .unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"new\r\n");
    assert_eq!(fs::read(ws.file_path("a.txt")).unwrap(), b"unselected");
}

#[test]
fn edits_after_backup_survive_replacement_deletion_and_new_file_restore() {
    let (ws, snapshots, restore) = fixture("restore-late");
    for file in ["z", "new"] {
        fs::write(ws.file_path(file), "first").unwrap();
    }
    let target = snapshots.create("first").unwrap();
    let repo = restore.open().unwrap();
    let tree = resolve_target_commit(&repo, &target.sha)
        .unwrap()
        .tree()
        .unwrap();
    fs::remove_file(ws.file_path("new")).unwrap();
    for file in ["z", "delete"] {
        fs::write(ws.file_path(file), "approved").unwrap();
    }
    let captured = BackupSnapshot::capture(&repo, &ws.path).unwrap();
    for path in ["z", "delete", "new"] {
        let file = ws.file_path(path);
        fs::write(&file, "editor save").unwrap();
        let (delete, write) = if path == "delete" {
            (vec![Path::new(path)], vec![])
        } else {
            (vec![], vec![Path::new(path)])
        };
        assert!(worktree::apply(&repo, &ws.path, &captured.tree, &tree, delete, write).is_err());
        assert_eq!(fs::read(file).unwrap(), b"editor save");
    }
}

#[test]
fn staging_after_backup_is_not_replaced_by_the_earlier_index() {
    let (ws, snapshots, restore) = fixture("restore-staging");
    let note = ws.file_path("note");
    fs::write(&note, b"base").unwrap();
    snapshots.create("base").unwrap();
    let repo = restore.open().unwrap();
    let backup = BackupSnapshot::capture(&repo, &ws.path).unwrap();
    let other = restore.open().unwrap();
    fs::write(&note, b"staged").unwrap();
    let mut index = other.index().unwrap();
    index.add_path(Path::new("note")).unwrap();
    index.write().unwrap();
    let staged = index.write_tree().unwrap();
    assert!(backup.checked_index(&repo).is_err());
    index.read(true).unwrap();
    assert_eq!(index.write_tree().unwrap(), staged);
}

#[cfg(unix)]
#[test]
fn recovery_preserves_private_file_modes_and_rejects_a_linked_parent() {
    use std::os::unix::fs::{symlink, PermissionsExt};
    let (ws, snapshots, restore) = fixture("restore-mode");
    let file = ws.file_path("dir/tool");
    fs::create_dir(ws.file_path("dir")).unwrap();
    fs::write(&file, b"script").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o700)).unwrap();
    let first = snapshots.create("executable").unwrap();
    let links = TestWorkspace::new("restore-root-link");
    let alias = links.file_path("alias");
    symlink(&ws.path, &alias).unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).unwrap();
    fs::write(&file, b"private").unwrap();
    let result = RestoreEngine::new(&alias).execute(&first.sha).unwrap();
    assert!(result.ok, "{result:?}");
    let mode = || fs::metadata(&file).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(), 0o700);
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(mode(), 0o600);

    let outside = TestWorkspace::new("restore-other");
    fs::rename(ws.file_path("dir"), outside.file_path("dir")).unwrap();
    symlink(outside.file_path("dir"), ws.file_path("dir")).unwrap();
    assert!(restore.plan(&first.sha).is_err());
    assert!(restore.execute(&first.sha).is_err());
    assert_eq!(fs::read(outside.file_path("dir/tool")).unwrap(), b"private");
}

#[test]
fn both_directions_of_file_directory_changes_are_recoverable() {
    let (ws, snapshots, restore) = fixture("restore-swap");
    let a = ws.file_path("a");
    let b = ws.file_path("b");
    fs::write(&a, b"file").unwrap();
    fs::create_dir_all(b.join("sub")).unwrap();
    fs::write(b.join("sub/file"), b"nested").unwrap();
    let target = snapshots.create("initial").unwrap();
    fs::rename(&a, ws.file_path("temp")).unwrap();
    fs::rename(&b, &a).unwrap();
    fs::rename(ws.file_path("temp"), &b).unwrap();
    snapshots.create("swapped").unwrap();
    let plan = restore.plan(&target.sha).unwrap();
    let result = restore
        .execute_checked(&target.sha, plan.workspace_state.as_deref())
        .unwrap();
    assert!(result.ok, "{result:?}");
    assert_eq!(fs::read(&a).unwrap(), b"file");
    assert_eq!(fs::read(b.join("sub/file")).unwrap(), b"nested");
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(fs::read(a.join("sub/file")).unwrap(), b"nested");
    assert_eq!(fs::read(&b).unwrap(), b"file");
}

#[test]
fn a_legacy_checkpoint_cannot_recreate_a_nested_runtime_database() {
    let (ws, snapshots, restore) = fixture("restore-legacy-runtime");
    let path = Path::new("project/.codepapr/project.sqlite");
    let file = ws.file_path(path.to_str().unwrap());
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(&file, b"old").unwrap();
    let repo = restore.open().unwrap();
    let mut index = repo.index().unwrap();
    index.add_path(path).unwrap();
    let tree = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let parent = repo.head().unwrap().peel_to_commit().unwrap();
    let sig = git2::Signature::now("fixture", "test@example.invalid").unwrap();
    let legacy = repo
        .commit(None, &sig, &sig, "legacy", &tree, &[&parent])
        .unwrap()
        .to_string();
    fs::remove_file(&file).unwrap();
    assert!(restore.plan(&legacy).is_err());
    assert!(restore.execute(&legacy).is_err());
    assert!(!file.exists());
    assert_eq!(snapshots.head_sha().unwrap(), parent.id().to_string());
}

#[cfg(windows)]
#[test]
fn locked_files_report_current_backup_and_prior_undo_remains_available() {
    use std::os::windows::fs::OpenOptionsExt;
    for (tracked, undo) in [(false, false), (true, false), (true, true)] {
        let (ws, snapshots, restore) = fixture("restore-locked");
        let a = ws.file_path("a");
        let z = ws.file_path("z");
        fs::write(&a, b"initial").unwrap();
        if tracked {
            fs::write(&z, b"initial").unwrap();
        }
        let initial = snapshots.create("initial").unwrap();
        fs::write(&a, b"editing").unwrap();
        fs::write(&z, b"editing").unwrap();
        let prior = undo.then(|| restore.execute(&initial.sha).unwrap().backup_sha.unwrap());
        let lock = fs::File::options()
            .read(true)
            .share_mode(3)
            .open(&z)
            .unwrap();
        let sha = if let Some(ref previous) = prior {
            let error = restore.undo(Some(previous)).unwrap_err();
            error
                .strip_prefix("SNAPSHOT_RESTORE_PARTIAL: ")
                .unwrap()
                .split_once(": ")
                .unwrap()
                .0
                .to_owned()
        } else {
            let result = restore.execute(&initial.sha).unwrap();
            assert!(!result.ok, "{result:?}");
            let sha = result.backup_sha.unwrap();
            assert!(result
                .error
                .unwrap()
                .starts_with(&format!("SNAPSHOT_RESTORE_PARTIAL: {sha}: ")));
            sha
        };
        drop(lock);
        assert_eq!(
            sha,
            restore
                .open()
                .unwrap()
                .refname_to_id(BACKUP_REF)
                .unwrap()
                .to_string()
        );
        let preview = restore.plan(&sha).unwrap();
        assert!(
            restore
                .execute_checked(&sha, preview.workspace_state.as_deref())
                .unwrap()
                .ok
        );
        if let Some(previous) = prior {
            assert_eq!(fs::read(&a).unwrap(), b"initial");
            let preview = restore.plan(&previous).unwrap();
            let token = preview.workspace_state.as_deref();
            assert!(restore
                .undo_checked(Some(&previous), token)
                .unwrap_err()
                .starts_with("SNAPSHOT_BACKUP_CHANGED:"));
            assert!(restore.execute_checked(&previous, token).unwrap().ok);
        }
        assert_eq!(fs::read(&a).unwrap(), b"editing");
        assert_eq!(fs::read(&z).unwrap(), b"editing");
    }
}

#[cfg(windows)]
#[test]
fn a_case_renamed_disk_edit_is_not_a_clean_cached_blob() {
    let (ws, snapshots, restore) = fixture("restore-case-unsaved");
    let original = ws.file_path("Report.md");
    let renamed = ws.file_path("report.md");
    fs::write(&original, b"base").unwrap();
    let target = snapshots.create("base").unwrap();
    fs::rename(&original, &renamed).unwrap();
    fs::write(&renamed, b"edited").unwrap();
    let plan = restore.plan(&target.sha).unwrap();
    assert!(!plan.no_changes);
    let result = restore
        .execute_checked(&target.sha, plan.workspace_state.as_deref())
        .unwrap();
    assert!(result.ok, "{result:?}");
    assert_eq!(fs::read(&original).unwrap(), b"base");
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert_eq!(fs::read(&renamed).unwrap(), b"edited");
    let selection = ["Report.md".to_owned()];
    let plan = restore.plan_files(&selection, "HEAD", false).unwrap();
    assert_eq!(plan.files_to_delete, ["report.md"]);
    assert_eq!(plan.files_to_restore, ["Report.md"]);
    let result = restore
        .checkout_files(&selection, "HEAD", false, Some(&plan.workspace_state))
        .unwrap();
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(original).unwrap(), b"base");
}

#[cfg(windows)]
#[test]
fn restore_and_undo_keep_case_only_renames() {
    let (ws, snapshots, restore) = fixture("restore-case");
    let path = ws.file_path("Report.md");
    fs::write(&path, b"initial").unwrap();
    let first = snapshots.create("initial").unwrap();
    fs::rename(&path, ws.file_path("report.md")).unwrap();
    fs::write(ws.file_path("report.md"), b"new").unwrap();
    snapshots.create("second").unwrap();
    let result = restore.execute(&first.sha).unwrap();
    assert!(result.ok, "{result:?}");
    let has = |name: &str| {
        fs::read_dir(&ws.path)
            .unwrap()
            .flatten()
            .any(|entry| entry.file_name() == name)
    };
    assert!(has("Report.md"));
    restore.undo(result.backup_sha.as_deref()).unwrap();
    assert!(has("report.md"));
    assert_eq!(fs::read(ws.file_path("report.md")).unwrap(), b"new");
}
