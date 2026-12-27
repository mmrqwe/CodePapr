use super::edits::apply_text_edits;
use super::*;
use crate::test_helpers::TestWorkspace;
use std::fs;

fn change(line: usize, start: usize, end: usize, text: &str) -> Value {
    json!({"range":{
        "start":{"line":line,"character":start}, "end":{"line":line,"character":end}
    }, "newText": text})
}

#[test]
fn edits_reject_invalid_utf16_ranges_instead_of_consuming_the_next_line() {
    let content = "a🚀\r\n中文b\n";
    let mut missing_text = change(1, 0, 1, "");
    missing_text.as_object_mut().unwrap().remove("newText");
    for invalid in [
        change(0, 0, 6, "past line"),
        change(0, 1, 2, "split surrogate"),
        change(1, 2, 1, "reversed"),
        change(3, 0, 0, "past eof"),
        json!({"newText":"missing range"}),
        missing_text,
    ] {
        assert!(
            apply_text_edits(content, std::slice::from_ref(&invalid)).is_err(),
            "accepted {invalid}"
        );
    }
    assert!(apply_text_edits(content, &[change(1, 0, 2, "x"), change(1, 1, 3, "y")]).is_err());
}

#[test]
fn ordered_insertions_and_utf16_replacements_preserve_crlf() {
    let edits = [
        change(1, 2, 3, "z"),
        change(0, 1, 1, "左"),
        change(0, 1, 1, "右"),
        change(0, 1, 3, ""),
    ];
    assert_eq!(
        apply_text_edits("a🚀\r\n中文b\n", &edits).unwrap(),
        ("a左右\r\n中文z\n".into(), 4)
    );
}

#[test]
fn a_sibling_with_the_same_prefix_does_not_map_to_the_workspace() {
    let ws = TestWorkspace::new("lsp-uri");
    let workspace = ws.workspace_arg();
    let sibling = format!("{workspace}-other");
    assert_eq!(
        relative_from_uri(&workspace, &file_uri(&sibling, "lib.ts")),
        None
    );
    let path = "中文/含 % # 🚀.ts";
    assert_eq!(
        relative_from_uri(&workspace, &file_uri(&workspace, path)).as_deref(),
        Some(path)
    );
    let drive_encoded = file_uri(&workspace, path)
        .replace(":/", "%3A/")
        .replacen("file%3A/", "file:/", 1);
    assert_eq!(
        relative_from_uri(&workspace, &drive_encoded).as_deref(),
        Some(path)
    );
}

#[cfg(unix)]
#[test]
fn a_literal_backslash_in_a_server_uri_cannot_target_a_nested_file() {
    let ws = TestWorkspace::new("lsp-literal");
    let workspace = ws.workspace_arg();
    let uri = file_uri(&workspace, r"a\b.ts");
    assert!(uri.ends_with("a%5Cb.ts"), "{uri}");
    assert_eq!(relative_from_uri(&workspace, &uri), None);
    assert_eq!(
        relative_from_uri(&workspace, &file_uri(&workspace, "a/b.ts")).as_deref(),
        Some("a/b.ts")
    );
}

#[test]
fn language_edit_observes_reads_and_commits_all_new_versions_together() {
    let ws = TestWorkspace::new("lsp-turn-reads");
    let workspace = ws.workspace_arg();
    let versions = crate::agent_runtime_tools::FileVersions::default();
    let files = versions.turn("turn", &workspace);
    for path in ["a.ts", "b.ts"] {
        fs::write(ws.file_path(path), "foo()").unwrap();
        files.record(path, path, "foo()");
    }
    let edit = json!({"changes":{
        (file_uri(&workspace, "a.ts")): [change(0,0,3,"bar")],
        (file_uri(&workspace, "b.ts")): [change(0,0,3,"bar")]
    }});
    let run = || {
        EditBatch::new(None, &|_| Ok(()))
            .with_versions(Some(&files))
            .apply(&workspace, &edit, None)
    };

    fs::write(ws.file_path("b.ts"), "foo(42)").unwrap();
    assert!(run().unwrap_err().contains("FILE_WRITE_CONFLICT"));
    assert_eq!(fs::read_to_string(ws.file_path("a.ts")).unwrap(), "foo()");
    assert_eq!(fs::read_to_string(ws.file_path("b.ts")).unwrap(), "foo(42)");
    files.check("a.ts", "a.ts", Some("foo()")).unwrap();
    assert!(files.check("b.ts", "b.ts", Some("foo(42)")).is_err());

    files.record("b.ts", "b.ts", "foo(42)");
    let (result, changed) = run().unwrap();
    assert_eq!(result["appliedEdits"], 2);
    assert_eq!(changed.len(), 2);
    for (path, text) in [("a.ts", "bar()"), ("b.ts", "bar(42)")] {
        assert_eq!(fs::read_to_string(ws.file_path(path)).unwrap(), text);
        files.check(path, path, Some(text)).unwrap();
        assert!(files.check(path, path, Some("foo()")).is_err());
    }
}

