use super::*;
use crate::test_helpers::TestWorkspace;
use std::io::{self, ErrorKind};

pub(super) fn listing(ws: &TestWorkspace) -> Listing<'_> {
    Listing {
        workspace: &ws.path,
        max_depth: 6,
        include_apps: false,
        apply_codepapr_gate: true,
        entries: Vec::new(),
        truncated: false,
    }
}

fn paths(rows: &Listing<'_>) -> Vec<String> {
    rows.entries
        .iter()
        .map(|entry| entry.path.clone())
        .collect()
}

#[test]
fn an_oversized_first_directory_stays_expandable_and_cannot_hide_its_siblings() {
    let ws = TestWorkspace::new("list-budget");
    for dir in ["aaa", "src", "tests"] {
        fs::create_dir(ws.file_path(dir)).unwrap();
    }
    for name in ["aaa/c", "aaa/a", "aaa/b", "src/one", "tests/two", "z.txt"] {
        fs::write(ws.file_path(name), "ok").unwrap();
    }
    let mut root = listing(&ws);
    root.collect_entries(&ws.path, 0, 6).unwrap();
    assert!(root.truncated);
    assert_eq!(
        paths(&root),
        ["aaa", "src", "src/one", "tests", "tests/two", "z.txt"]
    );
    assert!(root.entries[0].has_children);
    let mut expanded = listing(&ws);
    expanded
        .collect_entries(&ws.file_path("aaa"), 0, 6)
        .unwrap();
    assert_eq!(paths(&expanded), ["aaa/a", "aaa/b", "aaa/c"]);
    assert!(!expanded.truncated);
    let mut full = listing(&ws);
    full.collect_entries(&ws.path, 0, 9).unwrap();
    assert_eq!(
        paths(&full),
        [
            "aaa",
            "aaa/a",
            "aaa/b",
            "aaa/c",
            "src",
            "src/one",
            "tests",
            "tests/two",
            "z.txt"
        ]
    );
    assert!(!full.truncated);
}

#[test]
fn the_root_cap_keeps_the_first_visible_names_and_subtrees_stop_at_the_limit() {
    let ws = TestWorkspace::new("list-cap");
    for name in ["z", "a", "c", "e", "b", ".DS_Store", "Thumbs.db"] {
        fs::write(ws.file_path(name), "x").unwrap();
    }
    let mut all = fs::read_dir(&ws.path)
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    all.sort_by_key(|child| std::cmp::Reverse(child.file_name()));
    let mut root = listing(&ws);
    let sorted = root
        .siblings(all.into_iter().map(Ok), true, 2)
        .unwrap()
        .unwrap();
    assert!(root.truncated);
    assert_eq!(
        sorted.into_keys().collect::<Vec<_>>(),
        [OsString::from("a"), OsString::from("b")]
    );
    let mut subtree = listing(&ws);
    let mut children = fs::read_dir(&ws.path).unwrap();
    assert!(subtree.siblings(&mut children, false, 2).unwrap().is_none());
    assert!(
        children.next().is_some(),
        "an overflowing subtree need not be scanned in full"
    );
    assert!(subtree.truncated);
}

#[test]
fn no_spare_budget_still_distinguishes_noise_from_expandable_directories() {
    let ws = TestWorkspace::new("list-hidden");
    fs::create_dir_all(ws.file_path("dir/.git")).unwrap();
    fs::write(ws.file_path("dir/.DS_Store"), "").unwrap();
    let mut empty = listing(&ws);
    empty.collect_entries(&ws.path, 0, 1).unwrap();
    assert!(!empty.truncated);
    assert!(!empty.entries[0].has_children);
    fs::write(ws.file_path("dir/main.rs"), "").unwrap();
    let mut visible = listing(&ws);
    visible.collect_entries(&ws.path, 0, 1).unwrap();
    assert!(visible.truncated);
    assert!(visible.entries[0].has_children);
}

#[test]
fn unreadable_and_resource_limited_scans_surface_the_error_instead_of_a_partial_listing() {
    let ws = TestWorkspace::new("list-failure");
    fs::write(ws.file_path("file"), "").unwrap();
    for kind in [ErrorKind::PermissionDenied, ErrorKind::OutOfMemory] {
        let mut scan = listing(&ws);
        let children = fs::read_dir(&ws.path)
            .unwrap()
            .chain(std::iter::once(Err(io::Error::new(
                kind,
                "fixture failure",
            ))));
        let error = scan.siblings(children, true, 1).err().unwrap();
        assert!(error.contains("fixture failure"));
        assert!(scan.entries.is_empty());
    }
    assert!(listing(&ws)
        .collect_entries(&ws.file_path("file"), 0, 1)
        .is_err());
    assert!(!listing(&ws).has_visible_children(&ws.file_path("missing")));
}

#[cfg(unix)]
#[test]
fn a_directory_link_remains_a_leaf() {
    let ws = TestWorkspace::new("list-link");
    fs::create_dir(ws.file_path("real")).unwrap();
    fs::write(ws.file_path("real/file"), "").unwrap();
    std::os::unix::fs::symlink("real", ws.file_path("link")).unwrap();
    let mut scan = listing(&ws);
    scan.collect_entries(&ws.path, 0, 10).unwrap();
    assert_eq!(paths(&scan), ["link", "real", "real/file"]);
    assert!(!scan.entries[0].is_dir);
}
