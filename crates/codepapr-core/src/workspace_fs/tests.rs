use super::*;
use crate::test_helpers::TestWorkspace;
use std::fs;
use std::io::Write;
use std::path::Path;

#[test]
fn project_memory_read_distinguishes_missing_empty_and_unreadable() {
    let workspace = TestWorkspace::new("project-memory-read");
    let root = workspace.workspace_arg();
    let memory = workspace.file_path(".CodePapr/MEMORY.md");
    assert_eq!(read::read_memory_file_impl(&root, false, false).unwrap(), None);
    fs::create_dir_all(memory.parent().unwrap()).unwrap();
    fs::write(&memory, "").unwrap();
    assert_eq!(read::read_memory_file_impl(&root, false, false).unwrap(), Some(String::new()));
    fs::write(&memory, "# 记忆\n- 中文 😀\n").unwrap();
    assert_eq!(read::read_memory_file_impl(&root, false, false).unwrap().as_deref(), Some("# 记忆\n- 中文 😀\n"));
    assert_eq!(read::read_memory_file_impl(&root, true, false).unwrap(), None);
    let audit = workspace.file_path(".CodePapr/logs/memory-curator.log");
    fs::create_dir_all(audit.parent().unwrap()).unwrap();
    fs::write(audit, "{\"kind\":\"updated\"}\n").unwrap();
    assert_eq!(read::read_memory_file_impl(&root, true, false).unwrap().as_deref(), Some("{\"kind\":\"updated\"}\n"));

    fs::write(&memory, vec![b'x'; 64_001]).unwrap();
    assert!(read::read_memory_file_impl(&root, false, false).unwrap_err().contains("exceeds"));
    fs::remove_file(&memory).unwrap();
    fs::create_dir(&memory).unwrap();
    assert!(read::read_memory_file_impl(&root, false, false).is_err());
}

#[tokio::test]
async fn project_memory_editor_can_recover_a_legacy_oversized_file() {
    let workspace = TestWorkspace::new("project-memory-editor");
    let root = workspace.workspace_arg();
    let memory = workspace.file_path(".CodePapr/MEMORY.md");
    fs::create_dir_all(memory.parent().unwrap()).unwrap();
    let oversized = format!("# Legacy\n- {}\n", "x".repeat(MAX_PROJECT_MEMORY_BYTES));
    fs::write(&memory, &oversized).unwrap();
    assert!(read::read_memory_file_impl(&root, false, false).is_err());
    let baseline = read::read_memory_file_snapshot_impl(&root, true).unwrap();
    assert_eq!(baseline.content.as_deref(), Some(oversized.as_str()));

    let fixed = "# Legacy\n- Retained entry\n".to_owned();
    let written = write::write_text_file_if_memory_version_matches(
        root.clone(), ".CodePapr/MEMORY.md".into(), fixed.clone(), baseline.content, Some(baseline.revision), None,
    )
        .await
        .unwrap();
    assert_eq!(read::read_memory_file_impl(&root, false, false).unwrap(), Some(fixed));
    assert_eq!(written.written_revision, Some(read::read_memory_file_snapshot_impl(&root, false).unwrap().revision));
}

#[tokio::test]
async fn project_memory_revision_rejects_same_text_after_later_trusted_saves() {
    let workspace = TestWorkspace::new("memory-revision-aba");
    let path = ".CodePapr/MEMORY.md";
    let old = "# Memory\n- Original\n";
    let edited = "# Memory\n- Manual edit\n";
    let snapshot = || read::read_memory_file_snapshot_impl(&workspace.workspace_arg(), false).unwrap();
    let versioned_write = |content: &str, baseline: read::MemoryFileSnapshot| {
        write::write_text_file_if_memory_version_matches(
            workspace.workspace_arg(), path.into(), content.into(), baseline.content, Some(baseline.revision), None,
        )
    };
    let missing = snapshot();
    assert!(missing.content.is_none());
    assert!(!workspace.file_path(".CodePapr").exists());
    assert_eq!(missing.revision, snapshot().revision);
    let initial = versioned_write(old, missing).await.unwrap();
    let stale = snapshot();
    assert_eq!(initial.written_revision.as_deref(), Some(stale.revision.as_str()));

    let manual = versioned_write(edited, snapshot()).await.unwrap();
    let restored = versioned_write(old, read::MemoryFileSnapshot {
        content: Some(edited.into()), revision: manual.written_revision.unwrap(),
    }).await.unwrap();
    assert_ne!(restored.written_revision.as_deref(), Some(stale.revision.as_str()));
    assert_eq!(restored.written_revision.as_deref(), Some(snapshot().revision.as_str()));
    assert_eq!(versioned_write("# Stale curator content\n", stale).await.unwrap_err(), "memory-write-conflict");
    assert_eq!(snapshot().content.as_deref(), Some(old));
}

#[tokio::test]
async fn project_memory_revision_binds_legacy_bytes_and_workspace_without_creating_locks_on_read() {
    let first = TestWorkspace::new("memory-revision-workspace-first");
    let second = TestWorkspace::new("memory-revision-workspace-second");
    let path = ".CodePapr/MEMORY.md";
    let text = "# Identical memory\n";
    for workspace in [&first, &second] {
        fs::create_dir(workspace.file_path(".CodePapr")).unwrap();
        fs::write(workspace.file_path(path), text).unwrap();
    }
    let before = read::read_memory_file_snapshot_impl(&first.workspace_arg(), false).unwrap();
    let other = read::read_memory_file_snapshot_impl(&second.workspace_arg(), false).unwrap();
    assert_eq!(before.content, other.content);
    assert_ne!(before.revision, other.revision);
    for workspace in [&first, &second] {
        assert!(!workspace.file_path(".CodePapr/memory-write.lock").exists());
    }
    let wrong_path = write::write_text_file_if_memory_version_matches(
        first.workspace_arg(), ".CodePapr/memory.md".into(), "# Noncanonical path\n".into(),
        before.content.clone(), Some(before.revision.clone()), None,
    ).await;
    assert_eq!(wrong_path.unwrap_err(), "Conditional memory revision requires .CodePapr/MEMORY.md");
    let wrong_workspace = write::write_text_file_if_memory_version_matches(
        second.workspace_arg(), path.into(), "# Wrong project\n".into(), before.content.clone(),
        Some(before.revision.clone()), None,
    ).await;
    assert_eq!(wrong_workspace.unwrap_err(), "memory-write-conflict");
    assert_eq!(read::read_memory_file_snapshot_impl(&second.workspace_arg(), false).unwrap().revision, other.revision);

    let mut bom = vec![0xEF, 0xBB, 0xBF];
    bom.extend(text.as_bytes());
    fs::write(first.file_path(path), bom).unwrap();
    let current = read::read_memory_file_snapshot_impl(&first.workspace_arg(), false).unwrap();
    assert_eq!(before.content, current.content);
    assert_ne!(before.revision, current.revision);
    let stale_bytes = write::write_text_file_if_memory_version_matches(
        first.workspace_arg(), path.into(), "# Stale encoding\n".into(), before.content,
        Some(before.revision), None,
    ).await;
    assert_eq!(stale_bytes.unwrap_err(), "memory-write-conflict");
}

#[cfg(unix)]
#[test]
fn project_memory_read_rejects_dangling_symlinks_as_failures() {
    let workspace = TestWorkspace::new("project-memory-symlink");
    std::os::unix::fs::symlink("missing-target", workspace.file_path(".CodePapr")).unwrap();
    assert!(read::read_memory_file_impl(&workspace.workspace_arg(), false, false).is_err());
    assert!(read::read_memory_file_impl(&workspace.workspace_arg(), false, true).is_err());
}

#[test]
fn read_text_file_clamps_tiny_max_bytes_instead_of_failing() {
    let workspace = TestWorkspace::new("max-bytes");
    fs::write(workspace.file_path("note.txt"), b"hello world\n").expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "note.txt".to_string(),
        Some(0),
        None,
        None,
        None,
        None,
    )
    .expect("small maxBytes should be clamped, not fail");

    assert_eq!(result.content, "hello world\n");
    assert_eq!(result.path, "note.txt");
}

#[test]
fn read_text_file_allows_lossy_decode_for_text_like_non_utf8_bytes() {
    let workspace = TestWorkspace::new("lossy");
    fs::write(workspace.file_path("latin1.txt"), b"hello \xE9 world\n")
        .expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "latin1.txt".to_string(),
        None,
        None,
        None,
        None,
        None,
    )
    .expect("text-like bytes should still be readable");

    assert_eq!(result.content, "hello \u{fffd} world\n");
    assert_eq!(result.path, "latin1.txt");
}

#[test]
fn read_text_file_accepts_workspace_absolute_path_with_line_anchor() {
    let workspace = TestWorkspace::new("absolute-anchor");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::write(
        workspace.file_path("src/app.ts"),
        b"export const value = 1;\n",
    )
    .expect("should write fixture");

    let anchored = format!(
        "{}:1:1",
        workspace.file_path("src/app.ts").to_string_lossy()
    );
    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        anchored,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("workspace absolute paths with line anchors should be readable");

    assert_eq!(result.content, "export const value = 1;\n");
    assert_eq!(result.path, "src/app.ts");
}

