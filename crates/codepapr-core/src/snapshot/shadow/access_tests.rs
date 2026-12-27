use crate::git_operations::{
    branch::git_branch_checkout_impl, commit::git_commit_impl, stage::git_stage_impl,
    status::git_status_impl,
};
use crate::snapshot::{DiffEngine, RestoreEngine, SnapshotEngine};
use crate::test_helpers::TestWorkspace;
use std::{fs, thread, time::Duration};

fn lock_file(ws: &TestWorkspace) -> fs::File {
    fs::create_dir_all(ws.file_path(".CodePapr")).unwrap();
    fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(ws.file_path(".CodePapr/shadow-git.lock"))
        .unwrap()
}

fn busy(message: &str) {
    assert!(message.contains("SNAPSHOT_BUSY"), "{message}");
}

#[test]
fn a_foreign_writer_excludes_setup_and_upgrades_before_any_disk_changes() {
    let ws = TestWorkspace::new("shadow-init-busy");
    let snapshots = SnapshotEngine::new(&ws.path);
    let guard = lock_file(&ws);
    guard.lock().unwrap();
    let pending = snapshots.ensure();
    assert!(!pending.ready && !pending.rebuilt);
    busy(pending.error.as_deref().unwrap());
    assert!(!ws.file_path(".CodePapr/git").exists());
    drop(guard);
    assert!(snapshots.ensure().ready);
    let attributes = ws.file_path(".CodePapr/git/.git/info/attributes");
    fs::write(&attributes, "legacy\n").unwrap();
    let guard = lock_file(&ws);
    guard.lock().unwrap();
    busy(snapshots.ensure().error.as_deref().unwrap());
    assert_eq!(fs::read(&attributes).unwrap(), b"legacy\n");
    drop(guard);
    assert!(snapshots.ensure().ready);
    assert!(fs::read(attributes)
        .unwrap()
        .starts_with(b"legacy\n* -text "));
}

#[test]
fn a_competing_writer_cannot_stage_commit_switch_or_reset_a_shadow_transaction() {
    let ws = TestWorkspace::new("shadow-busy");
    let snapshots = SnapshotEngine::new(&ws.path);
    let restore = RestoreEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("note"), "before").unwrap();
    let base = snapshots.create("before").unwrap();
    fs::write(ws.file_path("note"), "uncommitted").unwrap();
    let index = ws.file_path(".CodePapr/git/.git/index");
    let original = fs::read(&index).unwrap();
    let guard = lock_file(&ws);
    guard.lock().unwrap();

    busy(&snapshots.create("other").unwrap_err());
    busy(&git_stage_impl(&ws.path, false, &["note".into()]).message);
    busy(&git_commit_impl(&ws.path, "other", true, &[], false).message);
    busy(&git_branch_checkout_impl(&ws.path, "other", true, false, None).message);
    busy(&restore.plan(&base.sha).unwrap_err());
    busy(&restore.execute(&base.sha).unwrap_err());
    busy(&restore.undo(None).unwrap_err());
    busy(&restore.backup_current_state().unwrap_err());
    busy(&restore.plan_files(&[], "HEAD", false).unwrap_err());
    busy(
        &restore
            .checkout_files(&[], "HEAD", false, None)
            .unwrap_err(),
    );
    busy(&git_status_impl(&ws.path).message.unwrap());
    let diff = DiffEngine::new(&ws.path);
    busy(&diff.diff_snapshots("HEAD", "WORKTREE").unwrap_err());
    busy(&diff.diff_snapshots("HEAD~1", "HEAD").unwrap_err());
    assert!(diff
        .diff_snapshots(&base.sha, &base.sha)
        .unwrap()
        .is_empty());
    assert_eq!(diff.file_content(&base.sha, "note").unwrap(), "before");
    assert_eq!(snapshots.head_sha().as_deref(), Some(base.sha.as_str()));
    assert_eq!(fs::read(&index).unwrap(), original);
    assert_eq!(fs::read(ws.file_path("note")).unwrap(), b"uncommitted");
    drop(guard);
    assert!(git_stage_impl(&ws.path, false, &["note".into()]).ok);
    assert_eq!(diff.index_file_content("note").unwrap(), "uncommitted");
}

#[test]
fn readers_can_coexist_and_brief_contention_does_not_lose_a_checkpoint() {
    let ws = TestWorkspace::new("shadow-reader");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("note"), "new").unwrap();
    let reader = lock_file(&ws);
    reader.lock_shared().unwrap();
    assert!(git_status_impl(&ws.path).available);
    busy(&snapshots.create("blocked").unwrap_err());
    let release = thread::spawn(move || {
        thread::sleep(Duration::from_millis(30));
        drop(reader);
    });
    let first = snapshots.create("first").unwrap();
    release.join().unwrap();
    assert_eq!(first.file_count, 1);
    assert_eq!(snapshots.list(10).len(), 2);
}

#[test]
fn setup_in_progress_never_redirects_staging_to_the_project_repository() {
    let ws = TestWorkspace::new("shadow-setup-gap");
    let project = git2::Repository::init(&ws.path).unwrap();
    fs::write(ws.file_path("note"), "project text").unwrap();
    let writer = lock_file(&ws);
    writer.lock().unwrap();
    let result = git_stage_impl(&ws.path, false, &["note".into()]);
    assert!(!result.ok, "{}", result.message);
    busy(&result.message);
    assert!(!project.path().join("index").exists());
    assert!(!ws.file_path(".CodePapr/git").exists());
    drop(writer);
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    assert!(git_stage_impl(&ws.path, false, &["note".into()]).ok);
    assert!(!project.path().join("index").exists());
    assert_eq!(
        DiffEngine::new(&ws.path)
            .index_file_content("note")
            .unwrap(),
        "project text"
    );
}

#[test]
fn ordinary_git_does_not_use_or_create_a_shadow_lock() {
    let ws = TestWorkspace::new("git-no-shadow");
    let repo = git2::Repository::init(&ws.path).unwrap();
    fs::write(ws.file_path("note"), "ordinary").unwrap();
    assert!(git_status_impl(&ws.path).available);
    assert!(git_stage_impl(&ws.path, false, &["note".into()]).ok);
    assert_eq!(repo.index().unwrap().len(), 1);
    assert!(!ws.file_path(".CodePapr").exists());
}
