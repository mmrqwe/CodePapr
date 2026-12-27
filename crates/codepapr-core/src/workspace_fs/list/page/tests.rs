use super::super::{tests::listing, DirectoryPage};
use crate::test_helpers::TestWorkspace;
use std::fs;

fn assert_page(
    ws: &TestWorkspace,
    request: DirectoryPage,
    range: Option<(usize, usize)>,
    expected: &[&str],
) {
    let mut scan = listing(ws);
    let result = scan.collect_page(&ws.file_path("big"), request, 3).unwrap();
    assert_eq!(result.map(|page| (page.start, page.total)), range);
    assert_eq!(scan.truncated, range.is_some());
    assert_eq!(
        scan.entries
            .iter()
            .map(|entry| entry.name.as_str())
            .collect::<Vec<_>>(),
        expected
    );
    if let Some(dir) = scan.entries.iter().find(|e| e.name == "z-dir") {
        assert!(dir.has_children);
    }
}

#[test]
fn both_directions_cover_each_visible_sibling_once_and_do_not_mix_in_descendants() {
    let ws = TestWorkspace::new("list-paging");
    for dir in ["big/.git", "big/z-dir", "big/a-dir"] {
        fs::create_dir_all(ws.file_path(dir)).unwrap();
    }
    for name in [
        "z-dir/inside",
        "a",
        "b",
        "c",
        "d",
        " 0 [x]",
        "中文",
        ".DS_Store",
        "Thumbs.db",
    ] {
        fs::write(ws.file_path(&format!("big/{name}")), "file").unwrap();
    }
    let first = &["a-dir", "z-dir", " 0 [x]"];
    assert_page(&ws, DirectoryPage::First, Some((0, 8)), first);
    assert_page(
        &ws,
        DirectoryPage::After {
            name: " 0 [x]".into(),
            is_dir: false,
        },
        Some((3, 8)),
        &["a", "b", "c"],
    );
    assert_page(
        &ws,
        DirectoryPage::After {
            name: "c".into(),
            is_dir: false,
        },
        Some((6, 8)),
        &["d", "中文"],
    );
    assert_page(
        &ws,
        DirectoryPage::Before {
            name: "d".into(),
            is_dir: false,
        },
        Some((3, 8)),
        &["a", "b", "c"],
    );
    assert_page(
        &ws,
        DirectoryPage::Before {
            name: "a".into(),
            is_dir: false,
        },
        Some((0, 8)),
        first,
    );
    assert_page(
        &ws,
        DirectoryPage::From {
            name: "z-dir".into(),
            is_dir: true,
        },
        Some((1, 8)),
        &["z-dir", " 0 [x]", "a"],
    );
    assert_page(
        &ws,
        DirectoryPage::From {
            name: "中文".into(),
            is_dir: false,
        },
        Some((7, 8)),
        &["中文"],
    );
}

#[test]
fn anchored_pages_tolerate_inserts_deleted_boundaries_and_the_last_page_disappearing() {
    let ws = TestWorkspace::new("list-paging-change");
    fs::create_dir(ws.file_path("big")).unwrap();
    for name in ["big/a", "big/b", "big/c", "big/d", "big/e"] {
        fs::write(ws.file_path(name), "x").unwrap();
    }
    assert_page(&ws, DirectoryPage::First, Some((0, 5)), &["a", "b", "c"]);
    let after = || DirectoryPage::After {
        name: "c".into(),
        is_dir: false,
    };
    fs::write(ws.file_path("big/0"), "ok").unwrap();
    assert_page(&ws, after(), Some((4, 6)), &["d", "e"]);
    fs::remove_file(ws.file_path("big/c")).unwrap();
    assert_page(&ws, after(), Some((3, 5)), &["d", "e"]);
    fs::remove_file(ws.file_path("big/d")).unwrap();
    fs::remove_file(ws.file_path("big/e")).unwrap();
    fs::write(ws.file_path("big/b1"), "").unwrap();
    assert_page(&ws, after(), Some((0, 4)), &["0", "a", "b"]);
    fs::remove_file(ws.file_path("big/b1")).unwrap();
    assert_page(&ws, after(), None, &["0", "a", "b"]);
}

#[test]
fn range_counts_use_the_same_app_noise_and_active_publication_filters() {
    let ws = TestWorkspace::new("paging-visibility");
    for dir in [".git", ".CodePapr/apps/demo", "node_modules"] {
        fs::create_dir_all(ws.file_path(dir)).unwrap();
    }
    let user_file = ".cp-0123456789abcdef.tmp";
    for file in [
        user_file,
        ".CodePapr/apps/demo/app.js",
        ".CodePapr/private",
        "node_modules/pkg.js",
        "main.rs",
    ] {
        fs::write(ws.file_path(file), "x").unwrap();
    }
    let active = fs::File::create(ws.file_path(".cp-1234567890abcdef.tmp")).unwrap();
    active.lock().unwrap();
    let mut scan = listing(&ws);
    let range = scan
        .collect_page(&ws.path, DirectoryPage::First, 2)
        .unwrap()
        .unwrap();
    assert_eq!(range.total, 3);
    assert_eq!(scan.entries[0].path, "node_modules");
    assert!(scan.entries[0].has_children);
    assert_eq!(scan.entries[1].path, user_file);

    let mut apps = listing(&ws);
    apps.include_apps = true;
    assert!(apps
        .collect_page(&ws.path, DirectoryPage::First, 50)
        .unwrap()
        .is_none());
    let paths: Vec<_> = apps
        .entries
        .iter()
        .map(|entry| entry.path.as_str())
        .collect();
    assert!(paths.contains(&".CodePapr/apps/demo/app.js"));
    assert!(!paths.contains(&".CodePapr/private"));
    assert!(!paths.contains(&"node_modules/pkg.js"));
}

#[test]
fn page_fields_are_opt_in_and_depth_truncation_alone_does_not_add_a_range() {
    let ws = TestWorkspace::new("list-paging-wire");
    fs::create_dir_all(ws.file_path("src")).unwrap();
    fs::write(ws.file_path("src/file"), "file").unwrap();
    for page in [None, Some(DirectoryPage::First)] {
        let result = super::super::list(ws.workspace_arg(), None, Some(50), None, page).unwrap();
        let value = serde_json::to_value(result).unwrap();
        assert_eq!(value["truncated"], true);
        assert!(value.get("page").is_none());
        assert_eq!(value["entries"][1]["path"], "src/file");
    }
    let input = serde_json::json!({"direction":"from","name":"contains spaces","isDir":true});
    let request: DirectoryPage = serde_json::from_value(input.clone()).unwrap();
    assert_eq!(serde_json::to_value(request).unwrap(), input);
}
