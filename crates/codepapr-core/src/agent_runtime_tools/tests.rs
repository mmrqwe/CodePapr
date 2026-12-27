use super::arguments::glob_to_regex;
use super::clock::local_time_now;
use super::dispatch::dispatch_webfetch;
use super::edits::{
    ast_pre_check, describe_ambiguous_matches, search_occurrence_lines, verify_written_text,
};
use super::git::{dispatch_git, git_pathspecs};
use super::permissions::{
    allow_apps_for, ensure_codepapr_access, ensure_shell_codepapr, sandbox_from_access,
};
use super::skills::{dispatch_skill, skill_available_to_load};
use super::*;

#[test]
fn mutation_event_carries_the_parent_request_id() {
    let (send, receive) = std::sync::mpsc::channel();
    let sink: SharedEventSink = Arc::new(crate::events::FnEventSink(
        move |event: &str, payload: Value| {
            if event == WORKSPACE_MUTATED_EVENT {
                send.send(payload).unwrap();
            }
        },
    ));
    let request = ToolRequest {
        request_id: "app-run".into(),
        tool_request_id: "app-run:tool-1".into(),
        tool_name: "edit".into(),
        arguments: Value::Null,
        app_access: None,
    };
    finish_hosted_tool(
        &sink,
        "mutation-fixture-no-sidecar",
        &request,
        Ok(Value::Null),
        vec!["src/changed.ts".into()],
    );
    assert_eq!(
        receive.try_recv().unwrap(),
        json!({
            "runtimeId": "mutation-fixture-no-sidecar",
            "requestId": "app-run",
            "paths": ["src/changed.ts"]
        })
    );
}

#[test]
fn replace_all_rejects_expansion_past_write_limit() {
    let input = "x".repeat(10_000);
    let replacement = "y".repeat(2_001);
    let err = apply_search_replace(&input, "x", &replacement, Some(true), None)
        .expect_err("oversized replacement should be rejected");
    assert!(err.contains("20000000"), "{err}");
}

#[test]
fn ambiguity_reports_first_eight_lines_and_counts_remaining_multiline_matches() {
    let input = "a\r\nb\n".repeat(12);
    assert_eq!(
        search_occurrence_lines(&input, "a\nb"),
        (vec![1, 3, 5, 7, 9, 11, 13, 15], 4)
    );
}

#[test]
fn hosted_tools_keep_their_editor_language_session_across_worker_threads() {
    let session = Arc::new(crate::lsp::LspSession::default());
    let tools = session.run(HostedTools::new);
    let worker = std::thread::spawn(move || tools.lsp.run(crate::lsp::LspSession::current));
    assert!(Arc::ptr_eq(&session, &worker.join().unwrap()));
}

#[test]
fn cancellation_reaches_a_registered_tool_before_its_worker_starts() {
    let tools = Arc::new(HostedTools::new());
    let other_runtime = Arc::new(HostedTools::new());
    let registration = tools.register("chat:1").unwrap();
    let other = other_runtime.register("chat:1").unwrap();

    tools.cancel(&json!({ "toolRequestId": "chat:1" }));

    assert!(registration.cancellation.check().is_err());
    assert!(registration.cancellation.begin_permission().is_err());
    assert!(other.cancellation.check().is_ok());
}

#[test]
fn closing_runtime_disconnects_permission_waiters_and_rejects_late_tools() {
    let tools = Arc::new(HostedTools::new());
    let active = tools.register("chat:1").unwrap();
    let queued = tools.register("chat:2").unwrap();
    let (id, receiver) = active.cancellation.begin_permission().unwrap();

    tools.close();

    assert!(active.cancellation.check().is_err());
    assert!(queued.cancellation.check().is_err());
    assert!(tools.register("chat:3").is_none());
    assert!(!permission_waiters().lock().unwrap().contains_key(&id));
    agent_runtime_permission_respond(id, true, "once".to_string()).unwrap();
    assert!(matches!(
        receiver.try_recv(),
        Err(mpsc::TryRecvError::Disconnected)
    ));
}