#[test]
fn read_text_file_can_return_requested_line_window() {
    let workspace = TestWorkspace::new("line-window");
    fs::write(
        workspace.file_path("note.txt"),
        b"alpha\nbeta\ngamma\ndelta\n",
    )
    .expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "note.txt".to_string(),
        None,
        Some(2),
        Some(3),
        None,
        None,
    )
    .expect("range read should succeed");

    assert_eq!(result.content, "beta\ngamma\n");
    assert_eq!(result.start_line, 2);
    assert_eq!(result.end_line, 3);
    assert_eq!(result.total_lines, 4);
    assert!(result.truncated_by_range);
}

#[test]
fn read_text_file_uses_anchor_as_default_window() {
    let workspace = TestWorkspace::new("anchor-window");
    fs::write(
        workspace.file_path("note.txt"),
        b"line1\nline2\nline3\nline4\n",
    )
    .expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "note.txt:3:2".to_string(),
        None,
        None,
        None,
        None,
        Some(0),
    )
    .expect("anchor window should succeed");

    assert_eq!(result.content, "line3\n");
    assert_eq!(result.location_line, Some(3));
    assert_eq!(result.location_column, Some(2));
    assert_eq!(result.start_line, 3);
    assert_eq!(result.end_line, 3);
    assert!(result.truncated_by_range);
}

#[test]
fn read_text_file_still_rejects_binary_content() {
    let workspace = TestWorkspace::new("binary");
    fs::write(
        workspace.file_path("image.bin"),
        [0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00],
    )
    .expect("should write fixture");

    let error = match read::read_text_file_impl(
        workspace.workspace_arg(),
        "image.bin".to_string(),
        None,
        None,
        None,
        None,
        None,
    ) {
        Ok(_) => panic!("binary files should still be rejected"),
        Err(error) => error,
    };

    assert!(error.contains("二进制内容"));
}

#[test]
fn search_workspace_text_returns_context_and_respects_gitignore() {
    let workspace = TestWorkspace::new("search-text");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::create_dir_all(workspace.file_path("generated")).expect("should create ignored dir");
    fs::write(workspace.file_path(".gitignore"), b"generated/\n")
        .expect("should write ignore file");
    fs::write(
        workspace.file_path("src/main.ts"),
        b"export const value = 1;\nexport function greet() {\n  return value;\n}\n",
    )
    .expect("should write source fixture");
    fs::write(
        workspace.file_path("generated/secret.txt"),
        b"ignored-hit\n",
    )
    .expect("should write ignored fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "value".to_string(),
        None,
        None,
        Some(1),
        Some(10),
        Some(2),
        Some(200_000),
        None,
    )
    .expect("text search should succeed");

    assert_eq!(result.matches.len(), 2);
    assert_eq!(result.matches[0].path, "src/main.ts");
    assert_eq!(result.matches[0].line, 1);
    assert_eq!(result.matches[0].column, Some(14));
    assert_eq!(
        result.matches[1].context_before.as_ref().unwrap(),
        &["export function greet() {"]
    );
    assert_eq!(result.matches[1].context_after.as_ref().unwrap(), &["}"]);

    let ignored = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "ignored-hit".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("ignored search should still succeed");

    assert!(ignored.matches.is_empty());
}

#[test]
fn search_workspace_paths_supports_regex_and_respects_gitignore() {
    let workspace = TestWorkspace::new("search-paths");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::create_dir_all(workspace.file_path("generated")).expect("should create ignored dir");
    fs::write(workspace.file_path(".gitignore"), b"generated/\n")
        .expect("should write ignore file");
    fs::write(
        workspace.file_path("src/main.ts"),
        b"export const value = 1;\n",
    )
    .expect("should write main fixture");
    fs::write(
        workspace.file_path("src/Feature.ts"),
        b"export const feature = true;\n",
    )
    .expect("should write feature fixture");
    fs::write(
        workspace.file_path("generated/FeatureHidden.ts"),
        b"hidden\n",
    )
    .expect("should write ignored path fixture");

    let result = search::search_workspace_paths_impl(
        workspace.workspace_arg(),
        "main|feature".to_string(),
        Some(false),
        Some(true),
        Some(10),
        None,
    )
    .expect("path search should succeed");

    let paths = result
        .matches
        .iter()
        .map(|entry| entry.path.clone())
        .collect::<Vec<_>>();

    assert!(paths.contains(&"src/main.ts".to_string()));
    assert!(paths.contains(&"src/Feature.ts".to_string()));
    assert!(!paths.contains(&"generated/FeatureHidden.ts".to_string()));
}

#[tokio::test]
async fn delete_workspace_file_removes_existing_file() {
    let workspace = TestWorkspace::new("delete-existing");
    fs::write(workspace.file_path("scratch.txt"), b"temp\n").expect("should write fixture");

    let removed =
        write::delete_workspace_file(workspace.workspace_arg(), "scratch.txt".to_string())
            .await
            .expect("delete should succeed");

    assert!(removed);
    assert!(!workspace.file_path("scratch.txt").exists());
}

#[tokio::test]
async fn delete_workspace_file_returns_false_when_missing() {
    let workspace = TestWorkspace::new("delete-missing");

    let removed = write::delete_workspace_file(workspace.workspace_arg(), "nope.txt".to_string())
        .await
        .expect("missing file should not error");

    assert!(!removed);
}

#[tokio::test]
async fn delete_workspace_file_rejects_escaping_paths() {
    let workspace = TestWorkspace::new("delete-escape");

    let error = match write::delete_workspace_file(
        workspace.workspace_arg(),
        "../escape.txt".to_string(),
    )
    .await
    {
        Ok(_) => panic!("path traversal should be rejected"),
        Err(error) => error,
    };

    assert!(!error.is_empty());
}

#[tokio::test]
async fn delete_workspace_dir_removes_existing_directory() {
    let workspace = TestWorkspace::new("delete-dir-existing");
    fs::create_dir_all(workspace.file_path("skill/scripts"))
        .expect("should create nested dir fixture");
    fs::write(workspace.file_path("skill/SKILL.md"), b"body\n").expect("should write skill file");
    fs::write(workspace.file_path("skill/scripts/run.sh"), b"echo ok\n")
        .expect("should write nested file");

    let removed = write::delete_workspace_dir(workspace.workspace_arg(), "skill".to_string())
        .await
        .expect("delete dir should succeed");

    assert!(removed);
    assert!(!workspace.file_path("skill").exists());
}

#[tokio::test]
async fn delete_workspace_dir_returns_false_when_missing() {
    let workspace = TestWorkspace::new("delete-dir-missing");

    let removed = write::delete_workspace_dir(workspace.workspace_arg(), "missing".to_string())
        .await
        .expect("missing dir should not error");

    assert!(!removed);
}

#[tokio::test]
async fn delete_workspace_dir_rejects_escaping_paths() {
    let workspace = TestWorkspace::new("delete-dir-escape");

    let error =
        match write::delete_workspace_dir(workspace.workspace_arg(), "../escape".to_string())
            .await
        {
            Ok(_) => panic!("path traversal should be rejected"),
            Err(error) => error,
        };

    assert!(!error.is_empty());
}

#[test]
fn should_ignore_file_filters_os_noise_case_insensitively() {
    assert!(should_ignore_file(".DS_Store"));
    assert!(should_ignore_file(".ds_store"));
    assert!(should_ignore_file("Thumbs.db"));
    assert!(should_ignore_file("thumbs.db"));
    assert!(should_ignore_file("desktop.ini"));
    assert!(!should_ignore_file("main.ts"));
    assert!(!should_ignore_file(".gitignore"));
}

#[test]
fn read_text_file_strips_utf8_bom() {
    let workspace = TestWorkspace::new("utf8-bom");
    fs::write(workspace.file_path("bom.txt"), b"\xef\xbb\xbfhello\n")
        .expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "bom.txt".to_string(),
        None,
        None,
        None,
        None,
        None,
    )
    .expect("utf-8 BOM file should be readable");

    assert_eq!(result.content, "hello\n");
}

#[test]
fn read_text_file_decodes_utf16le_with_bom() {
    let workspace = TestWorkspace::new("utf16-read");
    let mut bytes = vec![0xFF, 0xFE];
    for unit in "hello\n".encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(workspace.file_path("utf16.txt"), &bytes).expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "utf16.txt".to_string(),
        None,
        None,
        None,
        None,
        None,
    )
    .expect("utf-16 LE file should be readable");

    assert_eq!(result.content, "hello\n");
}

#[test]
fn read_text_file_splits_lone_cr_line_endings() {
    let workspace = TestWorkspace::new("cr-lines");
    fs::write(workspace.file_path("cr.txt"), b"alpha\rbeta\rgamma\n")
        .expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "cr.txt".to_string(),
        None,
        None,
        None,
        None,
        None,
    )
    .expect("lone-cr file should be readable");

    // 孤立 \r 也按换行计；全文读取保留原始字节（与 CRLF 行为一致）
    assert_eq!(result.total_lines, 3);
}

