//! Exact selections in the workbench must never inherit Git's glob syntax.
use super::{diff_for_paths, git_diff_impl};
use crate::{
    git_operations::{
        commit::git_commit_impl, restore_files::git_restore_files_impl, stage::git_stage_impl,
    },
    snapshot::SnapshotEngine,
    test_helpers::TestWorkspace,
};
use std::{fs, path::Path};

fn file_diff(ws: &Path, spec: &str, staged: bool) -> crate::snapshot::GitDiffResult {
    diff_for_paths(ws, staged, &[spec.into()], true)
}

#[test]
fn literal_selection_is_relative_to_a_nested_project_and_cannot_expand_a_directory() {
    let ws = TestWorkspace::new("single-file-scope");
    let _repo = git2::Repository::init(&ws.path).unwrap();
    let sub = ws.file_path("目录 [ab]");
    let outside = ws.file_path("目录 a");
    for dir in [&sub, &outside] {
        fs::create_dir_all(dir.join("子 [ab]")).unwrap();
        fs::write(
            dir.join("子 [ab]").join("[a].txt"),
            if dir == &sub {
                "inside\n"
            } else {
                "sibling project\n"
            },
        )
        .unwrap();
        fs::write(dir.join("子 [ab]").join("a.txt"), "sibling file\n").unwrap();
    }
    let paths = ["./子 [ab]/[a].txt".into(), "子 [ab]/a.txt".into()];
    let sibling = git_stage_impl(&outside, false, &paths);
    assert!(sibling.ok, "{}", sibling.message);
    for staged in [false, true] {
        if staged {
            let result = git_stage_impl(&sub, false, &paths);
            assert!(result.ok, "{}", result.message);
        }
        let exact = file_diff(&sub, &paths[0], staged);
        assert!(exact.available, "{exact:?}");
        assert_eq!(exact.files.len(), 1, "{exact:?}");
        assert_eq!(exact.files[0].path, "子 [ab]/[a].txt");
        assert!(exact.diff.contains("+inside"), "{exact:?}");
        assert!(!exact.diff.contains("sibling"));
        #[cfg(windows)]
        assert_eq!(file_diff(&sub, r"子 [ab]\[a].txt", staged).diff, exact.diff);
        let directory = file_diff(&sub, "子 [ab]", staged);
        assert!(directory.files.is_empty(), "{directory:?}");
        let glob = git_diff_impl(&sub, staged, &["*.txt".into()]);
        assert_eq!(glob.files.len(), 2, "{glob:?}");
    }
    for invalid in [
        ".",
        "../a.txt",
        "子 [ab]/../a.txt",
        "/.CodePapr",
        "/a.txt",
        ".CodePapr/state.json",
    ] {
        assert!(!file_diff(&sub, invalid, false).available, "{invalid}");
    }
    assert!(!diff_for_paths(&sub, false, &[], true).available);
}

#[test]
fn selected_commit_and_discard_leave_a_matching_staged_sibling_alone() {
    let ws = TestWorkspace::new("literal-path-actions");
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    for name in ["[a].txt", "a.txt"] {
        fs::write(ws.file_path(name), "base\n").unwrap();
    }
    engine.create("base").unwrap();
    fs::write(ws.file_path("a.txt"), "sibling staged\n").unwrap();
    assert!(git_stage_impl(&ws.path, false, &["a.txt".into()]).ok);
    fs::write(ws.file_path("a.txt"), "sibling working\n").unwrap();
    fs::write(ws.file_path("[a].txt"), "selected\n").unwrap();
    let chosen = ["./[a].txt".into()];
    let commit = git_commit_impl(&ws.path, "selected only", false, &chosen, false);
    assert!(commit.ok, "{}", commit.message);
    fs::write(ws.file_path("[a].txt"), "temporary\n").unwrap();
    let undo = git_restore_files_impl(&ws.path, &chosen, None, None);
    assert!(undo.ok, "{}", undo.message);
    assert_eq!(fs::read(ws.file_path("[a].txt")).unwrap(), b"selected\n");
    assert_eq!(
        fs::read(ws.file_path("a.txt")).unwrap(),
        b"sibling working\n"
    );
    let staged = git_diff_impl(&ws.path, true, &[]);
    assert_eq!(staged.files.len(), 1);
    assert_eq!(staged.files[0].path, "a.txt");
    assert!(staged.diff.contains("+sibling staged"));
}

#[cfg(unix)]
#[test]
fn posix_wildcards_and_backslashes_remain_valid_file_names() {
    let ws = TestWorkspace::new("literal-special");
    let _repo = git2::Repository::init(&ws.path).unwrap();
    let names = [
        "*.txt",
        "?.txt",
        r"back\slash.txt",
        "a.txt",
        "backslash.txt",
    ];
    for name in names {
        fs::write(ws.file_path(name), format!("file {name}\n")).unwrap();
    }
    let paths = names.map(str::to_owned);
    for staged in [false, true] {
        if staged {
            assert!(git_stage_impl(&ws.path, false, &paths).ok);
        }
        for name in names {
            let result = file_diff(&ws.path, name, staged);
            assert_eq!(result.files.len(), 1, "{result:?}");
            assert_eq!(result.files[0].path, name);
        }
    }
}

#[test]
fn only_a_similar_explicit_pair_is_a_rename() {
    let ws = TestWorkspace::new("literal-rename");
    let engine = SnapshotEngine::new(&ws.path);
    assert!(engine.ensure().ready);
    let old = ws.file_path("old [a].txt");
    let new = ws.file_path("new [a].txt");
    fs::write(&old, "original.txt\n").unwrap();
    engine.create("base").unwrap();
    fs::rename(&old, &new).unwrap();
    let pair = ["old [a].txt".into(), "new [a].txt".into()];
    let stage = git_stage_impl(&ws.path, false, &pair);
    assert!(stage.ok, "{}", stage.message);
    fs::write(&new, "original.txt\nplus\n").unwrap();
    for staged in [false, true] {
        let result = diff_for_paths(&ws.path, staged, &pair, true);
        assert_eq!(result.files.len(), 1, "{result:?}");
        let rename = &result.files[0];
        assert_eq!(rename.status, "R");
        assert_eq!(rename.old_path.as_deref(), Some("old [a].txt"));
        assert_eq!(rename.path, "new [a].txt");
        assert_eq!(
            (rename.additions, rename.deletions),
            (usize::from(!staged), 0)
        );
    }
    fs::write(&new, "original.txt\nFurther edits\n").unwrap();
    let result = diff_for_paths(&ws.path, false, &pair, true);
    assert_eq!(result.files.len(), 2, "{result:?}");
}