#[test]
fn rust_hosted_allowlist_covers_hot_path() {
    let read = json!({ "toolName": "read", "arguments": { "relativePath": "src/a.ts" } });
    assert!(should_host_in_rust(&read));
    let todo = json!({ "toolName": "todo", "arguments": {} });
    assert!(!should_host_in_rust(&todo));
    let memory = json!({
        "toolName": "write",
        "arguments": { "relativePath": ".CodePapr/memory.md", "content": "x" }
    });
    assert!(!should_host_in_rust(&memory));
    let lsp = json!({ "toolName": "lsp", "arguments": { "action": "hover", "relativePath": "src/a.ts" } });
    assert!(should_host_in_rust(&lsp));
    let git_reset =
        json!({ "toolName": "git", "arguments": { "action": "reset", "target": "HEAD" } });
    assert!(should_host_in_rust(&git_reset));
    let image = json!({ "toolName": "read_image", "arguments": { "relativePath": "shot.png" } });
    assert!(should_host_in_rust(&image));
    let time = json!({ "toolName": "local_time_now", "arguments": {} });
    assert!(should_host_in_rust(&time));
    let project_diag = json!({ "toolName": "diagnostics", "arguments": { "project": true } });
    assert!(!should_host_in_rust(&project_diag));
    let file_diag =
        json!({ "toolName": "diagnostics", "arguments": { "relativePath": "src/a.ts" } });
    assert!(should_host_in_rust(&file_diag));
    let graph = json!({ "toolName": "graph", "arguments": { "action": "overview" } });
    assert!(!should_host_in_rust(&graph));
    let webfetch = json!({ "toolName": "webfetch", "arguments": { "url": "https://example.com" } });
    assert!(should_host_in_rust(&webfetch));
    let websearch = json!({ "toolName": "websearch", "arguments": { "query": "rust" } });
    assert!(should_host_in_rust(&websearch));
    let skill = json!({ "toolName": "skill", "arguments": { "name": "docs" } });
    assert!(should_host_in_rust(&skill));
    let shell = json!({ "toolName": "shell_open_session", "arguments": {} });
    assert!(should_host_in_rust(&shell));
    let preview = json!({
        "toolName": "workspace_start_preview_session",
        "arguments": { "command": "python", "previewUrl": "http://127.0.0.1:8000" }
    });
    assert!(should_host_in_rust(&preview));
    let question = json!({ "toolName": "question", "arguments": { "question": "ok?" } });
    assert!(!should_host_in_rust(&question));
    let browser = json!({ "toolName": "browser", "arguments": { "action": "open" } });
    assert!(!should_host_in_rust(&browser));
    let app_render = json!({ "toolName": "app_render", "arguments": { "appId": "demo" } });
    assert!(!should_host_in_rust(&app_render));
    let mcp = json!({ "toolName": "mcp__demo__search", "arguments": {} });
    assert!(!should_host_in_rust(&mcp));
}

fn test_tool_ctx(workspace: &str) -> RuntimeToolContext {
    RuntimeToolContext {
        workspace_path: workspace.to_string(),
        mode: "agent".to_string(),
        searxng: RuntimeSearxngSettings::default(),
        skill_catalog: Vec::new(),
    }
}

#[test]
fn skill_load_reads_project_skill_file() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-host-skill");
    let skill_dir = ws.file_path(".CodePapr/skills/docs");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(skill_dir.join("SKILL.md"), "# Docs\nhello skill\n").unwrap();
    let outcome = dispatch_skill(
        &test_tool_ctx(&ws.workspace_arg()),
        &json!({ "name": "docs" }),
    )
    .unwrap();
    let value = outcome.result.unwrap();
    assert_eq!(value["skillPath"], ".CodePapr/skills/docs/SKILL.md");
    assert!(value["content"].as_str().unwrap().contains("hello skill"));
}

#[test]
fn skill_load_rejects_disabled_catalog_entry() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-host-skill-off");
    let skill_dir = ws.file_path(".CodePapr/skills/search");
    std::fs::create_dir_all(&skill_dir).unwrap();
    std::fs::write(skill_dir.join("SKILL.md"), "# Search\n").unwrap();
    let mut ctx = test_tool_ctx(&ws.workspace_arg());
    ctx.skill_catalog.push(RuntimeSkillEntry {
        name: "search".to_string(),
        id: "search".to_string(),
        display_name: "search".to_string(),
        source_path: ".CodePapr/skills/search/SKILL.md".to_string(),
        enabled: false,
    });
    let err = match dispatch_skill(&ctx, &json!({ "name": "search" })) {
        Ok(_) => panic!("disabled skill should not load"),
        Err(error) => error,
    };
    // 停用项必须伪装成「不存在」：错误信息不得泄漏停用状态。
    assert!(err.contains("不存在"), "{err}");
    assert!(!err.contains("已停用"), "{err}");
}

#[test]
fn skill_available_to_load_rejects_when_any_name_match_disabled() {
    let catalog = vec![
        RuntimeSkillEntry {
            name: "shared".to_string(),
            id: "alpha".to_string(),
            ..Default::default()
        },
        RuntimeSkillEntry {
            name: "shared".to_string(),
            id: "beta".to_string(),
            enabled: false,
            ..Default::default()
        },
    ];
    // 同名两条、其中一条停用：按共享名查询必须被拒绝（不能只看先命中的启用项）。
    assert!(!skill_available_to_load("shared", &catalog));
    // 精确 id 只命中启用项：仍然允许。
    assert!(skill_available_to_load("alpha", &catalog));
    // 目录外的名字维持“不存在即放行”的既有语义。
    assert!(skill_available_to_load("gamma", &catalog));
    assert!(!skill_available_to_load("  ", &catalog));
}