#[test]
fn search_workspace_text_decodes_utf16le_with_bom() {
    let workspace = TestWorkspace::new("search-utf16");
    let mut bytes = vec![0xFF, 0xFE];
    for unit in "export const value = 1;\n".encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(workspace.file_path("utf16.txt"), &bytes).expect("should write fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "value".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("utf-16 file should be searchable");

    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.matches[0].path, "utf16.txt");
    assert_eq!(result.skipped_files, 0);
}

#[test]
fn search_workspace_text_decodes_gbk_chinese_content() {
    let workspace = TestWorkspace::new("search-gbk");
    // 「你好世界」的 GBK 编码
    fs::write(
        workspace.file_path("gbk.txt"),
        b"\xC4\xE3\xBA\xC3\xCA\xC0\xBD\xE7\n",
    )
    .expect("should write fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "世界".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("gbk file should be searchable");

    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.matches[0].path, "gbk.txt");
    assert!(result.matches[0].preview.contains("世界"));
}

#[test]
fn search_workspace_text_degrades_invalid_regex_to_literal() {
    let workspace = TestWorkspace::new("search-regex-degrade");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::write(workspace.file_path("src/main.ts"), b"call foo(bar) here\n")
        .expect("should write fixture");

    // 「foo(bar」是非法正则（未闭合括号），应降级为字面量搜索并命中
    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "foo(bar".to_string(),
        None,
        Some(true),
        None,
        None,
        None,
        None,
        None,
    )
    .expect("invalid regex should degrade instead of failing");

    assert!(result.regex_degraded);
    assert!(result.note.unwrap_or_default().contains("降级"));
    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.matches[0].line, 1);
}

#[test]
fn search_workspace_text_counts_skipped_binary_files() {
    let workspace = TestWorkspace::new("search-skipped");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::write(workspace.file_path("src/main.ts"), b"needle token\n")
        .expect("should write text fixture");
    fs::write(
        workspace.file_path("blob.bin"),
        [0x00u8, 0x01, 0x02, 0x03, 0x04, 0x05],
    )
    .expect("should write binary fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("search should succeed");

    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.skipped_files, 1);
}

