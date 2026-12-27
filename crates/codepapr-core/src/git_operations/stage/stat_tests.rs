use super::*;
use crate::snapshot::SnapshotEngine;
use std::fs;

#[test]
fn stage_and_commit_all_recheck_bytes_when_timestamps_and_sizes_match() {
    use crate::{git_operations::commit::git_commit_impl, snapshot::shadow};
    use std::time::{Duration, UNIX_EPOCH};

    let ws = crate::test_helpers::TestWorkspace::new("git-stage-stat");
    let project = git2::Repository::init(&ws.path).unwrap();
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    fs::write(ws.file_path(".gitattributes"), "*.txt text eol=lf ident\n").unwrap();
    let name = "[a].txt";
    let file = ws.file_path(name);
    let replace = |text: &str| {
        fs::write(&file, text).unwrap();
        fs::File::options()
            .write(true)
            .open(&file)
            .unwrap()
            .set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))
            .unwrap();
    };
    let indexed = || {
        let repo = shadow::open(&ws.path).unwrap();
        let entry = repo.index().unwrap().get_path(Path::new(name), 0).unwrap();
        let blob = repo.find_blob(entry.id).unwrap();
        blob.content().to_vec()
    };
    replace("old\r\n");
    fs::write(ws.file_path("a.txt"), "original").unwrap();
    engine.create("base").unwrap();
    replace("new\r\n");
    fs::write(ws.file_path("a.txt"), "changed").unwrap();
    assert!(git_stage_impl(&ws.path, false, &["a.txt".into()]).ok);
    assert_eq!(indexed(), b"old\r\n");
    let staged = git_stage_impl(&ws.path, true, &[]);
    assert!(staged.ok, "{}", staged.message);
    assert_eq!(indexed(), b"new\r\n");
    assert_eq!(
        git_stage_impl(&ws.path, true, &[]).message,
        "已暂存 0 个路径"
    );
    replace("end\r\n");
    let result = git_commit_impl(&ws.path, "all", true, &[], false);
    assert!(result.ok, "{}", result.message);
    assert_eq!(indexed(), b"end\r\n");
    let repo = shadow::open(&ws.path).unwrap();
    let tree = repo.head().unwrap().peel_to_tree().unwrap();
    let oid = tree.get_name(name).unwrap().id();
    assert_eq!(repo.find_blob(oid).unwrap().content(), b"end\r\n");
    assert!(!project.path().join("index").exists());
    assert!(project.references().unwrap().next().is_none());
}

#[test]
fn stage_all_still_respects_skip_worktree_and_assume_unchanged() {
    let ws = crate::test_helpers::TestWorkspace::new("git-stage-flags");
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    for name in ["skip", "assume"] {
        fs::write(ws.file_path(name), "initial").unwrap();
    }
    engine.create("base").unwrap();
    let repo = crate::snapshot::shadow::open(&ws.path).unwrap();
    let mut index = repo.index().unwrap();
    for name in ["skip", "assume"] {
        let mut entry = index.get_path(Path::new(name), 0).unwrap();
        if name == "skip" {
            entry.flags_extended |= IndexEntryExtendedFlag::SKIP_WORKTREE.bits();
            entry.flags |= IndexEntryFlag::EXTENDED.bits();
        } else {
            entry.flags |= IndexEntryFlag::VALID.bits();
        }
        index.add(&entry).unwrap();
        fs::write(ws.file_path(name), "changed externally").unwrap();
    }
    index.write().unwrap();
    let result = git_stage_impl(&ws.path, true, &[]);
    assert!(result.ok, "{}", result.message);
    index.read(true).unwrap();
    for name in ["skip", "assume"] {
        let entry = index.get_path(Path::new(name), 0).unwrap();
        assert_eq!(repo.find_blob(entry.id).unwrap().content(), b"initial");
    }
}