#[test]
fn glob_starstar_matches_ts() {
    assert_eq!(glob_to_regex("**/*.ts"), "^(.*/)?[^/]*\\.ts$");
    assert_eq!(glob_to_regex("src/*.rs"), "^src/[^/]*\\.rs$");
}

#[test]
fn read_write_edit_roundtrip_on_disk() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-host-tools");
    std::fs::write(ws.file_path("note.txt"), "alpha\n").unwrap();
    crate::workspace_fs::write::write_text_file_impl(
        ws.workspace_arg(),
        "note.txt".to_string(),
        "alpha\nbeta\n".to_string(),
    )
    .unwrap();
    let read = crate::workspace_fs::read::read_text_file_impl(
        ws.workspace_arg(),
        "note.txt".to_string(),
        None,
        None,
        None,
        None,
        None,
    )
    .unwrap();
    assert!(read.content.contains("beta"));
    let patched = apply_search_replace(&read.content, "beta", "gamma", None, None).unwrap();
    assert_eq!(patched.replacements, 1);
    assert!(patched.content.contains("gamma"));
    assert!(!patched.content.contains("beta"));
}

#[test]
fn search_replace_single_and_all() {
    let one = apply_search_replace("hello world\n", "world", "there", None, None).unwrap();
    assert_eq!(one.content, "hello there\n");
    assert_eq!(one.replacements, 1);
    let all = apply_search_replace("a\na\n", "a", "b", Some(true), None).unwrap();
    assert_eq!(all.content, "b\nb\n");
    assert_eq!(all.replacements, 2);
    let err = apply_search_replace("hello", "missing", "x", None, None).unwrap_err();
    assert!(err.contains("未找到"));
}

fn run_patch_tool(workspace: &str, tool_name: &str, arguments: Value) -> HostedOutcome {
    run_versioned_tool(workspace, tool_name, arguments, &FileVersions::default())
}

fn run_versioned_tool(
    workspace: &str,
    tool_name: &str,
    arguments: Value,
    versions: &FileVersions,
) -> HostedOutcome {
    let sink: SharedEventSink = Arc::new(crate::events::NoopEventSink);
    let request = ToolRequest {
        request_id: "test".into(),
        tool_request_id: "test-patch".into(),
        tool_name: tool_name.into(),
        arguments,
        app_access: None,
    };
    dispatch_tool(
        &sink,
        "test",
        &test_tool_ctx(workspace),
        &request,
        &HostedToolCancellation::default(),
        versions,
    )
}

#[test]
fn hosted_background_stop_rejects_pid_overflow_instead_of_truncating() {
    let ws = crate::test_helpers::TestWorkspace::new("hosted-background-stop");
    for pid in [json!(0), json!(4294967297u64), json!(-1), json!(1.5)] {
        let outcome = run_patch_tool(
            &ws.workspace_arg(),
            "bash",
            json!({
                "action": "stop", "pid": pid
            }),
        );
        assert!(outcome.result.unwrap_err().contains("pid"));
    }
}

#[test]
fn hosted_grep_preserves_literal_spacing_and_regex_indentation() {
    let ws = crate::test_helpers::TestWorkspace::new("hosted-grep-spaces");
    std::fs::write(ws.file_path("sample.txt"), "letdown\r\n  let n = 1\r\n").unwrap();
    for (name, args, expected) in [
        ("grep", json!({"query": "let "}), "let "),
        (
            "workspace_search_text",
            json!({"pattern": "^  ", "isRegexp": true}),
            "^  ",
        ),
    ] {
        let result = run_patch_tool(&ws.workspace_arg(), name, args)
            .result
            .unwrap();
        assert_eq!(result["query"], expected);
        assert_eq!(result["matches"].as_array().unwrap().len(), 1);
        assert_eq!(result["matches"][0]["line"], 2);
    }
}

#[test]
fn hosted_file_search_uses_path_fragments_while_glob_matches_patterns() {
    let ws = crate::test_helpers::TestWorkspace::new("hosted-file-search");
    std::fs::write(ws.file_path("worker.test.ts"), "sample").unwrap();
    for (name, query) in [("workspace_search_files", "worker"), ("glob", "*.test.ts")] {
        let result = run_patch_tool(&ws.workspace_arg(), name, json!({"query": query}))
            .result
            .unwrap();
        assert_eq!(result["matches"][0]["path"], "worker.test.ts");
    }
}

#[test]
fn malformed_git_paths_cannot_turn_into_a_whole_workspace_operation() {
    assert!(git_pathspecs(&json!({})).unwrap().is_empty());
    for malformed in [
        json!("a.txt"),
        json!([]),
        json!([" "]),
        json!(["a.txt", false]),
        json!(["a.txt", ""]),
    ] {
        let args = json!({"action":"restore", "pathspecs":malformed});
        assert!(git_pathspecs(&args).unwrap_err().contains("pathspecs"));
    }
}