#[test]
fn write_text_file_preserves_utf16le_bom_encoding() {
    let workspace = TestWorkspace::new("write-utf16");
    let mut original = vec![0xFF, 0xFE];
    for unit in "hello\n".encode_utf16() {
        original.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(workspace.file_path("utf16.txt"), &original).expect("should write fixture");

    let result = write::write_text_file_impl(
        workspace.workspace_arg(),
        "utf16.txt".to_string(),
        "world\n".to_string(),
    )
    .expect("write should succeed");

    assert_eq!(result.encoding.as_deref(), Some("utf-16le"));
    let bytes = fs::read(workspace.file_path("utf16.txt")).expect("should read back");
    assert_eq!(bytes, [0xFF, 0xFE, b'w', 0, b'o', 0, b'r', 0, b'l', 0, b'd', 0, 0x0A, 0]);
}

#[tokio::test]
async fn conditional_memory_write_rejects_missing_or_partial_expectations() {
    let workspace = TestWorkspace::new("write-memory-condition");
    let relative_path = ".CodePapr/MEMORY.md";
    let original = "# Memory\n- Previous fact\n";
    let update = "# Memory\n- Updated fact\n";
    let write = |content: &str, expected: Option<&str>| {
        write::write_text_file_if_memory_unchanged(
            workspace.workspace_arg(),
            relative_path.to_string(),
            content.to_string(),
            expected.map(str::to_string),
            None,
        )
    };
    write(original, None).await.expect("new memory file");
    for expected in [None, Some("# Memory\n")] {
        assert_eq!(write(update, expected).await.unwrap_err(), "memory-write-conflict");
        assert_eq!(fs::read_to_string(workspace.file_path(relative_path)).unwrap(), original);
    }
    write(update, Some(original)).await.expect("update expected version");
    assert_eq!(fs::read_to_string(workspace.file_path(relative_path)).unwrap(), update);
}

#[tokio::test]
async fn conditional_memory_writes_with_the_same_base_have_one_winner() {
    let workspace = TestWorkspace::new("write-memory-concurrent");
    let path = ".CodePapr/MEMORY.md";
    let base = "# Memory\n- Original\n";
    let write = |content: &str, expected: Option<&str>| {
        write::write_text_file_if_memory_unchanged(
            workspace.workspace_arg(),
            path.to_owned(),
            content.to_owned(),
            expected.map(str::to_owned),
            None,
        )
    };
    write(base, None).await.unwrap();
    let (left, right) = tokio::join!(write("# Left\n", Some(base)), write("# Right\n", Some(base)));
    let (winner, loser) = if left.is_ok() { ("# Left\n", right) } else { ("# Right\n", left) };
    assert_eq!(loser.unwrap_err(), "memory-write-conflict");
    assert_eq!(fs::read_to_string(workspace.file_path(path)).unwrap(), winner);
}

#[tokio::test]
async fn conditional_memory_write_expires_while_waiting_for_the_native_lock() {
    let workspace = TestWorkspace::new("write-memory-deadline");
    let path = ".CodePapr/MEMORY.md";
    let next = "# Memory\n- Update\n";
    let write = |deadline| {
        write::write_text_file_if_memory_unchanged(
            workspace.workspace_arg(),
            path.to_owned(),
            next.to_owned(),
            None,
            Some(deadline),
        )
    };
    let root = fs::canonicalize(workspace.workspace_arg()).unwrap();
    let directory = root.join(".CodePapr");
    let lock = write::lock_memory_directory(&root, &directory).unwrap();
    let deadline = crate::shared::unix_millis().unwrap() + 100;
    let blocked = tokio::spawn(write(deadline));
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    drop(lock);
    assert_eq!(blocked.await.unwrap().unwrap_err(), "memory-write-expired");
    assert!(!workspace.file_path(path).exists());
    assert_eq!(fs::read_dir(&directory).unwrap().count(), 1);

    let future = crate::shared::unix_millis().unwrap() + 30_000;
    write(future).await.unwrap();
    assert_eq!(fs::read_to_string(workspace.file_path(path)).unwrap(), next);
}

#[tokio::test]
async fn cancelled_compaction_write_exits_while_the_native_memory_lock_is_held() {
    use super::memory_write_lease::MemoryWriteLease;
    use std::sync::Arc;
    use std::time::Duration;

    let workspace = TestWorkspace::new("cancelled-compaction-memory");
    let root = workspace.workspace_arg();
    let relative = ".CodePapr/MEMORY.md";
    let original = "# Memory\n- Current entry\n";
    write::write_text_file_impl(root.clone(), relative.into(), original.into()).unwrap();
    let before = read::read_memory_file_snapshot_impl(&root, false).unwrap();
    let canonical = fs::canonicalize(&root).unwrap();
    let lock = write::lock_memory_directory(&canonical, &canonical.join(".CodePapr")).unwrap();
    let deadline = crate::shared::unix_millis().unwrap() + 30_000;
    let lease = Arc::new(MemoryWriteLease::new(&root, deadline).unwrap());
    let pending = tokio::spawn(write::write_text_file_with_memory_lease(
        root.clone(), relative.into(), "# Stale compaction output\n".into(),
        before.content.clone(), Some(before.revision.clone()), Some(deadline), Some(Arc::clone(&lease)),
    ));
    tokio::time::timeout(Duration::from_secs(2), async {
        while !lease.is_writing() {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }).await.expect("native write must start before owner loss");
    assert!(lease.cancel());
    let result = tokio::time::timeout(Duration::from_secs(2), pending)
        .await.expect("cancelled write must leave the lock wait").unwrap();
    assert_eq!(result.unwrap_err(), "memory-write-cancelled");
    drop(lock);
    let after = read::read_memory_file_snapshot_impl(&root, false).unwrap();
    assert_eq!(after.content, before.content);
    assert_eq!(after.revision, before.revision);
    assert_eq!(fs::read(workspace.file_path(relative)).unwrap(), original.as_bytes());
    write::write_text_file_if_memory_version_matches(
        root, relative.into(), "# Delivery still writes\n".into(), after.content, Some(after.revision), None,
    ).await.expect("unleased delivery write must remain independent");
}

#[tokio::test]
async fn compaction_write_lease_is_one_shot_and_commit_claim_cannot_be_cancelled() {
    use super::memory_write_lease::MemoryWriteLease;
    use std::sync::Arc;

    let workspace = TestWorkspace::new("compaction-memory-claim");
    let other = TestWorkspace::new("compaction-memory-wrong-workspace");
    let root = workspace.workspace_arg();
    let relative = ".CodePapr/MEMORY.md";
    let before = read::read_memory_file_snapshot_impl(&root, false).unwrap();
    let deadline = crate::shared::unix_millis().unwrap() + 30_000;
    let lease = Arc::new(MemoryWriteLease::new(&root, deadline).unwrap());
    let commit = |workspace, baseline, revision, deadline| write::write_text_file_with_memory_lease(
        workspace, relative.into(), "# Claimed compaction\n".into(), baseline,
        Some(revision), Some(deadline), Some(Arc::clone(&lease)),
    );
    let wrong = read::read_memory_file_snapshot_impl(&other.workspace_arg(), false).unwrap();
    assert_eq!(commit(other.workspace_arg(), wrong.content, wrong.revision, deadline).await.unwrap_err(), "memory-write-cancelled");
    assert!(!other.file_path(".CodePapr").exists());
    assert_eq!(commit(root.clone(), before.content.clone(), before.revision.clone(), deadline + 1).await.unwrap_err(), "memory-write-cancelled");
    let result = commit(root.clone(), before.content, before.revision, deadline).await.unwrap();
    assert!(!lease.cancel(), "once claimed, cancellation reports too-late");
    let after = read::read_memory_file_snapshot_impl(&root, false).unwrap();
    assert_eq!(result.written_revision.as_deref(), Some(after.revision.as_str()));
    assert_eq!(commit(root, after.content, after.revision, deadline).await.unwrap_err(), "memory-write-cancelled");
}

#[tokio::test]
async fn project_memory_write_enforces_both_size_limits_before_replacing_the_file() {
    use super::MAX_PROJECT_MEMORY_BYTES;

    let workspace = TestWorkspace::new("write-memory-size");
    let path = ".CodePapr/MEMORY.md";
    let baseline = "# Memory\n";
    let mut bytes = vec![0xff, 0xfe];
    bytes.extend(baseline.encode_utf16().flat_map(u16::to_le_bytes));
    fs::create_dir(workspace.file_path(".CodePapr")).unwrap();
    fs::write(workspace.file_path(path), &bytes).unwrap();

    let write = |content: String| write::write_text_file_if_memory_unchanged(
        workspace.workspace_arg(), path.into(), content, Some(baseline.into()), None,
    );
    let decoded_oversize = "a".repeat(MAX_PROJECT_MEMORY_BYTES + 1);
    assert_eq!(write(decoded_oversize).await.unwrap_err(), "Decoded project memory exceeds 64000 bytes");
    let encoded_oversize = "a".repeat(MAX_PROJECT_MEMORY_BYTES / 2);
    assert_eq!(write(encoded_oversize).await.unwrap_err(), "Project memory exceeds 64000 bytes");
    assert_eq!(fs::read(workspace.file_path(path)).unwrap(), bytes);

    let exact_limit = "a".repeat((MAX_PROJECT_MEMORY_BYTES - 2) / 2);
    write(exact_limit.clone()).await.unwrap();
    let root = fs::canonicalize(workspace.workspace_arg()).unwrap();
    assert_eq!(read::read_bounded_memory_text(&root, &workspace.file_path(path)).unwrap(), exact_limit);
    assert_eq!(fs::metadata(workspace.file_path(path)).unwrap().len(), MAX_PROJECT_MEMORY_BYTES as u64);
}

#[test]
fn text_write_refuses_incomplete_or_binary_originals() {
    let workspace = TestWorkspace::new("write-incomplete-original");
    let path = workspace.file_path("sample.bin");
    let write = || write::write_text_file_impl(
        workspace.workspace_arg(), "sample.bin".into(), "replacement".into(),
    );
    let size = MAX_READ_BYTES as u64 + 1;
    fs::File::create(&path).unwrap().set_len(size).unwrap();
    assert!(write().unwrap_err().contains("20000000"));
    assert_eq!(fs::metadata(&path).unwrap().len(), size);
    let binary = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR";
    fs::write(&path, binary).unwrap();
    assert!(write().unwrap_err().contains("二进制"));
    assert_eq!(fs::read(&path).unwrap(), binary);
}

#[test]
fn text_write_checks_encoded_size_before_replacing_utf16_file() {
    let workspace = TestWorkspace::new("write-encoded-limit");
    let original = b"\xff\xfeA\0";
    fs::write(workspace.file_path("wide.txt"), original).unwrap();
    let result = write::write_text_file_impl(
        workspace.workspace_arg(), "wide.txt".into(), "A".repeat(MAX_WRITE_BYTES / 2),
    );
    assert!(result.unwrap_err().contains("20000000"));
    assert_eq!(fs::read(workspace.file_path("wide.txt")).unwrap(), original);
}

#[test]
fn write_text_file_preserves_gbk_encoding() {
    let workspace = TestWorkspace::new("write-gbk");
    // 「你好」的 GBK 编码
    fs::write(workspace.file_path("gbk.txt"), b"\xC4\xE3\xBA\xC3")
        .expect("should write fixture");

    let result = write::write_text_file_impl(
        workspace.workspace_arg(),
        "gbk.txt".to_string(),
        "世界abc".to_string(),
    )
    .expect("write should succeed");

    assert_eq!(result.encoding.as_deref(), Some("gb18030"));
    let bytes = fs::read(workspace.file_path("gbk.txt")).expect("should read back");
    assert_eq!(bytes, b"\xCA\xC0\xBD\xE7abc");
}

#[test]
fn write_text_file_preserves_utf8_bom() {
    let workspace = TestWorkspace::new("write-bom");
    fs::write(workspace.file_path("bom.txt"), b"\xef\xbb\xbfhello\n")
        .expect("should write fixture");

    let result = write::write_text_file_impl(
        workspace.workspace_arg(),
        "bom.txt".to_string(),
        "world\n".to_string(),
    )
    .expect("write should succeed");

    assert_eq!(result.encoding.as_deref(), Some("utf-8-bom"));
    let bytes = fs::read(workspace.file_path("bom.txt")).expect("should read back");
    assert_eq!(bytes, b"\xef\xbb\xbfworld\n");
}

#[test]
fn write_text_file_new_file_is_plain_utf8() {
    let workspace = TestWorkspace::new("write-new");

    let result = write::write_text_file_impl(
        workspace.workspace_arg(),
        "new.txt".to_string(),
        "plain\n".to_string(),
    )
    .expect("write should succeed");

    assert_eq!(result.encoding, None);
    let bytes = fs::read(workspace.file_path("new.txt")).expect("should read back");
    assert_eq!(bytes, b"plain\n");
}

#[test]
fn write_text_file_change_summary_works_for_gbk_files() {
    let workspace = TestWorkspace::new("write-gbk-summary");
    // 「第一行\n第二行\n」的 GBK 编码
    fs::write(
        workspace.file_path("gbk.txt"),
        b"\xB5\xDA\xD2\xBB\xD0\xD0\n\xB5\xDA\xB6\xFE\xD0\xD0\n",
    )
    .expect("should write fixture");

    let result = write::write_text_file_impl(
        workspace.workspace_arg(),
        "gbk.txt".to_string(),
        "第一行\n第三行\n".to_string(),
    )
    .expect("write should succeed");

    // 旧内容能正确解码时，摘要应是增量 diff 而不是整文件当新增
    assert_eq!(result.change.kind, "updated");
    assert_eq!(result.change.added, 1);
    assert_eq!(result.change.deleted, 1);
}

#[test]
fn read_text_file_handles_utf16_truncated_at_odd_byte() {
    let workspace = TestWorkspace::new("read-utf16-trunc");
    let mut bytes = vec![0xFF, 0xFE];
    let text = "x".repeat(600);
    for unit in text.encode_utf16() {
        bytes.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(workspace.file_path("utf16.txt"), &bytes).expect("should write fixture");

    // 1202 字节 = BOM(2) + 600 码元(1200)；上限 1000 会落在奇数字节
    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "utf16.txt".to_string(),
        Some(1000),
        None,
        None,
        None,
        None,
    )
    .expect("truncated utf-16 read should not fail");

    assert!(result.truncated_by_bytes);
    assert!(result.content.starts_with('x'));
}

#[test]
fn read_text_file_trims_incomplete_utf8_tail_at_truncation() {
    let workspace = TestWorkspace::new("read-utf8-trunc");
    // 999 个 a + 「汉」(3 字节) = 1002 字节；上限 1000 落在多字节序列中间
    let mut text = "a".repeat(999);
    text.push('汉');
    fs::write(workspace.file_path("note.txt"), text.as_bytes()).expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "note.txt".to_string(),
        Some(1000),
        None,
        None,
        None,
        None,
    )
    .expect("truncated utf-8 read should not fail");

    assert!(result.truncated_by_bytes);
    // 不完整尾部序列被修剪：不应出现替换字符或 GB18030 乱码
    assert_eq!(result.content, "a".repeat(999));
}

#[cfg(unix)]
#[test]
fn list_workspace_files_survives_broken_symlink() {
    let workspace = TestWorkspace::new("list-broken-symlink");
    fs::write(workspace.file_path("real.txt"), b"content\n").expect("should write fixture");
    std::os::unix::fs::symlink(
        workspace.file_path("missing-target.txt"),
        workspace.file_path("broken-link"),
    )
    .expect("should create symlink");

    let result = list::list_workspace_files_impl(workspace.workspace_arg(), None, Some(2), None)
        .expect("broken symlink should not break listing");

    let paths: Vec<String> = result.entries.iter().map(|e| e.path.clone()).collect();
    assert!(paths.contains(&"real.txt".to_string()));
}

#[test]
fn search_workspace_text_includes_dot_dirs_but_excludes_git() {
    let workspace = TestWorkspace::new("search-dot-dirs");
    fs::create_dir_all(workspace.file_path(".github/workflows"))
        .expect("should create .github dir");
    fs::create_dir_all(workspace.file_path(".git")).expect("should create .git dir");
    fs::write(
        workspace.file_path(".github/workflows/ci.yml"),
        b"needle-dotdir\n",
    )
    .expect("should write fixture");
    fs::write(workspace.file_path(".git/config"), b"needle-git\n")
        .expect("should write fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle-dotdir".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("search should succeed");
    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.matches[0].path, ".github/workflows/ci.yml");

    let git_result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle-git".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("search should succeed");
    assert!(git_result.matches.is_empty());
}

#[test]
fn search_workspace_text_counts_oversized_files_as_skipped() {
    let workspace = TestWorkspace::new("search-oversized");
    fs::write(workspace.file_path("small.txt"), b"needle small\n")
        .expect("should write fixture");
    fs::write(workspace.file_path("big.txt"), vec![b'x'; 4096])
        .expect("should write fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle".to_string(),
        None,
        None,
        None,
        None,
        None,
        Some(2000),
        None,
    )
    .expect("search should succeed");

    assert_eq!(result.matches.len(), 1);
    assert_eq!(result.skipped_files, 1);
}

#[test]
fn read_window_preserves_blank_lines_and_mixed_endings() {
    let workspace = TestWorkspace::new("window-mixed");
    let content = "α\r\n\nβ\rγ\n最后一行";
    fs::write(workspace.file_path("note.txt"), content).unwrap();
    let read = |start, end| read::read_text_file_impl(
        workspace.workspace_arg(), "note.txt".into(), None, start, end, None, None,
    ).unwrap();
    let full = read(None, None);
    assert_eq!(full.bytes, content.len());
    assert_eq!(full.total_lines, 5);
    let blank = read(Some(2), Some(2));
    assert_eq!(blank.content, "\n");
    assert_eq!(blank.bytes, 1);
    let middle = read(Some(2), Some(4));
    assert_eq!(middle.content, "\nβ\rγ\n");
    assert_eq!(middle.bytes, middle.content.len());
    assert_eq!(read(Some(5), None).content, "最后一行");
}

#[test]
fn read_text_file_window_preserves_crlf_line_endings() {
    let workspace = TestWorkspace::new("window-crlf");
    fs::write(
        workspace.file_path("crlf.txt"),
        b"alpha\r\nbeta\r\ngamma\r\n",
    )
    .expect("should write fixture");

    let result = read::read_text_file_impl(
        workspace.workspace_arg(),
        "crlf.txt".to_string(),
        None,
        Some(2),
        Some(2),
        None,
        None,
    )
    .expect("window read should succeed");

    // 窗口读取与整读一致：CRLF 文件不降级为 LF
    assert_eq!(result.content, "beta\r\n");
    assert_eq!(result.total_lines, 3);
}

#[test]
fn list_workspace_files_excludes_ds_store_and_ignored_dirs() {
    let workspace = TestWorkspace::new("list-ignore-noise");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::write(workspace.file_path("src/main.ts"), b"export const value = 1;\n")
        .expect("should write source fixture");
    fs::write(workspace.file_path(".DS_Store"), b"binary-noise\n")
        .expect("should write macos noise file");
    fs::write(workspace.file_path("Thumbs.db"), b"windows-noise\n")
        .expect("should write windows noise file");

    let result = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        None,
        Some(2),
        None,
    )
    .expect("list should succeed");

    let paths: Vec<String> = result.entries.iter().map(|e| e.path.clone()).collect();
    assert!(paths.contains(&"src/main.ts".to_string()));
    assert!(
        !paths.iter().any(|p| p.eq_ignore_ascii_case(".DS_Store")),
        ".DS_Store should be filtered: {paths:?}"
    );
    assert!(
        !paths.iter().any(|p| p.eq_ignore_ascii_case("Thumbs.db")),
        "Thumbs.db should be filtered: {paths:?}"
    );
}

