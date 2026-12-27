use super::{shadow, RestoreEngine, SnapshotEngine};
use crate::test_helpers::TestWorkspace;
use git2::Repository;
use std::fs;
use std::path::Path;
use std::time::{Duration, UNIX_EPOCH};

#[test]
fn preserved_mtime_and_size_still_capture_disk_bytes_and_roundtrip() {
    let ws = TestWorkspace::new("cp-same-stat");
    let project = Repository::init(&ws.path).unwrap();
    fs::write(
        ws.file_path(".gitattributes"),
        "*.txt text eol=lf ident filter=test\n",
    )
    .unwrap();
    let name = "版本 1.txt";
    let file = ws.file_path(name);
    let write = |bytes: &[u8]| {
        fs::write(&file, bytes).unwrap();
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
            .unwrap();
    };
    write(b"old text\r\n");
    let mut index = project.index().unwrap();
    index.add_path(Path::new(name)).unwrap();
    index.write().unwrap();
    let git_state = || ["index", "HEAD"].map(|p| fs::read(project.path().join(p)).unwrap());
    let before = git_state();

    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let repo = shadow::open(&ws.path).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.autocrlf", true)
        .unwrap();
    let base = snapshots.create("before").unwrap();
    write(b"new text\r\n");
    let next = snapshots.create("after").unwrap();
    assert_ne!(next.sha, base.sha);
    assert_eq!(snapshots.create("again").unwrap().sha, next.sha);
    let restore = RestoreEngine::new(&ws.path);
    let backup = restore.execute(&base.sha).unwrap().backup_sha.unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"old text\r\n");
    restore.undo(Some(&backup)).unwrap();
    assert_eq!(fs::read(&file).unwrap(), b"new text\r\n");
    assert_eq!(snapshots.head_sha().unwrap(), next.sha);
    assert_eq!(git_state(), before);
    assert!(project.references().unwrap().next().is_none());
}

#[test]
fn project_exclude_change_rechecks_the_file_set_without_workspace_edits() {
    let ws = TestWorkspace::new("cp-excludes");
    let project = Repository::init(&ws.path).unwrap();
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("keep"), "workspace").unwrap();
    fs::write(ws.file_path("local"), "user file").unwrap();
    let base = snapshots.create("all").unwrap();
    let exclude = project.path().join("info/exclude");
    fs::write(&exclude, "local\n").unwrap();
    let filtered = snapshots.create("local excluded").unwrap();
    assert_ne!(filtered.sha, base.sha);
    assert_eq!(filtered.file_count, 1);
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    assert!(tree.get_name("local").is_none());
    assert!(tree.get_name("keep").is_some());
    assert_eq!(fs::read(ws.file_path("local")).unwrap(), b"user file");
    fs::write(&exclude, "").unwrap();
    assert_eq!(snapshots.create("included").unwrap().file_count, 2);
}

#[test]
fn replacing_a_file_by_a_directory_and_renaming_case_use_disk_spelling() {
    let ws = TestWorkspace::new("cp-paths");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("entry"), "old").unwrap();
    fs::write(ws.file_path("First"), "same").unwrap();
    snapshots.create("base").unwrap();
    fs::remove_file(ws.file_path("entry")).unwrap();
    fs::create_dir(ws.file_path("entry")).unwrap();
    fs::write(ws.file_path("entry/new"), "new").unwrap();
    fs::rename(ws.file_path("First"), ws.file_path("tmp")).unwrap();
    fs::rename(ws.file_path("tmp"), ws.file_path("first")).unwrap();
    snapshots.create("directory").unwrap();
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    assert!(tree.get_path(Path::new("entry/new")).is_ok());
    assert!(tree.get_name("First").is_none());
    assert!(tree.get_name("first").is_some());
    fs::remove_file(ws.file_path("entry/new")).unwrap();
    fs::remove_dir(ws.file_path("entry")).unwrap();
    fs::write(ws.file_path("entry"), "back").unwrap();
    snapshots.create("file").unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    assert_eq!(tree.get_name("entry").unwrap().filemode(), 0o100644);
}

#[test]
fn untrusted_filemode_keeps_executable_from_another_platform() {
    let ws = TestWorkspace::new("cp-mode");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("run"), "before").unwrap();
    snapshots.create("base").unwrap();
    let repo = shadow::open(&ws.path).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.filemode", false)
        .unwrap();
    let mut index = repo.index().unwrap();
    let mut entry = index.get_path(Path::new("run"), 0).unwrap();
    entry.mode = 0o100755;
    index.add(&entry).unwrap();
    index.write().unwrap();
    let parent = repo.head().unwrap().peel_to_commit().unwrap();
    let executable = repo.find_tree(index.write_tree().unwrap()).unwrap();
    let sig = repo.signature().unwrap();
    repo.commit(
        Some("HEAD"),
        &sig,
        &sig,
        "executable",
        &executable,
        &[&parent],
    )
    .unwrap();
    fs::write(ws.file_path("run"), "after").unwrap();
    snapshots.create("edit").unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    assert_eq!(tree.get_name("run").unwrap().filemode(), 0o100755);
}

#[test]
fn lost_loose_blob_is_recreated_from_the_verified_disk_file() {
    let ws = TestWorkspace::new("cp-missing");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("keep"), "only copy").unwrap();
    let base = snapshots.create("base").unwrap();
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    let blob = tree.get_name("keep").unwrap().id();
    let name = blob.to_string();
    let object = repo
        .path()
        .join("objects")
        .join(&name[..2])
        .join(&name[2..]);
    #[cfg(windows)]
    {
        let permissions = ws.file_path("keep").metadata().unwrap().permissions();
        fs::set_permissions(&object, permissions).unwrap();
    }
    fs::remove_file(object).unwrap();
    assert_eq!(snapshots.create("recover").unwrap().sha, base.sha);
    let repo = shadow::open(&ws.path).unwrap();
    assert_eq!(repo.find_blob(blob).unwrap().content(), b"only copy");
}

#[cfg(unix)]
#[test]
fn replaced_file_symlink_is_not_reused_or_followed() {
    let ws = TestWorkspace::new("cp-link");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    fs::write(ws.file_path("keep"), "keep").unwrap();
    fs::write(ws.file_path("link"), "old").unwrap();
    let first = snapshots.create("before").unwrap();
    fs::remove_file(ws.file_path("link")).unwrap();
    std::os::unix::fs::symlink(ws.file_path("keep"), ws.file_path("link")).unwrap();
    let next = snapshots.create("after").unwrap();
    assert_ne!(next.sha, first.sha);
    assert_eq!(next.file_count, 1);
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    assert!(tree.get_name("link").is_none());
    assert!(ws.file_path("link").is_symlink());
}

#[cfg(unix)]
#[test]
fn changing_only_the_executable_bit_updates_a_trusted_mode() {
    use std::os::unix::fs::PermissionsExt;
    let ws = TestWorkspace::new("cp-chmod");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let repo = shadow::open(&ws.path).unwrap();
    repo.config()
        .unwrap()
        .set_bool("core.filemode", true)
        .unwrap();
    let file = ws.file_path("run");
    fs::write(&file, "same").unwrap();
    for (mode, expected) in [(0o644, 0o100644), (0o755, 0o100755), (0o644, 0o100644)] {
        fs::set_permissions(&file, fs::Permissions::from_mode(mode)).unwrap();
        snapshots.create("mode").unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        assert_eq!(tree.get_name("run").unwrap().filemode(), expected);
    }
}