#[test]
fn clean_git_reset_does_not_report_a_change_or_a_new_backup() {
    let ws = crate::test_helpers::TestWorkspace::new("hosted-reset");
    let snapshots = crate::snapshot::SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    std::fs::write(ws.file_path("note"), "checkpoint").unwrap();
    let target = snapshots.create("checkpoint").unwrap();
    let ctx = test_tool_ctx(&ws.workspace_arg());
    let result = dispatch_git(
        &ctx,
        "workspace_git_reset",
        &json!({"target":target.sha}),
        &HostedToolCancellation::default(),
    )
    .unwrap();
    assert!(result.mutated.is_empty());
    let reply = result.result.unwrap();
    assert_eq!(reply["noChanges"], true);
    assert!(reply["backupBranch"].is_null());
    assert!(reply["message"].as_str().unwrap().contains("已处于"));
}

#[test]
fn cancelled_during_lock_wait_does_not_reset_the_workspace() {
    let ws = crate::test_helpers::TestWorkspace::new("cancel-git-write");
    let snapshots = crate::snapshot::SnapshotEngine::new(&ws.path);
    assert!(snapshots.ensure().ready);
    let path = ws.file_path("note");
    std::fs::write(&path, "checkpoint").unwrap();
    let target = snapshots.create("checkpoint").unwrap();
    std::fs::write(&path, "user changes").unwrap();
    let ctx = test_tool_ctx(&ws.workspace_arg());
    let cancel = Arc::new(HostedToolCancellation::default());
    let worker = crate::shared::with_workspace_git_write_lock(&ws.path, || {
        let held = cancel.clone();
        let worker = std::thread::spawn(move || {
            dispatch_git(
                &ctx,
                "workspace_git_reset",
                &json!({"target":target.sha}),
                &held,
            )
        });
        cancel.cancel();
        worker
    });
    let result = worker.join().unwrap();
    assert_eq!(std::fs::read_to_string(path).unwrap(), "user changes");
    assert_eq!(result.err().as_deref(), Some("已取消"));
}

// Requires the packaged server on disk. Unlike a navigation-only smoke,
// this must actually change a file and preserve the turn's next write.
#[test]
#[ignore = "requires a runnable typescript-language-server"]
fn lsp_smoke_typescript_format_then_write_in_one_turn() {
    let ws = crate::test_helpers::TestWorkspace::new("hosted-lsp-versions");
    let workspace = ws.workspace_arg();
    let path = "sample.ts";
    let source = "export const answer=42;\n";
    std::fs::write(ws.file_path(path), source).unwrap();
    std::fs::write(
        ws.file_path("tsconfig.json"),
        r#"{"include":["sample.ts"]}"#,
    )
    .unwrap();
    let versions = FileVersions::default();
    let run = |name, args| run_versioned_tool(&workspace, name, args, &versions);
    run("read", json!({"path": path})).result.unwrap();
    let format = run(
        "lsp_edit",
        json!({"action": "format", "relativePaths": [path]}),
    );
    let _ = crate::lsp::lsp_stop_server_impl(&workspace, "typescript");
    assert_eq!(format.result.unwrap()["ok"], true);
    assert_eq!(format.mutated, [path]);
    let formatted = std::fs::read_to_string(ws.file_path(path)).unwrap();
    assert_ne!(source, formatted);
    let final_text = format!("{formatted}// complete\n");
    run("write", json!({"path": path, "content": final_text}))
        .result
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(ws.file_path(path)).unwrap(),
        final_text
    );
}

#[test]
fn hosted_write_detects_stale_model_reads_and_tracks_its_own_successful_changes() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-write-versions");
    let path = "草稿 文本.md";
    let disk = ws.file_path(path);
    std::fs::write(&disk, "draft").unwrap();
    let versions = FileVersions::default();
    let run = |name, args| run_versioned_tool(&ws.workspace_arg(), name, args, &versions);
    let read = || run("read", json!({"path": path})).result.unwrap();
    let write = |content: &str| {
        run(
            "write",
            json!({"path": format!("./{path}"), "content": content}),
        )
    };

    read();
    std::fs::write(&disk, "用户修改").unwrap();
    let outcome = write("stale");
    assert!(outcome.result.unwrap_err().contains("FILE_WRITE_CONFLICT"));
    assert!(outcome.mutated.is_empty());
    assert_eq!(std::fs::read_to_string(&disk).unwrap(), "用户修改");

    read();
    write("first").result.unwrap();
    write("second").result.unwrap();
    run(
        "edit",
        json!({"path": path, "search": "second", "replace": "third"}),
    )
    .result
    .unwrap();
    write("fourth").result.unwrap();
    run(
        "patch",
        json!({"patches": [{"path": path, "search": "fourth", "replace": "fifth"}]}),
    )
    .result
    .unwrap();
    write("sixth").result.unwrap();
    std::fs::remove_file(&disk).unwrap();
    assert!(write("stale")
        .result
        .unwrap_err()
        .contains("FILE_WRITE_CONFLICT"));
    assert!(!disk.exists());
}