#[test]
fn search_workspace_text_codepapr_apps_gated_by_app_mode() {
    let workspace = TestWorkspace::new("search-codepapr-apps");
    fs::create_dir_all(workspace.file_path(".CodePapr/apps/my-app"))
        .expect("should create app dir");
    fs::create_dir_all(workspace.file_path(".CodePapr/git"))
        .expect("should create shadow git dir");
    fs::write(
        workspace.file_path(".CodePapr/apps/my-app/index.html"),
        b"<html>needle-app</html>\n",
    )
    .expect("should write app fixture");
    fs::write(workspace.file_path(".CodePapr/memory.md"), b"needle-memory\n")
        .expect("should write memory fixture");
    fs::write(workspace.file_path(".CodePapr/git/config"), b"needle-shadow-git\n")
        .expect("should write shadow git fixture");
    // 项目 .gitignore 通常忽略 .CodePapr/：app 模式白名单需要穿透它
    fs::write(workspace.file_path(".gitignore"), b".CodePapr/\n")
        .expect("should write gitignore");
    fs::write(workspace.file_path("src-note.txt"), b"needle-app outside\n")
        .expect("should write outside fixture");

    // app 模式：能搜到 .CodePapr/apps 下的应用源码（穿透 gitignore），
    // 但 memory.md / git/ 等内部状态仍被屏蔽
    let app_mode = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle-app".to_string(),
        None,
        None,
        None,
        Some(20),
        None,
        None,
        Some(true),
    )
    .expect("app-mode search should succeed");
    let app_paths: Vec<String> = app_mode.matches.iter().map(|m| m.path.clone()).collect();
    assert!(
        app_paths.contains(&".CodePapr/apps/my-app/index.html".to_string()),
        "app mode should search .CodePapr/apps: {app_paths:?}"
    );
    assert!(app_paths.contains(&"src-note.txt".to_string()));

    let memory_hit = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle-memory".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        Some(true),
    )
    .expect("app-mode memory search should succeed");
    assert!(memory_hit.matches.is_empty(), "memory.md must stay hidden");

    let git_hit = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle-shadow-git".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        Some(true),
    )
    .expect("app-mode git search should succeed");
    assert!(git_hit.matches.is_empty(), ".CodePapr/git must stay hidden");

    // 非 app 模式：.CodePapr 全量屏蔽（含 apps）
    let non_app = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle-app".to_string(),
        None,
        None,
        None,
        Some(20),
        None,
        None,
        None,
    )
    .expect("non-app search should succeed");
    let non_app_paths: Vec<String> = non_app.matches.iter().map(|m| m.path.clone()).collect();
    assert_eq!(non_app_paths, vec!["src-note.txt".to_string()]);
}

#[test]
fn search_workspace_paths_codepapr_apps_gated_by_app_mode() {
    let workspace = TestWorkspace::new("search-paths-codepapr-apps");
    fs::create_dir_all(workspace.file_path(".CodePapr/apps/my-app"))
        .expect("should create app dir");
    fs::write(
        workspace.file_path(".CodePapr/apps/my-app/index.html"),
        b"<html></html>\n",
    )
    .expect("should write app fixture");
    fs::write(workspace.file_path(".gitignore"), b".CodePapr/\n")
        .expect("should write gitignore");

    let app_mode = search::search_workspace_paths_impl(
        workspace.workspace_arg(),
        "index\\.html".to_string(),
        Some(true),
        Some(true),
        Some(20),
        Some(true),
    )
    .expect("app-mode path search should succeed");
    let paths: Vec<String> = app_mode.matches.iter().map(|m| m.path.clone()).collect();
    assert!(
        paths.contains(&".CodePapr/apps/my-app/index.html".to_string()),
        "app mode should find app files by path: {paths:?}"
    );

    let non_app = search::search_workspace_paths_impl(
        workspace.workspace_arg(),
        "index\\.html".to_string(),
        Some(true),
        Some(true),
        Some(20),
        None,
    )
    .expect("non-app path search should succeed");
    assert!(non_app.matches.is_empty());
}

