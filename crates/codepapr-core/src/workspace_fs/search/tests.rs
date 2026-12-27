use super::{search_workspace_paths, SearchRequest};
use crate::test_helpers::TestWorkspace;
use std::fs;

#[tokio::test]
async fn files_only_skips_directories_before_the_quota_and_preserves_default_search() {
    let ws = TestWorkspace::new("path-search-directory-limit");
    for i in 0..125 {
        fs::create_dir(ws.file_path(&format!("needle-{i}"))).unwrap();
    }
    fs::write(ws.file_path("needle-z.md"), "fixture").unwrap();
    let result = SearchRequest {
        workspace_path: ws.workspace_arg(),
        query: "needle".into(),
        max_results: Some(1),
        ..Default::default()
    }
    .paths(true)
    .await
    .unwrap();
    assert!(!result.truncated);
    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.matches[0].name, "needle-z.md");
    assert!(!result.matches[0].is_dir);

    let mixed = search_workspace_paths(
        ws.workspace_arg(),
        "needle".into(),
        None,
        None,
        Some(5),
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    assert!(mixed.truncated);
    assert!(mixed.matches.iter().any(|m| m.is_dir));
}

#[tokio::test]
async fn files_only_ranks_exact_names_above_prefixes_substrings_and_parent_matches() {
    let ws = TestWorkspace::new("path-search-priority");
    for dir in ["a-index.ts-dir", "zzz"] {
        fs::create_dir(ws.file_path(dir)).unwrap();
    }
    for path in [
        "a-index.ts-dir/a.txt",
        "b-index.ts",
        "index.ts.map",
        "zzz/index.ts",
    ] {
        fs::write(ws.file_path(path), "x").unwrap();
    }
    for (limit, truncated) in [(1, true), (4, false)] {
        let result = SearchRequest {
            workspace_path: ws.workspace_arg(),
            query: "INDEX.TS".into(),
            case_sensitive: Some(false),
            is_regexp: Some(false),
            max_results: Some(limit),
            ..Default::default()
        }
        .paths(true)
        .await
        .unwrap();
        let names: Vec<_> = result
            .matches
            .iter()
            .map(|entry| entry.name.as_str())
            .collect();
        assert_eq!(
            names,
            &["index.ts", "index.ts.map", "b-index.ts", "a.txt"][..limit]
        );
        assert_eq!(result.truncated, truncated);
    }
}

#[tokio::test]
async fn parallel_picker_keeps_ties_stable_and_honors_ignore_and_app_rules() {
    let ws = TestWorkspace::new("path-picker-ties");
    let dirs = [
        "node_modules",
        "src/a",
        "src/b",
        "src/c",
        ".CodePapr/apps/demo",
        ".CodePapr/data",
    ];
    for dir in dirs {
        fs::create_dir_all(ws.file_path(dir)).unwrap();
        fs::write(ws.file_path(&format!("{dir}/index.ts")), dir).unwrap();
    }
    for (include_apps, first) in [
        (false, "src/b/index.ts"),
        (true, ".CodePapr/apps/demo/index.ts"),
    ] {
        let result = SearchRequest {
            workspace_path: ws.workspace_arg(),
            query: "index.ts".into(),
            max_results: Some(1),
            include_codepapr_apps: Some(include_apps),
            exclude_globs: Some(vec!["src/a/**".into()]),
            ..Default::default()
        }
        .paths(true)
        .await
        .unwrap();
        assert!(result.truncated);
        assert_eq!(result.matches.len(), 1);
        assert_eq!(result.matches[0].path, first);
    }
}