#[test]
#[cfg(any(unix, windows))]
fn file_mutations_require_reread_when_a_directory_redirects() {
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_dir as symlink;
    let ws = crate::test_helpers::TestWorkspace::new("redirected-folder");
    for dir in ["doc", "other"] {
        let folder = ws.file_path(dir);
        std::fs::create_dir(&folder).unwrap();
        std::fs::write(folder.join("note.txt"), "draft").unwrap();
    }
    let versions = FileVersions::default();
    let run = |name, args| run_versioned_tool(&ws.workspace_arg(), name, args, &versions);
    let path = "doc/note.txt";
    run("read", json!({"path":path})).result.unwrap();
    std::fs::rename(ws.file_path("doc"), ws.file_path("prior")).unwrap();
    if let Err(error) = symlink(ws.file_path("other"), ws.file_path("doc")) {
        #[cfg(windows)]
        if error.raw_os_error() == Some(1314) {
            return;
        }
        panic!("Cannot create test symlink: {error}");
    }
    let edit = json!({"path":path,"search":"draft","replace":"stale"});
    for (name, args) in [
        ("write", json!({"path":path,"content":"stale"})),
        ("edit", edit.clone()),
        ("patch", json!({"patches":[edit]})),
    ] {
        let outcome = run(name, args);
        assert!(outcome.result.unwrap_err().contains("FILE_WRITE_CONFLICT"));
        assert!(outcome.mutated.is_empty());
    }
    assert_eq!(
        std::fs::read_to_string(ws.file_path(path)).unwrap(),
        "draft"
    );
    run("read", json!({"path":path})).result.unwrap();
    run("write", json!({"path":path,"content":"new"}))
        .result
        .unwrap();
    for content in ["first", "second"] {
        run("write", json!({"path":"doc/new.txt","content":content}))
            .result
            .unwrap();
    }
    assert_eq!(
        std::fs::read_to_string(ws.file_path("prior/note.txt")).unwrap(),
        "draft"
    );
    assert_eq!(
        std::fs::read_to_string(ws.file_path("other/note.txt")).unwrap(),
        "new"
    );
    assert_eq!(
        std::fs::read_to_string(ws.file_path("other/new.txt")).unwrap(),
        "second"
    );
}

#[test]
fn hosted_write_preserves_user_changes_during_publication() {
    for original in [None, Some("draft")] {
        let ws = crate::test_helpers::TestWorkspace::new("sidecar-write-conflict");
        let root = ws.workspace_arg();
        let target = ws.file_path("草稿 文本.md");
        if let Some(before) = original {
            std::fs::write(&target, before).unwrap();
        }
        // Block publication after staging, as another host would, so a
        // concurrent editor can deterministically win the race.
        std::fs::create_dir_all(ws.file_path(".CodePapr")).unwrap();
        let lock = std::fs::File::create(ws.file_path(".CodePapr/file-write.lock")).unwrap();
        lock.lock().unwrap();
        let worker = std::thread::spawn(move || {
            run_patch_tool(
                &root,
                "write",
                json!({"path": "草稿 文本.md", "content": "model"}),
            )
        });
        let start = std::time::Instant::now();
        while !worker.is_finished() && start.elapsed() < std::time::Duration::from_secs(3) {
            if std::fs::read_dir(ws.workspace_arg())
                .unwrap()
                .flatten()
                .any(|file| file.file_name().to_string_lossy().starts_with(".cp-"))
            {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        std::fs::write(&target, "用户编辑").unwrap();
        drop(lock);
        let outcome = worker.join().unwrap();
        assert!(outcome.result.unwrap_err().contains("FILE_WRITE_CONFLICT"));
        assert!(outcome.mutated.is_empty());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "用户编辑");
    }
}

#[test]
fn write_keeps_content_verbatim_including_empty_files() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-write-content");
    for content in ["    indented\r\n  ", "\n", ""] {
        let outcome = run_patch_tool(
            &ws.workspace_arg(),
            "write",
            json!({
                "relativePath": "note.txt", "content": content,
            }),
        );
        outcome.result.unwrap();
        assert_eq!(
            std::fs::read(ws.file_path("note.txt")).unwrap(),
            content.as_bytes()
        );
    }
}

#[test]
fn lsp_edits_follow_the_write_policy_for_read_only_skill_paths() {
    let ws = crate::test_helpers::TestWorkspace::new("lsp-write-policy");
    let path = ".CodePapr/skills/example/script.ts";
    assert!(ensure_codepapr_access(path, "read", "agent", false).is_ok());
    for (tool, args) in [
        (
            "lsp_edit",
            json!({"action":"rename","relativePath":path,"newName":"next"}),
        ),
        ("workspace_apply_code_action", json!({"relativePath":path})),
        ("workspace_format_files", json!({"relativePaths":[path]})),
    ] {
        let outcome = run_patch_tool(&ws.workspace_arg(), tool, args);
        assert!(outcome.mutated.is_empty());
        assert!(
            outcome.result.unwrap_err().contains(".CodePapr 由"),
            "{tool}"
        );
    }
}