#[test]
fn a_bad_second_file_leaves_the_entire_rename_unapplied() {
    let ws = TestWorkspace::new("lsp-transaction");
    let workspace = ws.workspace_arg();
    let path = ws.file_path("a.ts");
    fs::write(&path, "a").unwrap();
    let edit = json!({"documentChanges":[
        {"textDocument":{"uri":file_uri(&workspace, "a.ts")},"edits":[change(0,0,1,"b")]},
        {"textDocument":{"uri":file_uri(&workspace, "missing.ts")},"edits":[change(0,0,1,"b")]}
    ]});
    let result = EditBatch::new(None, &|_| Ok(())).apply(&workspace, &edit, None);
    assert_eq!(fs::read_to_string(path).unwrap(), "a");
    assert!(result.is_err());
}

#[test]
fn workspace_edit_checks_every_target_and_cancellation_before_publishing() {
    let ws = TestWorkspace::new("lsp-write-policy");
    let workspace = ws.workspace_arg();
    let a = ws.file_path("a.ts");
    let b = ws.file_path("b.ts");
    fs::write(&a, "a").unwrap();
    fs::write(&b, "a").unwrap();
    let edit = json!({"documentChanges":[
        {"textDocument":{"uri":file_uri(&workspace,"a.ts")},"edits":[change(0,0,1,"b")]},
        {"textDocument":{"uri":file_uri(&workspace,"b.ts")},"edits":[change(0,0,1,"b")]}
    ]});
    let denied = EditBatch::new(None, &|path| {
        if path == "b.ts" {
            Err("denied".into())
        } else {
            Ok(())
        }
    });
    assert_eq!(denied.apply(&workspace, &edit, None).unwrap_err(), "denied");
    assert_eq!(fs::read_to_string(&a).unwrap(), "a");
    assert_eq!(fs::read_to_string(&b).unwrap(), "a");

    let cancelled = std::cell::Cell::new(false);
    let check = |_: &str| {
        if cancelled.get() {
            Err("cancelled".into())
        } else {
            Ok(())
        }
    };
    let mut batch = EditBatch::new(None, &check);
    batch.prepare(&workspace, &edit, None).unwrap();
    cancelled.set(true);
    assert_eq!(batch.commit(&workspace).unwrap_err(), "cancelled");
    assert_eq!(fs::read_to_string(&a).unwrap(), "a");
    assert_eq!(fs::read_to_string(&b).unwrap(), "a");
}

#[test]
fn cancelled_during_lock_wait_does_not_publish_a_language_edit() {
    use crate::agent_runtime_tools::HostedToolCancellation;
    use std::{
        sync::Arc,
        thread,
        time::{Duration, Instant},
    };
    let ws = TestWorkspace::new("lsp-publish-cancel");
    let workspace = ws.workspace_arg();
    let path = ws.file_path("a.ts");
    fs::write(&path, "a").unwrap();
    fs::create_dir_all(ws.file_path(".CodePapr")).unwrap();
    let lock = fs::File::create(ws.file_path(".CodePapr/file-write.lock")).unwrap();
    lock.lock().unwrap();
    let cancel = Arc::new(HostedToolCancellation::default());
    let active = cancel.clone();
    let worker = thread::spawn(move || {
        let edit = json!({"changes":{(file_uri(&workspace,"a.ts")):[change(0,0,1,"b")]}});
        EditBatch::new(Some(&active), &|_| Ok(())).apply(&workspace, &edit, None)
    });
    let start = Instant::now();
    while !fs::read_dir(&ws.path)
        .unwrap()
        .flatten()
        .any(|entry| entry.file_name().to_string_lossy().starts_with(".cp-"))
    {
        assert!(!worker.is_finished() && start.elapsed() < Duration::from_secs(3));
        thread::sleep(Duration::from_millis(5));
    }
    cancel.cancel();
    drop(lock);
    let result = worker.join().unwrap();
    assert_eq!(fs::read_to_string(path).unwrap(), "a");
    assert!(result.unwrap_err().contains("已取消"));
}