#[test]
fn list_workspace_files_codepapr_apps_gated_by_app_mode() {
    let workspace = TestWorkspace::new("list-codepapr-apps");
    fs::create_dir_all(workspace.file_path(".CodePapr/apps/my-app"))
        .expect("should create app dir");
    fs::create_dir_all(workspace.file_path(".CodePapr/skills"))
        .expect("should create skills dir");
    fs::write(
        workspace.file_path(".CodePapr/apps/my-app/index.html"),
        b"<html></html>\n",
    )
    .expect("should write app fixture");
    fs::write(workspace.file_path(".CodePapr/skills/search.md"), b"skill\n")
        .expect("should write skill fixture");
    fs::write(workspace.file_path(".CodePapr/project.sqlite"), b"db\n")
        .expect("should write db fixture");
    fs::write(workspace.file_path("src-note.txt"), b"note\n")
        .expect("should write outside fixture");

    // 非 app 模式：根目录遍历不出现 .CodePapr 任何内容
    let non_app = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        None,
        Some(6),
        None,
    )
    .expect("non-app list should succeed");
    let paths: Vec<String> = non_app.entries.iter().map(|e| e.path.clone()).collect();
    assert!(paths.contains(&"src-note.txt".to_string()));
    assert!(
        !paths.iter().any(|p| p.starts_with(".CodePapr")),
        "non-app mode must hide .CodePapr: {paths:?}"
    );

    // app 模式：仅放行 apps 子树，skills/project.sqlite 仍隐藏
    let app_mode = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        None,
        Some(6),
        Some(true),
    )
    .expect("app-mode list should succeed");
    let paths: Vec<String> = app_mode.entries.iter().map(|e| e.path.clone()).collect();
    assert!(
        paths.contains(&".CodePapr/apps/my-app/index.html".to_string()),
        "app mode should list app files: {paths:?}"
    );
    assert!(
        !paths.iter().any(|p| p.starts_with(".CodePapr/skills")),
        "skills must stay hidden in broad listing: {paths:?}"
    );
    assert!(
        !paths.contains(&".CodePapr/project.sqlite".to_string()),
        "project.sqlite must stay hidden: {paths:?}"
    );

    // 定向访问不受模式管控：skills 加载链路（显式 relativePath）保持可用
    let targeted = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        Some(".CodePapr/skills".to_string()),
        Some(2),
        None,
    )
    .expect("targeted skills list should succeed");
    let paths: Vec<String> = targeted.entries.iter().map(|e| e.path.clone()).collect();
    assert!(
        paths.contains(&".CodePapr/skills/search.md".to_string()),
        "explicit skills listing must keep working: {paths:?}"
    );
}

#[test]
fn list_workspace_files_lists_ignored_dirs_without_recursing() {
    let workspace = TestWorkspace::new("list-ignored-shown");
    fs::create_dir_all(workspace.file_path("node_modules/pkg")).expect("should create nm dir");
    fs::write(
        workspace.file_path("node_modules/pkg/index.js"),
        b"x\n",
    )
    .expect("should write fixture");
    fs::create_dir_all(workspace.file_path("build")).expect("should create build dir");
    fs::write(workspace.file_path("build/out.txt"), b"x\n").expect("should write fixture");
    fs::create_dir_all(workspace.file_path("src")).expect("should create src dir");
    fs::write(workspace.file_path("src/main.ts"), b"x\n").expect("should write fixture");

    let result = list::list_workspace_files_impl(workspace.workspace_arg(), None, Some(6), None)
        .expect("list should succeed");

    let paths: Vec<String> = result.entries.iter().map(|e| e.path.clone()).collect();
    assert!(
        paths.contains(&"node_modules".to_string()),
        "node_modules should be listed: {paths:?}"
    );
    assert!(
        paths.contains(&"build".to_string()),
        "build should be listed: {paths:?}"
    );
    assert!(
        !paths
            .iter()
            .any(|p| p.starts_with("node_modules/") || p.starts_with("build/")),
        "ignored dir contents must not be recursed: {paths:?}"
    );

    let nm = result
        .entries
        .iter()
        .find(|e| e.path == "node_modules")
        .expect("node_modules entry should exist");
    assert!(nm.is_dir);
    assert!(nm.has_children, "ignored dir with content should report children");
}

#[test]
fn list_workspace_files_never_shows_git_or_app_state_dirs() {
    let workspace = TestWorkspace::new("list-always-hidden");
    fs::create_dir_all(workspace.file_path(".git")).expect("should create .git dir");
    fs::create_dir_all(workspace.file_path(".CodePapr/apps")).expect("should create app dir");
    fs::create_dir_all(workspace.file_path(".ProjectGraph")).expect("should create graph dir");
    fs::create_dir_all(workspace.file_path(".scratch")).expect("should create scratch dir");
    fs::write(workspace.file_path("note.txt"), b"x\n").expect("should write fixture");

    let result = list::list_workspace_files_impl(workspace.workspace_arg(), None, Some(6), None)
        .expect("list should succeed");
    let paths: Vec<String> = result.entries.iter().map(|e| e.path.clone()).collect();
    assert!(paths.contains(&"note.txt".to_string()));
    assert!(!paths.contains(&".git".to_string()));
    assert!(!paths.contains(&".CodePapr".to_string()));
    assert!(!paths.contains(&".ProjectGraph".to_string()));
    assert!(!paths.contains(&".scratch".to_string()));
}

#[test]
fn search_workspace_text_include_ignored_dirs_reaches_ignored_folders() {
    let workspace = TestWorkspace::new("search-include-ignored");
    fs::create_dir_all(workspace.file_path("node_modules/pkg")).expect("should create nm dir");
    fs::write(
        workspace.file_path("node_modules/pkg/index.js"),
        b"needle-in-node_modules\n",
    )
    .expect("should write fixture");
    fs::create_dir_all(workspace.file_path("build")).expect("should create build dir");
    fs::write(workspace.file_path("build/out.txt"), b"needle-in-build\n")
        .expect("should write fixture");
    fs::write(workspace.file_path("src-note.txt"), b"needle-in-src\n")
        .expect("should write fixture");

    let default = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
    )
    .expect("default search should succeed");
    let default_paths: Vec<String> = default.matches.iter().map(|m| m.path.clone()).collect();
    assert!(default_paths.contains(&"src-note.txt".to_string()));
    assert!(
        !default_paths
            .iter()
            .any(|p| p.starts_with("node_modules/") || p.starts_with("build/")),
        "default search must skip ignored dirs: {default_paths:?}"
    );

    let full = search::search_workspace_text_impl_full(
        workspace.workspace_arg(),
        "needle".to_string(),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        Some(true),
        None,
        None,
        &Default::default(),
    )
    .expect("include-ignored search should succeed");
    let full_paths: Vec<String> = full.matches.iter().map(|m| m.path.clone()).collect();
    assert!(
        full_paths.contains(&"node_modules/pkg/index.js".to_string()),
        "full search must reach node_modules: {full_paths:?}"
    );
    assert!(
        full_paths.contains(&"build/out.txt".to_string()),
        "full search must reach build: {full_paths:?}"
    );
}

#[test]
fn search_workspace_paths_include_ignored_dirs_reaches_ignored_folders() {
    let workspace = TestWorkspace::new("search-paths-include-ignored");
    fs::create_dir_all(workspace.file_path("node_modules/pkg")).expect("should create nm dir");
    fs::write(
        workspace.file_path("node_modules/pkg/index.js"),
        b"x\n",
    )
    .expect("should write fixture");
    fs::create_dir_all(workspace.file_path(".venv/lib")).expect("should create venv dir");
    fs::write(workspace.file_path(".venv/lib/activate.sh"), b"x\n")
        .expect("should write fixture");

    let default = search::search_workspace_paths_impl(
        workspace.workspace_arg(),
        "index\\.js|activate".to_string(),
        Some(true),
        Some(true),
        Some(50),
        None,
    )
    .expect("default path search should succeed");
    let default_paths: Vec<String> = default.matches.iter().map(|m| m.path.clone()).collect();
    assert!(
        !default_paths
            .iter()
            .any(|p| p.starts_with("node_modules/") || p.starts_with(".venv/")),
        "default path search must skip ignored dirs: {default_paths:?}"
    );

    let full = search::search_workspace_paths_impl_full(
        workspace.workspace_arg(),
        "index\\.js|activate".to_string(),
        Some(true),
        Some(true),
        Some(50),
        None,
        Some(true),
        None,
        None,
        false,
        &Default::default(),
    )
    .expect("include-ignored path search should succeed");
    let full_paths: Vec<String> = full.matches.iter().map(|m| m.path.clone()).collect();
    assert!(
        full_paths.contains(&"node_modules/pkg/index.js".to_string()),
        "full path search must reach node_modules: {full_paths:?}"
    );
    assert!(
        full_paths.contains(&".venv/lib/activate.sh".to_string()),
        "full path search must reach .venv: {full_paths:?}"
    );
}

#[test]
fn list_workspace_files_clamps_excessive_depth_and_reports_truncated() {
    let workspace = TestWorkspace::new("list-depth-clamp");
    fs::create_dir_all(workspace.file_path("a/b/c/d/e/f/g")).expect("should create deep dir");
    fs::write(
        workspace.file_path("a/b/c/d/e/f/g/deep.txt"),
        b"x\n",
    )
    .expect("should write fixture");

    let clamped = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        None,
        Some(MAX_DEPTH + 1),
        None,
    )
    .expect("over-limit depth should be clamped, not fail");
    assert!(
        clamped.truncated,
        "depth clamp must surface truncation instead of silently dropping deep entries"
    );

    let at_limit = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        None,
        Some(MAX_DEPTH),
        None,
    )
    .expect("at-limit depth list should succeed");
    assert!(!at_limit.truncated, "at-limit depth must not report truncation");
}