#[test]
fn edit_with_line_hint_never_overwrites_the_file_with_a_read_window() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-edit-window");
    let original = format!("{}before\r\n{}", "left\n".repeat(50), "right\n".repeat(50));
    let path = ws.file_path("note.txt");
    std::fs::write(&path, &original).unwrap();
    let outcome = run_patch_tool(
        &ws.workspace_arg(),
        "edit",
        json!({
            "relativePath": "note.txt:51:1", "search": "before", "replace": "after",
        }),
    );
    outcome.result.unwrap();
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        original.replace("before", "after")
    );
}

#[test]
#[cfg(any(unix, windows))]
fn hosted_file_edits_do_not_replace_symlink_targets() {
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_file as symlink;
    let ws = crate::test_helpers::TestWorkspace::new("file-links");
    let target = ws.file_path("original.txt");
    std::fs::write(&target, "before").unwrap();
    for (tool, args) in [
        (
            "edit",
            json!({"path":"alias.txt", "search":"before", "replace":"after"}),
        ),
        ("write", json!({"path":"alias.txt", "content":"after"})),
        (
            "patch",
            json!({"patches":[{"path":"alias.txt", "search":"before", "replace":"after"}]}),
        ),
    ] {
        let link = ws.file_path("alias.txt");
        if let Err(error) = symlink(&target, &link) {
            #[cfg(windows)]
            if error.raw_os_error() == Some(1314) {
                return;
            }
            panic!("Cannot create test symlink: {error}");
        }
        let outcome = run_patch_tool(&ws.workspace_arg(), tool, args);
        assert!(
            outcome
                .result
                .is_err_and(|error| error.contains("符号链接")),
            "{tool}"
        );
        assert!(outcome.mutated.is_empty());
        assert!(link.is_symlink());
        assert_eq!(std::fs::read_to_string(&target).unwrap(), "before");
        std::fs::remove_file(link).unwrap();
    }
    let dangling = ws.file_path("missing.txt");
    symlink(ws.file_path("not-created.txt"), &dangling).unwrap();
    let result = run_patch_tool(
        &ws.workspace_arg(),
        "write",
        json!({"path":"missing.txt","content":"new"}),
    );
    assert!(result.result.is_err());
    assert!(dangling.is_symlink());
}

#[test]
#[cfg(any(unix, windows))]
fn patch_groups_aliases_through_an_ordinary_linked_directory() {
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_dir as symlink;
    let ws = crate::test_helpers::TestWorkspace::new("folder-links");
    let folder = ws.file_path("folder");
    std::fs::create_dir(&folder).unwrap();
    let path = folder.join("note.txt");
    std::fs::write(&path, "before").unwrap();
    if let Err(error) = symlink(&folder, ws.file_path("alias")) {
        #[cfg(windows)]
        if error.raw_os_error() == Some(1314) {
            return;
        }
        panic!("Cannot create test symlink: {error}");
    }
    let outcome = run_patch_tool(
        &ws.workspace_arg(),
        "patch",
        json!({
            "patches": [
                {"path":"alias/note.txt", "search":"before", "replace":"middle"},
                {"path":"folder/note.txt", "search":"middle", "replace":"after"},
            ],
        }),
    );
    assert_eq!(outcome.result.unwrap()["totalFiles"], 1);
    assert_eq!(std::fs::read_to_string(path).unwrap(), "after");
    assert!(ws.file_path("alias").is_symlink());
}

#[test]
fn patch_groups_aliases_and_line_hints_for_the_same_file() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-alias");
    let original = format!("before\n{}", "tail\n".repeat(50));
    let path = ws.file_path("note.txt");
    std::fs::write(&path, &original).unwrap();
    let outcome = run_patch_tool(
        &ws.workspace_arg(),
        "patch",
        json!({
            "patches": [
                {"relativePath": "./note.txt#L1", "search": "before", "replace": "middle"},
                {"relativePath": "note.txt", "search": "middle", "replace": "after"},
            ],
        }),
    );
    assert_eq!(outcome.result.unwrap()["totalFiles"], 1);
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        original.replace("before", "after")
    );
}

#[test]
fn edit_preserves_search_whitespace_and_accepts_empty_replacement() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-edit-delete");
    let path = ws.file_path("note.txt");
    std::fs::write(&path, "    work();\r\nwork();\r\n").unwrap();

    let outcome = run_patch_tool(
        &ws.workspace_arg(),
        "edit",
        json!({
            "relativePath": "note.txt",
            "search": "    work();\n",
            "replace": "",
        }),
    );

    assert_eq!(outcome.result.unwrap()["replacements"], 1);
    assert_eq!(std::fs::read(&path).unwrap(), b"work();\r\n");
}