#[test]
fn failure_encoding_a_later_file_restores_earlier_files() {
    let ws = TestWorkspace::new("lsp-rollback");
    let workspace = ws.workspace_arg();
    let first = ws.file_path("a.ts");
    let second = ws.file_path("b.ts");
    fs::write(&first, "ab\r\n").unwrap();
    fs::write(&second, b"a\0b\0").unwrap();
    let edit = json!({"documentChanges":[
        {"textDocument":{"uri":file_uri(&workspace,"a.ts")},"edits":[change(0,0,2,"x")]},
        {"textDocument":{"uri":file_uri(&workspace,"b.ts")},"edits":[change(0,0,2,"x")]}
    ]});
    let mut batch = EditBatch::new(None, &|_| Ok(()));
    batch.prepare(&workspace, &edit, None).unwrap();
    assert!(batch.commit(&workspace).is_err());
    assert_eq!(fs::read(&first).unwrap(), b"ab\r\n");
    assert_eq!(fs::read(&second).unwrap(), b"a\0b\0");
}

#[test]
fn stale_edits_and_incomplete_documents_are_rejected() {
    let ws = TestWorkspace::new("lsp-stale");
    let workspace = ws.workspace_arg();
    let path = ws.file_path("a.ts");
    fs::write(&path, "name").unwrap();
    let source = read_document(&workspace, "a.ts").unwrap();
    let edit = json!({"changes":{(file_uri(&workspace,"a.ts")):[change(0,0,4,"newName")]}});
    fs::write(&path, "user").unwrap();
    assert!(EditBatch::new(None, &|_| Ok(()))
        .apply(&workspace, &edit, Some(&source))
        .is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "user");
    fs::write(&path, "a".repeat(1_000_001)).unwrap();
    assert!(read_document(&workspace, "a.ts").is_err());
}

#[test]
fn bulk_rename_handles_reverse_order_utf16_edits() {
    let edits = (0..10_000)
        .rev()
        .map(|line| change(line, 2, 4, "x"))
        .collect::<Vec<_>>();
    let (text, count) = apply_text_edits(&"🚀名字\r\n".repeat(edits.len()), &edits).unwrap();
    assert_eq!(text, "🚀x\r\n".repeat(edits.len()));
    assert_eq!(count, edits.len());
}

#[test]
fn nested_edits_and_following_file_operations_are_never_partially_applied() {
    let ws = TestWorkspace::new("lsp-confirmation");
    let workspace = ws.workspace_arg();
    let path = ws.file_path("a.ts");
    fs::write(&path, "a").unwrap();
    let uri = file_uri(&workspace, "a.ts");
    let mut item = change(0, 0, 1, "b");
    item["annotationId"] = json!("confirm");
    let edit = json!({
        "changeAnnotations":{"confirm":{"label":"Change","needsConfirmation":true}},
        "documentChanges":[{"textDocument":{"uri":uri},"edits":[item]}]
    });
    assert!(EditBatch::new(None, &|_| Ok(()))
        .apply(&workspace, &edit, None)
        .is_err());
    let edit = json!({"documentChanges":[
        {"textDocument":{"uri":uri},"edits":[change(0,0,1,"b")]},
        {"kind":"delete","uri":uri}
    ]});
    assert!(EditBatch::new(None, &|_| Ok(()))
        .apply(&workspace, &edit, None)
        .is_err());
    assert_eq!(fs::read_to_string(&path).unwrap(), "a");
}

#[test]
fn locations_limit_counts_distinct_workspace_matches() {
    let ws = TestWorkspace::new("lsp-locations");
    let root = ws.workspace_arg();
    let uri = file_uri(&root, "a.ts");
    let mut items = vec![json!({"uri":uri,"range":{"start":{"line":0,"character":0}}}); 101];
    items.push(json!({"targetUri":uri,"targetSelectionRange":{"start":{"line":3,"character":5}}}));
    let normalized = normalize_locations(&root, &Value::Array(items));
    assert_eq!(normalized.len(), 2);
    assert_eq!(normalized[1]["line"], 4);
}
