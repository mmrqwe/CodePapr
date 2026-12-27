use super::IgnoreResolver;
use crate::snapshot::{RestoreEngine, SnapshotEngine};
use crate::test_helpers::TestWorkspace;
use std::fs;

#[test]
fn outer_rules_cannot_erase_tracked_children_or_add_ignored_siblings_to_backups() {
    for own_git in [false, true] {
        let outer = TestWorkspace::new("outer-ignore");
        git2::Repository::init(&outer.path).unwrap();
        let project = outer.file_path("app");
        fs::create_dir_all(project.join("generated-files")).unwrap();
        if own_git {
            git2::Repository::init(&project).unwrap();
        }
        let snapshots = SnapshotEngine::new(&project);
        let ready = snapshots.ensure();
        assert!(ready.ready, "{:?}", ready.error);
        let tracked = ["tracked.fixture", "generated-files/index.ts"];
        fs::write(project.join("readme.txt"), "initial").unwrap();
        for path in tracked {
            fs::write(project.join(path), "initial").unwrap();
        }
        let first = snapshots.create("initial").unwrap();

        fs::write(
            outer.file_path(".gitignore"),
            "*.fixture\ngenerated-files/\n",
        )
        .unwrap();
        let untouched = ["other.fixture", "generated-files/other.ts"];
        for path in tracked.into_iter().chain(untouched) {
            fs::write(project.join(path), "edit").unwrap();
        }
        fs::write(project.join("readme.txt"), "edited").unwrap();
        let restore = RestoreEngine::new(&project);
        restore.plan(&first.sha).unwrap();
        let second = snapshots.create("second").unwrap();
        assert_eq!(second.file_count, 3);
        let preview = restore.plan(&first.sha).unwrap();
        assert_eq!(preview.files_to_restore.len(), 3);
        assert!(preview.untracked_to_delete.is_empty());
        let result = restore
            .execute_checked(&first.sha, preview.workspace_state.as_deref())
            .unwrap();
        assert!(result.ok, "{:?}", result.error);
        for path in tracked {
            assert_eq!(fs::read(project.join(path)).unwrap(), b"initial");
        }
        restore.undo(result.backup_sha.as_deref()).unwrap();
        for path in tracked.into_iter().chain(untouched) {
            assert_eq!(fs::read(project.join(path)).unwrap(), b"edit");
        }

        // Only the outer rules are relaxed, and only for tracked files.
        fs::write(project.join(".gitignore"), "tracked.fixture\n").unwrap();
        fs::write(project.join(".ignore"), "generated-files/\n").unwrap();
        let resolver = IgnoreResolver::new(&project);
        let visible = resolver.collect_files_for_backup().unwrap();
        assert!(visible.iter().any(|p| p.ends_with("readme.txt")));
        for path in tracked.into_iter().chain(untouched) {
            assert!(!visible.iter().any(|p| p.ends_with(path)), "{path}");
        }
    }
}

#[test]
fn a_parent_directory_replaced_by_a_file_is_not_itself_tracked() {
    let outer = TestWorkspace::new("outer-file");
    git2::Repository::init(&outer.path).unwrap();
    let project = outer.file_path("app");
    fs::create_dir_all(project.join("generated-files")).unwrap();
    let snapshots = SnapshotEngine::new(&project);
    assert!(snapshots.ensure().ready);
    fs::write(project.join("generated-files/index.ts"), "tracked").unwrap();
    snapshots.create("initial").unwrap();

    fs::write(outer.file_path(".gitignore"), "generated-files\n").unwrap();
    fs::rename(project.join("generated-files"), outer.file_path("original")).unwrap();
    fs::write(project.join("generated-files"), "untracked").unwrap();
    let files = IgnoreResolver::new(&project)
        .collect_files_for_backup()
        .unwrap();
    assert!(files.is_empty(), "{files:?}");
}