#[test]
fn patch_preserves_replacement_whitespace_for_later_patches() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-sequence");
    let path = ws.file_path("note.txt");
    std::fs::write(&path, "keep LF\nmode=old\r\nnext=1\r\nkeep CRLF\r\n").unwrap();

    let outcome = run_patch_tool(
        &ws.workspace_arg(),
        "patch",
        json!({
            "patches": [
                {"relativePath": "note.txt", "search": "mode=old", "replace": "  mode=new \n"},
                {"relativePath": "note.txt", "search": "  mode=new \n\nnext=1\n", "replace": "  mode=ok\n"},
            ],
        }),
    );

    assert_eq!(outcome.result.unwrap()["totalPatches"], 2);
    assert_eq!(
        std::fs::read(&path).unwrap(),
        b"keep LF\n  mode=ok\r\nkeep CRLF\r\n"
    );
}

#[test]
fn patch_reports_failing_file_and_index_before_writing() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-patch-error");
    let first = ws.file_path("first.txt");
    let second = ws.file_path("second.txt");
    std::fs::write(&first, "old\n").unwrap();
    std::fs::write(&second, "one\r\ntwo\r\n").unwrap();

    let outcome = run_patch_tool(
        &ws.workspace_arg(),
        "patch",
        json!({
            "patches": [
                {"relativePath": "first.txt", "search": "old", "replace": "new"},
                {"relativePath": "second.txt", "search": "one\nchanged", "replace": "new"},
            ],
        }),
    );

    let error = outcome.result.unwrap_err();
    assert!(
        error.starts_with("补丁 2 (second.txt) 应用失败: 未找到要替换的文本块"),
        "{error}"
    );
    assert!(!error.contains("CRLF"), "{error}");
    assert!(outcome.mutated.is_empty());
    assert_eq!(std::fs::read(&first).unwrap(), b"old\n");
    assert_eq!(std::fs::read(&second).unwrap(), b"one\r\ntwo\r\n");
}

#[test]
fn identical_edit_cannot_convert_mixed_line_endings() {
    let original = "same\r\nsame\nend";
    assert!(apply_search_replace(original, "same", "same", Some(true), Some(2)).is_err());
    assert!(apply_search_replace(original, "same\r\nsame", "same\nsame", None, None).is_err());
}

#[test]
fn adjacent_mixed_eol_matches_consume_their_own_newlines() {
    let result =
        apply_search_replace("保留\n头\r\nx\r\nx\n尾\r\n", "\nx", "Y", Some(true), None).unwrap();
    assert_eq!(result.content, "保留\n头YY\r\n尾\r\n");
    assert_eq!(result.replacements, 2);
}

#[test]
fn codepapr_gate_blocks_config_and_allows_scratch() {
    assert!(ensure_codepapr_access(".CodePapr/AGENTS.md", "read", "agent", false).is_err());
    assert!(ensure_codepapr_access(".CodePapr/tmp/out.txt", "write", "agent", false).is_ok());
    assert!(ensure_codepapr_access(".CodePapr/apps/x/index.html", "read", "agent", false).is_err());
    assert!(ensure_codepapr_access(".CodePapr/apps/x/index.html", "read", "app", false).is_ok());
    assert!(ensure_codepapr_access(".CodePapr/apps/x/index.html", "read", "agent", true).is_ok());
    // browser 截图默认存 screenshots 前缀（Agent 可读）；运行时私有的 browser 目录仍封锁
    assert!(
        ensure_codepapr_access(".CodePapr/screenshots/shot.png", "read", "agent", false).is_ok()
    );
    assert!(ensure_codepapr_access(".CodePapr/browser/shot.png", "read", "agent", false).is_err());
    assert!(
        ensure_shell_codepapr("node server.js", Some(".CodePapr/apps/x"), "agent", true).is_ok()
    );
    assert!(
        ensure_shell_codepapr("node server.js", Some(".CodePapr/apps/x"), "agent", false).is_err()
    );
}

#[test]
fn hosted_webfetch_checks_download_permissions_and_paths_before_dispatch() {
    let mut context = test_tool_ctx("");
    let mut request = ToolRequest {
        request_id: "chat".to_string(),
        tool_request_id: "tool".to_string(),
        tool_name: "webfetch".to_string(),
        arguments: json!({ "url": "http://[", "save": true }),
        app_access: None,
    };
    let dispatch_error = |context: &RuntimeToolContext, request: &ToolRequest| {
        dispatch_webfetch(context, request)
            .err()
            .expect("expected a rejection")
    };

    context.mode = "ask".to_string();
    assert!(dispatch_error(&context, &request).contains("只读"));

    context.mode = "app".to_string();
    request.app_access = Some(AppAccess {
        network: Some(true),
        workspace_write: Some(false),
        allow_codepapr_apps: Some(true),
    });
    assert!(dispatch_error(&context, &request).contains("只读"));
    request.tool_name = "web_download_file".to_string();
    request.arguments["save"] = json!(false);
    assert!(dispatch_error(&context, &request).contains("只读"));

    request.app_access.as_mut().unwrap().network = Some(false);
    request.tool_name = "webfetch".to_string();
    assert!(dispatch_error(&context, &request).contains("无网络权限"));

    context.mode = "agent".to_string();
    request.app_access = None;
    request.arguments["save"] = json!(true);
    request.arguments["relativePath"] = json!(".CodePapr/AGENTS.md");
    assert!(dispatch_error(&context, &request).contains("运行时管理"));
}

