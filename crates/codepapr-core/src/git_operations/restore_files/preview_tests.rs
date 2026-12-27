use super::*;
use crate::snapshot::SnapshotEngine;
use crate::test_helpers::TestWorkspace;
use std::fs;

fn checkpoint(ws: &TestWorkspace, files: &[&str]) {
    let engine = SnapshotEngine::new(&ws.path);
    let ready = engine.ensure();
    assert!(ready.ready, "{:?}", ready.error);
    for file in files {
        fs::write(ws.file_path(file), "base").unwrap();
    }
    engine.create("base").unwrap();
}

#[test]
fn restore_treats_brackets_as_literal_in_checkout_and_cleanup() {
    let ws = TestWorkspace::new("restore-literal");
    checkpoint(&ws, &["[a].txt", "a.txt"]);
    for file in ["[a].txt", "a.txt", "[b].txt", "b.txt"] {
        fs::write(ws.file_path(file), "changed").unwrap();
    }
    let result = git_restore_files_impl(
        &ws.path,
        &["[a].txt".into(), "[b].txt".into()],
        None,
        Some(true),
    );
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(ws.file_path("a.txt")).unwrap(), b"changed");
    assert_eq!(fs::read(ws.file_path("b.txt")).unwrap(), b"changed");
    assert_eq!(fs::read(ws.file_path("[a].txt")).unwrap(), b"base");
    assert!(!ws.file_path("[b].txt").exists());
}

#[test]
fn nonexistent_wildcard_name_never_selects_other_paths() {
    let ws = TestWorkspace::new("restore-no-glob");
    checkpoint(&ws, &["a.txt"]);
    for file in ["a.txt", "b.txt"] {
        fs::write(ws.file_path(file), "changed").unwrap();
    }
    let result = git_restore_files_impl(&ws.path, &["*.txt".into()], None, Some(true));
    assert_eq!(fs::read(ws.file_path("a.txt")).unwrap(), b"changed");
    assert_eq!(fs::read(ws.file_path("b.txt")).unwrap(), b"changed");
    assert!(!result.ok, "{}", result.message);
}

#[test]
fn plan_matches_disk_and_index_and_undo_preserves_unselected_work() {
    let ws = TestWorkspace::new("restore-index");
    checkpoint(&ws, &["staged", "modified", "missing", "clean"]);
    let engine = RestoreEngine::new(&ws.path);
    fs::remove_file(ws.file_path("missing")).unwrap();
    for name in ["staged", "added", "modified", "scratch"] {
        fs::write(ws.file_path(name), "new").unwrap();
    }
    let staged = crate::git_operations::stage::git_stage_impl(
        &ws.path,
        false,
        &["staged".into(), "added".into()],
    );
    assert!(staged.ok, "{}", staged.message);
    fs::write(ws.file_path("staged"), "base").unwrap();
    let plan = engine.plan_files(&[], "HEAD", false).unwrap();
    assert_eq!(plan.files_to_restore, ["missing", "modified", "staged"]);
    assert_eq!(plan.files_to_delete, ["added"]);
    let clean = engine.plan_files(&[], "HEAD", true).unwrap();
    assert_eq!(clean.files_to_delete, ["added", "scratch"]);
    let selected = ["modified".into(), "added".into()];
    let plan = engine.plan_files(&selected, "HEAD", true).unwrap();
    assert_eq!(plan.files_to_restore, ["modified"]);
    assert_eq!(plan.files_to_delete, ["added"]);
    let result = engine
        .checkout_files(&selected, "HEAD", true, Some(&plan.workspace_state))
        .unwrap();
    assert!(result.ok, "{}", result.message);
    assert!(!ws.file_path("added").exists());
    assert_eq!(fs::read(ws.file_path("modified")).unwrap(), b"base");
    assert_eq!(fs::read(ws.file_path("scratch")).unwrap(), b"new");
    assert!(!ws.file_path("missing").exists());
    let remaining = engine.plan_files(&[], "HEAD", false).unwrap();
    assert_eq!(remaining.files_to_restore, ["missing", "staged"]);
    assert!(remaining.files_to_delete.is_empty());
    engine.undo(result.backup_ref.as_deref()).unwrap();
    assert_eq!(fs::read(ws.file_path("added")).unwrap(), b"new");
    assert_eq!(fs::read(ws.file_path("modified")).unwrap(), b"new");
    let after = engine.plan_files(&[], "HEAD", false).unwrap();
    assert_eq!(after.files_to_restore, ["missing", "modified", "staged"]);
    assert_eq!(after.files_to_delete, ["added"]);
}

