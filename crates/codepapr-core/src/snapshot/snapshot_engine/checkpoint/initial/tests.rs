use super::*;
use crate::snapshot::SnapshotEngine;
use crate::test_helpers::TestWorkspace;
use std::fs;

#[test]
fn parallel_import_matches_serial_bytes_and_never_publishes_an_index() {
    let ws = TestWorkspace::new("cp-import");
    let git = git2::Repository::init(&ws.path).unwrap();
    fs::write(ws.file_path("first"), b"user staging").unwrap();
    let mut user = git.index().unwrap();
    user.add_path(Path::new("first")).unwrap();
    user.write().unwrap();
    let original = fs::read(git.path().join("index")).unwrap();
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let before = snapshots.head_sha();
    let repo = shadow::open(&ws.path).unwrap();
    let stored_index = || fs::read(repo.path().join("index")).ok();
    let stored = stored_index();
    fs::write(ws.file_path(".gitattributes"), "*.txt text eol=lf ident\n").unwrap();
    fs::create_dir(ws.file_path("项目 X")).unwrap();
    let mut paths = vec![PathBuf::from(".gitattributes"), PathBuf::from("first")];
    for i in (0..32).rev() {
        paths.push(PathBuf::from(format!("项目 X/[{i}].txt")));
    }
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        paths.push(std::ffi::OsString::from_vec(b"raw-\xff".to_vec()).into());
    }
    for path in &paths[1..] {
        fs::write(ws.path.join(path), b"$Id: unchanged $\r\n").unwrap();
    }
    let mut index = repo.index().unwrap();
    parallel(&ws.path, &mut index, &paths, 4).unwrap();
    assert_eq!(index.len(), paths.len());
    let parallel_tree = index.write_tree().unwrap();
    for path in &paths {
        let entry = index.get_path(&git_relative_path(path), 0).unwrap();
        assert_eq!(
            repo.find_blob(entry.id).unwrap().content(),
            fs::read(ws.path.join(path)).unwrap()
        );
    }
    index.clear().unwrap();
    fill(&mut index, &paths, &AtomicBool::new(false)).unwrap();
    assert_eq!(index.write_tree().unwrap(), parallel_tree);
    assert_eq!(stored_index(), stored);
    assert_eq!(snapshots.head_sha(), before);
    assert_eq!(fs::read(git.path().join("index")).unwrap(), original);
}

#[test]
fn missing_files_on_the_caller_and_workers_leave_the_baseline_retryable() {
    let ws = TestWorkspace::new("cp-worker-failed");
    let snapshots = SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let before = snapshots.head_sha();
    let files: Vec<_> = (0..12).map(|i| PathBuf::from(format!("{i}.txt"))).collect();
    for file in &files {
        fs::write(ws.path.join(file), b"data").unwrap();
    }
    for failed in [0, 6] {
        let path = ws.path.join(&files[failed]);
        fs::remove_file(&path).unwrap();
        let repo = shadow::open(&ws.path).unwrap();
        let mut index = repo.index().unwrap();
        let error = parallel(&ws.path, &mut index, &files, 4).unwrap_err();
        assert!(error.contains(&format!("{failed}.txt")), "{error}");
        assert_eq!(snapshots.head_sha(), before);
        assert!(shadow::open(&ws.path).unwrap().index().unwrap().is_empty());
        fs::write(path, b"retry").unwrap();
    }
    assert_eq!(snapshots.create("retry").unwrap().file_count, files.len());
}