#[test]
fn allow_apps_requires_explicit_true_outside_app_mode() {
    let access = |allow: Option<bool>| AppAccess {
        network: Some(false),
        workspace_write: Some(true),
        allow_codepapr_apps: allow,
    };
    assert!(allow_apps_for("app", None));
    assert!(allow_apps_for("agent", Some(&access(Some(true)))));
    // 缺省/显式 false 的 appAccess 不再默认放行 .CodePapr/apps
    assert!(!allow_apps_for("agent", Some(&access(None))));
    assert!(!allow_apps_for("agent", Some(&access(Some(false)))));
    assert!(!allow_apps_for("agent", None));
    let denied = sandbox_from_access("agent", Some(&access(Some(false))));
    assert!(!denied.allow_codepapr_apps);
    assert!(!denied.network);
    assert!(denied.workspace_write);
}

// ──── Phase 3 补齐：sidecar 写路径与 TS 宿主的反馈 parity ────

#[test]
fn ambiguous_matches_error_lists_line_numbers_like_ts_handler() {
    let content = "x;\nx;\nconst y = 1;\nx;\n";
    // 无歧义：单匹配
    assert!(describe_ambiguous_matches("a.ts", content, "const y = 1;").is_none());
    let message = describe_ambiguous_matches("a.ts", content, "x;")
        .unwrap_or_else(|| panic!("三处匹配应触发富错误"));
    assert!(message.contains("匹配到 3 处相同文本块"), "{message}");
    assert!(message.contains("L1"), "{message}");
    assert!(message.contains("L2"), "{message}");
    assert!(message.contains("L4"), "{message}");
    assert!(message.contains("加长 search"), "{message}");
    assert!(message.contains("不能消歧"), "{message}");
    // 超 8 处：明确省略数量
    let many = "x;\n".repeat(10);
    let message = describe_ambiguous_matches("a.ts", &many, "x;").unwrap();
    assert!(message.contains("匹配到 10 处"), "{message}");
    assert!(message.contains("其余 2 处省略"), "{message}");
}

#[test]
fn ast_pre_check_degrades_for_unknown_language() {
    let (rejected, note) = ast_pre_check("notes.txt", "anything", "even worse {{{");
    assert!(rejected.is_none(), "无语言支持不得拦截");
    assert!(note.unwrap().contains("AST 语法预检跳过"), "须降级说明原因");
}

#[test]
fn ast_pre_check_rejects_error_introducing_edits() {
    crate::symbol_provider::register_default_providers();
    let before = "export const a = 1;\n";
    let after = "export const a = (1;\n";
    let (rejected, _note) = ast_pre_check("src/a.ts", before, after);
    let rejected = rejected.unwrap_or_else(|| panic!("引入语法错误必须拦截（tree-sitter 已注册）"));
    assert!(rejected.contains("AST 语法预检拦截"), "{rejected}");
    assert!(rejected.contains("增至"), "{rejected}");
    assert!(rejected.contains("括号/引号闭合"), "{rejected}");
    // 合法修改不误伤
    let (ok_rejected, _) = ast_pre_check("src/a.ts", before, "export const a = 2;\n");
    assert!(ok_rejected.is_none());
}

#[test]
fn verify_written_text_three_states() {
    let ws = crate::test_helpers::TestWorkspace::new("sidecar-verify-text");
    std::fs::write(ws.file_path("ok.txt"), "hello\n").unwrap();
    // 一致 → Ok(None)
    assert!(
        verify_written_text(&ws.workspace_arg(), "ok.txt", "hello\n")
            .unwrap()
            .is_none()
    );
    // 不一致 → Err（回滚触发器）
    let err = verify_written_text(&ws.workspace_arg(), "ok.txt", "goodbye\n").unwrap_err();
    assert!(err.contains("文件写入验证失败"), "{err}");
    assert!(err.contains("云同步锁"), "{err}");
    // 回读失败（文件不存在）→ Ok(Some(note)) 降级而非硬失败
    let note = verify_written_text(&ws.workspace_arg(), "missing.txt", "x")
        .unwrap()
        .unwrap_or_else(|| panic!("回读失败必须给降级 note"));
    assert!(note.contains("验证回读失败"), "{note}");
}

#[test]
fn local_time_now_has_iso_and_unix() {
    let value = local_time_now();
    assert!(value
        .get("iso")
        .and_then(Value::as_str)
        .unwrap_or("")
        .contains('T'));
    assert!(value.get("unixMs").and_then(Value::as_u64).unwrap_or(0) > 0);
}