#[tokio::test]
async fn stale_preview_or_expanded_scope_cannot_replace_the_last_undo() {
    let ws = TestWorkspace::new("restore-state");
    checkpoint(&ws, &["file.txt", "other.txt"]);
    let path = ws.file_path("file.txt");
    fs::write(&path, "changed").unwrap();
    let engine = RestoreEngine::new(&ws.path);
    let last = engine.backup_current_state().unwrap();
    let selected = Some(vec!["file.txt".into()]);
    let plan = git_restore_files_plan(ws.workspace_arg(), selected.clone(), None, None)
        .await
        .unwrap();
    assert_eq!(plan.files_to_restore, ["file.txt"]);
    assert!(plan.files_to_delete.is_empty());
    for (paths, clean, edit) in [
        (None, false, false),
        (selected.clone(), true, false),
        (selected.clone(), false, true),
    ] {
        if edit {
            fs::write(&path, "edited!").unwrap();
        }
        let result = git_restore_files(
            ws.workspace_arg(),
            paths,
            None,
            Some(clean),
            Some(plan.workspace_state.clone()),
        )
        .await;
        assert!(!result.ok);
        assert!(
            result.message.starts_with("SNAPSHOT_WORKSPACE_CHANGED:"),
            "{}",
            result.message
        );
        assert!(result.backup_ref.is_none());
    }
    assert_eq!(fs::read(&path).unwrap(), b"edited!");
    engine.undo(Some(&last)).unwrap();
    assert_eq!(fs::read(&path).unwrap(), b"changed");
}

#[test]
fn no_op_preserves_previous_backup() {
    let ws = TestWorkspace::new("restore-noop");
    checkpoint(&ws, &["file.txt"]);
    let engine = RestoreEngine::new(&ws.path);
    let previous = engine.backup_current_state().unwrap();
    let plan = engine.plan_files(&[], "HEAD", true).unwrap();
    assert!(plan.files_to_restore.is_empty() && plan.files_to_delete.is_empty());
    let result = engine
        .checkout_files(&[], "HEAD", true, Some(&plan.workspace_state))
        .unwrap();
    assert!(result.ok && result.backup_ref.is_none());
    engine.undo(Some(&previous)).unwrap();
}

#[test]
fn staged_rename_only_affects_the_two_literal_sides() {
    let ws = TestWorkspace::new("restore-renamed");
    checkpoint(&ws, &["[a]", "a"]);
    fs::rename(ws.file_path("[a]"), ws.file_path("[b]")).unwrap();
    for name in ["a", "b"] {
        fs::write(ws.file_path(name), "unrelated").unwrap();
    }
    let paths = ["[a]".into(), "[b]".into()];
    let stage = crate::git_operations::stage::git_stage_impl(&ws.path, false, &paths);
    assert!(stage.ok, "{}", stage.message);
    let engine = RestoreEngine::new(&ws.path);
    let plan = engine.plan_files(&paths, "HEAD", false).unwrap();
    assert_eq!(plan.files_to_restore, ["[a]"]);
    assert_eq!(plan.files_to_delete, ["[b]"]);
    let done = engine
        .checkout_files(&paths, "HEAD", false, Some(&plan.workspace_state))
        .unwrap();
    assert!(done.ok, "{}", done.message);
    assert_eq!(fs::read(ws.file_path("[a]")).unwrap(), b"base");
    assert!(!ws.file_path("[b]").exists());
    for name in ["a", "b"] {
        assert_eq!(fs::read(ws.file_path(name)).unwrap(), b"unrelated");
    }
}