#[test]
fn list_workspace_files_reports_has_children_for_dirs() {
    let workspace = TestWorkspace::new("list-has-children");
    fs::create_dir_all(workspace.file_path("src/deep")).expect("should create src dir");
    fs::write(workspace.file_path("src/main.ts"), b"x\n").expect("should write fixture");
    fs::create_dir_all(workspace.file_path("empty")).expect("should create empty dir");
    fs::create_dir_all(workspace.file_path("only-noise/node_modules"))
        .expect("should create noise-only dir");

    let result = list::list_workspace_files_impl(workspace.workspace_arg(), None, Some(1), None)
        .expect("list should succeed");

    let src = result
        .entries
        .iter()
        .find(|e| e.path == "src")
        .expect("src dir should be listed");
    assert!(src.is_dir);
    assert!(src.has_children, "src has visible children");

    let empty = result
        .entries
        .iter()
        .find(|e| e.path == "empty")
        .expect("empty dir should be listed");
    assert!(empty.is_dir);
    assert!(!empty.has_children, "empty dir must report no children");

    let noise = result
        .entries
        .iter()
        .find(|e| e.path == "only-noise")
        .expect("noise-only dir should be listed");
    assert!(noise.is_dir);
    assert!(
        noise.has_children,
        "ignored dirs are visible now, so node_modules counts as a child"
    );

    let file = result
        .entries
        .iter()
        .find(|e| e.path == "src/main.ts")
        .expect("src/main.ts should be listed");
    assert!(!file.has_children, "files must never report children");
}

#[test]
fn list_workspace_files_relative_path_scopes_to_subtree() {
    let workspace = TestWorkspace::new("list-lazy-scope");
    fs::create_dir_all(workspace.file_path("src/components"))
        .expect("should create src/components dir");
    fs::write(workspace.file_path("src/main.ts"), b"x\n").expect("should write fixture");
    fs::write(workspace.file_path("src/components/Box.tsx"), b"x\n")
        .expect("should write fixture");
    fs::write(workspace.file_path("README.md"), b"x\n").expect("should write fixture");

    let result = list::list_workspace_files_impl(
        workspace.workspace_arg(),
        Some("src".to_string()),
        Some(2),
        None,
    )
    .expect("lazy subtree list should succeed");

    let paths: Vec<String> = result.entries.iter().map(|e| e.path.clone()).collect();
    assert!(paths.contains(&"src/main.ts".to_string()));
    assert!(paths.contains(&"src/components".to_string()));
    assert!(paths.contains(&"src/components/Box.tsx".to_string()));
    assert!(
        !paths.iter().any(|p| p == "README.md"),
        "lazy listing must not include sibling files: {paths:?}"
    );
}

#[cfg(unix)]
#[test]
fn replacing_a_file_preserves_unix_permissions_for_writes_and_patches() {
    use std::os::unix::fs::PermissionsExt;
    let ws = TestWorkspace::new("write-unix-permissions");
    let file = ws.file_path("task.sh");
    for mode in [0o755, 0o600, 0o640, 0o664, 0o4755] {
        fs::write(&file, "one").unwrap();
        fs::set_permissions(&file, fs::Permissions::from_mode(mode)).unwrap();
        let check = |content| {
            let permissions = fs::metadata(&file).unwrap().permissions();
            assert_eq!(permissions.mode() & 0o7777, mode & 0o777, "mode {mode:o}");
            assert_eq!(fs::read_to_string(&file).unwrap(), content);
        };
        write::write_text_file_impl(ws.workspace_arg(), "task.sh".into(), "two".into()).unwrap();
        check("two");
        write::write_patch_file(&ws.workspace_arg(), "task.sh", "three", Some("two")).unwrap();
        check("three");
    }
}

#[cfg(unix)]
#[test]
fn writable_directory_does_not_make_a_readonly_file_editable() {
    use std::os::unix::fs::PermissionsExt;
    let ws = TestWorkspace::new("write-unix-readonly");
    let file = ws.file_path("locked");
    fs::write(&file, "original").unwrap();
    fs::set_permissions(&file, fs::Permissions::from_mode(0o444)).unwrap();
    assert!(write::write_text_file_impl(ws.workspace_arg(), "locked".into(), "new".into()).is_err());
    assert!(write::write_patch_file(&ws.workspace_arg(), "locked", "new", Some("original")).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "original");
    assert_eq!(fs::read_dir(&ws.path).unwrap().count(), 1);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn write_rejects_a_named_pipe_before_opening_it() {
    use std::os::unix::fs::FileTypeExt;
    let ws = TestWorkspace::new("write-fifo");
    let pipe = ws.file_path("stream");
    let status = std::process::Command::new("mkfifo").arg(&pipe).status().unwrap();
    assert!(status.success());
    assert!(write::reject_file_symlink(&pipe).is_err());
    assert!(write::write_text_file_impl(ws.workspace_arg(), "stream".into(), "new".into()).is_err());
    assert!(fs::metadata(pipe).unwrap().file_type().is_fifo());
}

/// #21：临时文件写入必须拒绝预置符号链接（旧实现 fs::write 跟随 symlink，
/// 可预测的 tmp 名 + 写穿 = 覆盖任意文件）。
#[cfg(unix)]
#[test]
fn write_tmp_file_exclusive_rejects_preseeded_symlink() {
    let workspace = TestWorkspace::new("write-tmp-symlink");
    let victim = workspace.file_path("victim.txt");
    fs::write(&victim, b"precious").expect("should write victim");
    let tmp = workspace.file_path("target.ext.tmp");
    std::os::unix::fs::symlink(&victim, &tmp).expect("should preseed symlink");

    write::write_tmp_file_exclusive(&tmp, |file| file.write_all(b"ignored"))
        .expect_err("symlink must be rejected");
    assert_eq!(
        fs::read_to_string(&victim).expect("victim should be intact"),
        "precious",
        "symlink target must not be overwritten"
    );
}

/// #21：临时文件写入使用 O_EXCL——已存在的普通文件同样拒绝（不覆盖）。
#[test]
fn write_tmp_file_exclusive_rejects_existing_file() {
    let workspace = TestWorkspace::new("write-tmp-excl");
    let tmp = workspace.file_path("target.ext.tmp");
    fs::write(&tmp, b"existing").expect("should preseed file");

    let err = write::write_tmp_file_exclusive(&tmp, |file| file.write_all(b"new"))
        .expect_err("existing file must be rejected");
    assert_eq!(err.kind(), std::io::ErrorKind::AlreadyExists);
    assert_eq!(
        fs::read_to_string(&tmp).expect("file should be intact"),
        "existing"
    );
}

/// #21：全新路径正常写入（O_EXCL 不破坏正常写流程）。
#[test]
fn write_tmp_file_exclusive_writes_fresh_path() {
    let workspace = TestWorkspace::new("write-tmp-fresh");
    let tmp = workspace.file_path("target.ext.tmp");
    write::write_tmp_file_exclusive(&tmp, |file| file.write_all(b"hello")).expect("fresh path should write");
    assert_eq!(
        fs::read_to_string(&tmp).expect("should read back"),
        "hello"
    );
}

#[test]
fn write_tmp_file_exclusive_removes_partial_data_on_error() {
    let workspace = TestWorkspace::new("write-tmp-failed");
    let path = workspace.file_path("partial.png");
    let err = write::write_tmp_file_exclusive(&path, |file| {
        file.write_all(b"partial data")?;
        Err(std::io::Error::other("fixture write failure"))
    }).unwrap_err();
    assert_eq!(err.to_string(), "fixture write failure");
    assert!(!path.exists());
}

/// #22：watcher 放行白名单——.CodePapr 下只有用户可见内容子树（apps/skills/
/// commands/agents）穿透忽略过滤；内部状态（project.sqlite/git/memory.md）保持静默。
#[test]
fn path_touches_codepapr_content_allowlists_visible_subtrees() {
    use super::path_touches_codepapr_content;

    assert!(path_touches_codepapr_content(Path::new(".CodePapr/apps/myapp/index.html")));
    assert!(path_touches_codepapr_content(Path::new(".CodePapr/apps")));
    assert!(path_touches_codepapr_content(Path::new(".CodePapr/skills/web-search/SKILL.md")));
    assert!(path_touches_codepapr_content(Path::new(".CodePapr/commands/review.md")));
    assert!(path_touches_codepapr_content(Path::new(".CodePapr/agents/explorer.md")));

    assert!(!path_touches_codepapr_content(Path::new(".CodePapr/project.sqlite")));
    assert!(!path_touches_codepapr_content(Path::new(".CodePapr/git/HEAD")));
    assert!(!path_touches_codepapr_content(Path::new(".CodePapr/memory.md")));
    assert!(!path_touches_codepapr_content(Path::new(".CodePapr/downloads/a.zip")));
    assert!(!path_touches_codepapr_content(Path::new("src/main.rs")));
}

// ── R1: includeGlobs / excludeGlobs ─────────────────────────────────

fn glob_fixture() -> TestWorkspace {
    let workspace = TestWorkspace::new("search-globs");
    for (rel, content) in [
        ("src/app.ts", "needle in ts\n"),
        ("src/nested/deep.ts", "needle deep ts\n"),
        ("src/asset.lock", "needle in lock\n"),
        ("docs/readme.md", "needle in md\n"),
    ] {
        fs::create_dir_all(workspace.file_path(rel).parent().unwrap()).ok();
        fs::write(workspace.file_path(rel), content).expect("fixture");
    }
    workspace
}

fn match_paths(result: &super::types::SearchResult) -> Vec<String> {
    result.matches.iter().map(|m| m.path.clone()).collect()
}

#[test]
fn search_respects_match_all_globs_and_only_marks_omitted_results() {
    let workspace = glob_fixture();
    let text = |include, exclude| search::search_workspace_text_impl_full(
        workspace.workspace_arg(), "needle".to_string(),
        None, None, None, None, None, None, None, None, include, exclude,
        &Default::default(),
    ).unwrap();
    assert_eq!(text(Some(vec!["**/*".into(), "*.ts".into()]), None).matches.len(), 4);
    assert!(text(None, Some(vec!["**".into()])).matches.is_empty());
    let paths = |limit, exclude| search::search_workspace_paths_impl_full(
        workspace.workspace_arg(), ".ts".into(), None, None, Some(limit),
        None, None, None, exclude, false,
        &Default::default(),
    ).unwrap();
    assert!(paths(10, Some(vec!["**/*".into()])).matches.is_empty());
    assert!(!paths(2, None).truncated);
    assert!(paths(1, None).truncated);
}

#[test]
fn search_reports_per_file_truncation_and_continues_to_other_files() {
    let workspace = TestWorkspace::new("per-file-limit");
    fs::write(workspace.file_path("a.txt"), "needle\nneedle\nneedle\n").unwrap();
    fs::write(workspace.file_path("b.txt"), "needle\n").unwrap();
    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(), "needle".into(), None, None, None,
        Some(10), Some(2), None, None,
    ).unwrap();
    assert_eq!(result.matches.len(), 3);
    assert!(result.truncated);
    let note = result.note.unwrap();
    assert!(note.contains("maxMatchesPerFile"), "{note}");
    assert!(!note.contains("maxResults"), "{note}");
}

#[test]
fn text_search_include_globs_restricts_to_matching_paths() {
    let workspace = glob_fixture();
    let result = search::search_workspace_text_impl_full(
        workspace.workspace_arg(),
        "needle".to_string(),
        None, None, None, None, None, None, None, None,
        Some(vec!["**/*.ts".to_string()]),
        None,
        &Default::default(),
    )
    .expect("include glob search should succeed");
    let mut paths = match_paths(&result);
    paths.sort();
    assert_eq!(paths, vec!["src/app.ts".to_string(), "src/nested/deep.ts".to_string()]);
}

#[test]
fn text_search_include_glob_with_directory_prefix() {
    let workspace = glob_fixture();
    let result = search::search_workspace_text_impl_full(
        workspace.workspace_arg(),
        "needle".to_string(),
        None, None, None, None, None, None, None, None,
        Some(vec!["src/**/*.ts".to_string()]),
        Some(vec!["**/deep.ts".to_string()]),
        &Default::default(),
    )
    .expect("glob search should succeed");
    assert_eq!(match_paths(&result), vec!["src/app.ts".to_string()]);
}

#[test]
fn text_search_invalid_glob_returns_error() {
    let workspace = glob_fixture();
    let result = search::search_workspace_text_impl_full(
        workspace.workspace_arg(),
        "needle".to_string(),
        None, None, None, None, None, None, None, None,
        Some(vec!["src/**[invalid".to_string()]),
        None,
        &Default::default(),
    );
    match result {
        Ok(_) => panic!("invalid glob should fail"),
        Err(err) => assert!(err.contains("glob"), "error should mention glob: {err}"),
    }
}

#[test]
fn path_search_respects_globs() {
    let workspace = glob_fixture();
    let result = search::search_workspace_paths_impl_full(
        workspace.workspace_arg(),
        ".ts".to_string(),
        None,
        Some(false),
        Some(50),
        None,
        None,
        Some(vec!["**/*.ts".to_string()]),
        Some(vec!["**/deep.ts".to_string()]),
        false,
        &Default::default(),
    )
    .expect("path glob search should succeed");
    let paths: Vec<String> = result.matches.iter().map(|m| m.path.clone()).collect();
    assert_eq!(paths, ["src/app.ts"]);
    assert!(
        paths.iter().all(|p| p.ends_with(".ts")),
        "exclude/include 过滤后只剩 .ts: {paths:?}"
    );
    assert!(!paths.iter().any(|p| p.contains("deep.ts")), "excludeGlobs 应剔除 deep.ts");
}

// ── R2: 可解释性（默认上下文 + 跳过原因 + 截断摘要） ─────────────────

#[test]
fn text_search_default_context_lines_is_one() {
    let workspace = TestWorkspace::new("search-default-context");
    fs::write(
        workspace.file_path("a.txt"),
        "first line\nneedle line\nlast line\n",
    )
    .expect("fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle".to_string(),
        None, None, None, None, None, None, None,
    )
    .expect("search should succeed");
    let m = &result.matches[0];
    assert_eq!(m.context_before.as_deref(), Some(["first line".to_string()].as_slice()));
    assert_eq!(m.context_after.as_deref(), Some(["last line".to_string()].as_slice()));
}

#[test]
fn text_search_note_explains_skip_reasons() {
    let workspace = TestWorkspace::new("search-skip-note");
    fs::write(workspace.file_path("ok.txt"), "needle\n").expect("fixture");
    fs::write(
        workspace.file_path("blob.bin"),
        [0u8, 1, 2, 3, 4, 5, 6, 7],
    )
    .expect("binary fixture");
    fs::write(workspace.file_path("big.txt"), format!("needle {}", "x".repeat(2000)))
        .expect("oversize fixture");

    let result = search::search_workspace_text_impl_full(
        workspace.workspace_arg(),
        "needle".to_string(),
        None, None, None, None, None, Some(500), None, None,
        None,
        None,
        &Default::default(),
    )
    .expect("search should succeed");
    let note = result.note.expect("skip note should be present");
    assert!(note.contains("个文件被跳过"), "note: {note}");
    assert!(note.contains("二进制"), "note: {note}");
    assert!(note.contains("超过大小上限"), "note: {note}");
    assert_eq!(result.skipped_files, 2);
}

#[test]
fn text_search_note_reports_truncation() {
    let workspace = TestWorkspace::new("search-trunc-note");
    fs::write(
        workspace.file_path("a.txt"),
        "needle 1\nneedle 2\nneedle 3\n",
    )
    .expect("fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle".to_string(),
        None,
        None,
        None,
        Some(2),
        Some(20),
        None,
        None,
    )
    .expect("search should succeed");
    assert!(result.truncated);
    let note = result.note.expect("truncation note should be present");
    assert!(note.contains("截断"), "note: {note}");
}

// ── R3: 字节级预过滤与完整路径结果等价 ─────────────────────────────

#[test]
fn prefilter_finds_ascii_query_in_gb18030_and_utf16_files() {
    let workspace = TestWorkspace::new("search-prefilter");
    // GB18030：非 UTF-8 字节 + ASCII 关键词
    let mut gb = vec![0xC4u8, 0xE3, 0xBA, 0xC3, b' ']; // 「你好」GB18030 编码
    gb.extend_from_slice(b"needle gb ok\n");
    fs::write(workspace.file_path("gb.txt"), &gb).expect("gb fixture");
    // UTF-16LE with BOM
    let text = "utf16 needle hit\n";
    let mut u16: Vec<u8> = vec![0xFF, 0xFE];
    for unit in text.encode_utf16() {
        u16.extend_from_slice(&unit.to_le_bytes());
    }
    fs::write(workspace.file_path("u16.txt"), &u16).expect("u16 fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "needle".to_string(),
        Some(true),
        None, None, None, None, None, None,
    )
    .expect("ascii-literal search should succeed");
    let paths = match_paths(&result);
    assert!(paths.contains(&"gb.txt".to_string()), "GB18030 文件应命中: {paths:?}");
    assert!(paths.contains(&"u16.txt".to_string()), "UTF-16 文件应命中: {paths:?}");
}

#[test]
fn prefilter_non_ascii_query_falls_back_to_full_decode_path() {
    let workspace = TestWorkspace::new("search-prefilter-cjk");
    let mut gb = Vec::new();
    gb.extend_from_slice(&[0xC4u8, 0xE3]); // 「你」的 GB18030/GBK 首两字节为 0xC4 0xE3
    gb.extend_from_slice(&[0xBA, 0xC3, b'\n']); // 「好」
    fs::write(workspace.file_path("gb.txt"), &gb).expect("fixture");
    fs::write(workspace.file_path("utf.txt"), "你好世界\n").expect("fixture");

    let result = search::search_workspace_text_impl(
        workspace.workspace_arg(),
        "你好".to_string(),
        Some(true),
        None, None, None, None, None, None,
    )
    .expect("cjk search should succeed");
    let mut paths = match_paths(&result);
    paths.sort();
    // 非 ASCII query 不启用字节预过滤：UTF-8 文件必须命中；
    // GB18030 文件解码后也应命中（慢路径行为，不允许预过滤造成漏报）
    assert!(paths.contains(&"utf.txt".to_string()), "UTF-8 命中: {paths:?}");
    assert!(paths.contains(&"gb.txt".to_string()), "GB18030 中文命中: {paths:?}");
}