#[test]
fn discard_staged_mode_even_when_the_disk_content_matches_head() {
    let ws = TestWorkspace::new("restore-mode");
    checkpoint(&ws, &["script"]);
    let repo = crate::git_operations::open_repo(&ws.path).unwrap();
    let mut index = repo.index().unwrap();
    let script = Path::new("script");
    let mut entry = index.get_path(script, 0).unwrap();
    let mode = entry.mode;
    entry.mode = 0o100755;
    index.add(&entry).unwrap();
    index.write().unwrap();
    let result = git_restore_files_impl(&ws.path, &["script".into()], None, None);
    assert!(result.ok, "{}", result.message);
    index.read(true).unwrap();
    assert_eq!(index.get_path(script, 0).unwrap().mode, mode);
}

#[test]
fn selecting_a_child_does_not_remove_an_unselected_parent_file() {
    let ws = TestWorkspace::new("restore-blocker");
    fs::create_dir(ws.file_path("dir")).unwrap();
    checkpoint(&ws, &["dir/child"]);
    fs::remove_file(ws.file_path("dir/child")).unwrap();
    fs::remove_dir(ws.file_path("dir")).unwrap();
    fs::write(ws.file_path("dir"), "important").unwrap();
    let engine = RestoreEngine::new(&ws.path);
    let selection = ["dir/child".into()];
    assert!(engine.plan_files(&selection, "HEAD", true).is_err());
    assert!(!git_restore_files_impl(&ws.path, &selection, None, Some(true)).ok);
    assert_eq!(fs::read(ws.file_path("dir")).unwrap(), b"important");
}

#[test]
fn replacing_a_directory_cannot_quietly_remove_untracked_children() {
    let ws = TestWorkspace::new("restore-dir");
    checkpoint(&ws, &["dir"]);
    fs::remove_file(ws.file_path("dir")).unwrap();
    fs::create_dir(ws.file_path("dir")).unwrap();
    fs::write(ws.file_path("dir/notes"), "only copy").unwrap();
    let engine = RestoreEngine::new(&ws.path);
    assert!(engine.plan_files(&[], "HEAD", false).is_err());
    assert!(!git_restore_files_impl(&ws.path, &[], None, Some(false)).ok);
    assert_eq!(fs::read(ws.file_path("dir/notes")).unwrap(), b"only copy");
    let plan = engine.plan_files(&[], "HEAD", true).unwrap();
    assert_eq!(plan.files_to_delete, ["dir/notes"]);
    assert_eq!(plan.files_to_restore, ["dir"]);
    let result = engine
        .checkout_files(&[], "HEAD", true, Some(&plan.workspace_state))
        .unwrap();
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(ws.file_path("dir")).unwrap(), b"base");
}

#[cfg(windows)]
#[test]
fn deletion_failure_includes_the_actual_backup_sha_for_recovery() {
    use std::os::windows::fs::OpenOptionsExt;
    let ws = TestWorkspace::new("restore-locked");
    checkpoint(&ws, &["tracked"]);
    fs::write(ws.file_path("a"), "first").unwrap();
    fs::write(ws.file_path("z"), "second").unwrap();
    let lock = fs::OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(ws.file_path("z"))
        .unwrap();
    let result = git_restore_files_impl(&ws.path, &[], None, Some(true));
    assert!(!result.ok, "{}", result.message);
    let backup = result
        .backup_ref
        .expect("recoverable after a partial checkout");
    drop(lock);
    RestoreEngine::new(&ws.path).undo(Some(&backup)).unwrap();
    assert_eq!(fs::read(ws.file_path("a")).unwrap(), b"first");
    assert_eq!(fs::read(ws.file_path("z")).unwrap(), b"second");
}

#[cfg(unix)]
#[test]
fn a_real_asterisk_is_a_valid_filename() {
    let ws = TestWorkspace::new("restore-star");
    checkpoint(&ws, &["*", "other"]);
    for name in ["*", "other"] {
        fs::write(ws.file_path(name), "changed").unwrap();
    }
    let result = git_restore_files_impl(&ws.path, &["*".into()], None, Some(true));
    assert!(result.ok, "{}", result.message);
    assert_eq!(fs::read(ws.file_path("*")).unwrap(), b"base");
    assert_eq!(fs::read(ws.file_path("other")).unwrap(), b"changed");
}
