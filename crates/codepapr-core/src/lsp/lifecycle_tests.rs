//! Offline JSON-RPC integration tests. Use this test executable as an
//! analyzer so no installed SDK, download, or user configuration is needed.
use super::*;
use crate::test_helpers::TestWorkspace;

#[path = "lifecycle_tests/desktop.rs"]
mod desktop;

const PATH: &str = "中 文.swift";
const LANG: &str = "swift";
const FIXTURE: &str = "offline-analyzer";
const SYMBOLS: &str = "textDocument/documentSymbol";

#[test]
fn fixture_analyzer() {
    let cwd = std::env::current_dir().unwrap();
    let name = cwd.file_name().unwrap_or_default().to_string_lossy();
    if !name.starts_with(&format!("codepapr-{FIXTURE}-")) {
        return;
    }
    let mut input = std::io::stdin().lock();
    let mut output = std::io::stdout().lock();
    // Separate the test harness banner from the Content-Length header.
    output.write_all(b"\r\n").unwrap();
    let mut documents = HashMap::<String, Value>::new();
    let mut pending = None;
    while let Ok(request) = read_lsp_message(&mut input) {
        let params = &request["params"];
        let uri = params["textDocument"]["uri"].as_str().unwrap_or_default();
        let result = match request["method"].as_str().unwrap() {
            "initialize" if name.contains("-starting-") => {
                fs::write("starting", "").unwrap();
                thread::sleep(Duration::from_secs(4));
                return;
            }
            "initialize" => json!({"capabilities":{}}),
            "initialized" if name.contains("-busy-") => {
                fs::write("busy", "").unwrap();
                thread::sleep(Duration::from_secs(4));
                return;
            }
            SYMBOLS if name.contains("-disconnect-") => {
                output.write_all(b"Content-Length: 3\r\n\r\nbad").unwrap();
                output.flush().unwrap();
                thread::sleep(Duration::from_secs(4));
                return;
            }
            "textDocument/formatting" => json!([{
                "newText":"formatted", "range":{"start":{"line":0,"character":0},"end":{"line":0,"character":3}}
            }]),
            "textDocument/rename" | "textDocument/codeAction" if name.contains("-rename-") => {
                let other = format!("{}/usage.swift", uri.rsplit_once('/').unwrap().0);
                let edit = json!({"newText":"baz","range":{"start":{"line":0,"character":0},"end":{"line":0,"character":3}}});
                let changes = if name.contains("-plain-") {
                    json!({"changes":{(uri):[edit],(other):[edit]}})
                } else {
                    json!({"documentChanges":[
                        {"textDocument":{"uri":uri},"edits":[edit]},
                        {"textDocument":{"uri":other,"version":1},"edits":[edit]}
                    ]})
                };
                if request["method"] == "textDocument/codeAction" {
                    json!([
                        {"title":"Move","edit":{"documentChanges":[{"kind":"rename"}]}},
                        {"title":"Fix","edit":changes}
                    ])
                } else {
                    changes
                }
            }
            "textDocument/hover" if name.contains("-cancel-") => {
                fs::write("waiting", request["id"].to_string()).unwrap();
                continue;
            }
            "$/cancelRequest" => {
                fs::write("cancelled", params["id"].to_string()).unwrap();
                continue;
            }
            "textDocument/didOpen" => {
                documents.insert(uri.to_string(), params["textDocument"]["text"].clone());
                continue;
            }
            SYMBOLS if name.contains("-overlap-") && !cwd.join("pending").exists() => {
                pending =
                    Some(json!({"jsonrpc":"2.0","id":request["id"],"result":documents.get(uri)}));
                fs::write("pending", "").unwrap();
                continue;
            }
            "textDocument/didChange" => {
                documents.insert(uri.to_string(), params["contentChanges"][0]["text"].clone());
                if let Some(reply) = pending.take() {
                    write_lsp_message(&mut output, &reply).unwrap();
                }
                continue;
            }
            "textDocument/didClose" => {
                documents.remove(uri);
                continue;
            }
            "shutdown" if name.contains("-hung-") => {
                thread::sleep(Duration::from_secs(4));
                return;
            }
            "exit" => return,
            SYMBOLS => documents.get(uri).cloned().unwrap_or_default(),
            _ if request.get("id").is_none() => continue,
            _ => Value::Null,
        };
        let reply = json!({"jsonrpc":"2.0", "id":request["id"], "result":result});
        if write_lsp_message(&mut output, &reply).is_err() {
            return;
        }
    }
}

fn candidate() -> ResolvedLspCommandCandidate {
    ResolvedLspCommandCandidate {
        command: std::env::current_exe()
            .unwrap()
            .to_string_lossy()
            .into_owned(),
        args: vec![
            "--exact".into(),
            "lsp::lifecycle_tests::fixture_analyzer".into(),
            "--nocapture".into(),
        ],
        tool_origin: "test".into(),
        tool_source: "test".into(),
        tool_label: FIXTURE.into(),
        managed_cache_path: None,
    }
}

fn workspace(role: &str) -> TestWorkspace {
    let mut ws = TestWorkspace::new(&format!("{FIXTURE}-{role}"));
    ws.path = ws.path.canonicalize().unwrap();
    ws
}

fn start(ws: &TestWorkspace) -> SharedLspServer {
    let server = spawn_server_candidate(&ws.path, LANG, LANG, &candidate(), None).unwrap();
    let handle = ServerHandle::new(server);
    insert_server_handle(&ws.workspace_arg(), LANG, Arc::clone(&handle)).unwrap();
    handle
}

fn wait_until(check: impl Fn() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "fixture did not reach expected state"
        );
        thread::sleep(Duration::from_millis(10));
    }
}

fn open(ws: &TestWorkspace, text: &str, version: i32) -> Result<Value, String> {
    lsp_open_document_with_sink(
        None,
        ws.workspace_arg(),
        LANG.into(),
        PATH.into(),
        text.to_string(),
        version,
        Some(0),
    )
    .map(|r| r.message)
}

fn symbols(ws: &TestWorkspace) -> Value {
    let uri = file_uri_for(&ws.path, PATH).unwrap();
    lsp_request_impl(
        &ws.workspace_arg(),
        LANG,
        SYMBOLS,
        json!({"textDocument":{"uri":uri}}),
    )
    .unwrap()
    .message["result"]
        .clone()
}

#[test]
fn temporary_readers_share_matching_versions_and_never_close_editor_text() {
    let ws = workspace("borrow");
    Arc::new(LspSession::default()).run(|| {
        start(&ws);
        let root = ws.workspace_arg();
        let read = || ScopedDocument::open(None, &root, LANG, PATH, "disk").unwrap();
        let a = read();
        let b = read();
        drop(a);
        assert_eq!(symbols(&ws), "disk");
        drop(b);
        assert_eq!(symbols(&ws), Value::Null);

        let old = read();
        open(&ws, "editor", 8).unwrap();
        assert!(old.request(SYMBOLS, json!({})).is_err());
        drop(old);
        let batch = |text: &str| {
            lsp_batch_symbols_impl(
                &root,
                &[LspBatchSymbolInput {
                    path: PATH.into(),
                    language_id: LANG.into(),
                    content: text.into(),
                }],
            )
            .unwrap()
            .pop()
            .unwrap()
        };
        assert_eq!(batch("editor").result, "editor");
        assert!(batch("disk").error.is_some());
        lsp_batch_enrich_impl(
            &root,
            &[LspBatchEnrichFile {
                path: PATH.into(),
                language_id: LANG.into(),
                content: "editor".into(),
                symbols: Vec::new(),
            }],
        )
        .unwrap();
        assert_eq!(symbols(&ws), "editor");
        stop_all_servers();
    });
}

#[test]
fn builtin_graph_queries_do_not_mutate_the_editor_registry() {
    let ws = workspace("builtin");
    Arc::new(LspSession::default()).run(|| {
        let root = ws.workspace_arg();
        lsp_start_failure_record(&root, LANG);
        open(&ws, "func Editor() {}", 1).unwrap();
        let outputs = lsp_batch_symbols_impl(
            &root,
            &[LspBatchSymbolInput {
                path: PATH.into(),
                language_id: LANG.into(),
                content: "func Disk() {}".into(),
            }],
        )
        .unwrap();
        assert_eq!(outputs[0].result[0]["name"], "Disk");
        assert_eq!(symbols(&ws)[0]["name"], "Editor");
    });
}

#[test]
fn edits_discard_queued_and_late_diagnostics_and_distinguish_empty_results() {
    let ws = workspace("diagnostics");
    Arc::new(LspSession::default()).run(|| {
        let handle = start(&ws);
        let uri = file_uri_for(&ws.path, PATH).unwrap();
        let publish = |version: Value, diagnostics: Value| {
            push_lsp_message(
                &lock_server(&handle).unwrap().messages,
                json!({
                    "method":"textDocument/publishDiagnostics",
                    "params":{"uri":uri,"version":version,"diagnostics":diagnostics}
                }),
            );
        };
        let cached = || {
            diagnostics::wait_for(&handle, &uri, None, Duration::ZERO)
                .unwrap()
                .diagnostics_by_uri
                .get(&uri)
                .cloned()
        };
        open(&ws, "old", 1).unwrap();
        publish(json!(1), json!([{"message":"old"}]));
        assert!(cached().is_some());
        publish(Value::Null, json!([{"message":"queued"}]));
        assert_eq!(open(&ws, "new", 2).unwrap()["diagnostics"], json!([]));
        publish(json!(1), json!([{"message":"late"}]));
        assert!(cached().is_none());
        publish(json!(2), json!([]));
        let doc = ScopedDocument::open(None, &ws.workspace_arg(), LANG, PATH, "new").unwrap();
        assert_eq!(doc.diagnostics().unwrap(), json!([]));
        drop(doc);
        lsp_close_document_impl(&ws.workspace_arg(), LANG, PATH).unwrap();
        open(&ws, "changed again", 1).unwrap();
        publish(json!(2), json!([{"message":"before close"}]));
        assert!(cached().is_none());
        // Servers are permitted to omit the version.
        publish(Value::Null, json!([{"message":"legacy"}]));
        assert_eq!(cached().unwrap()["diagnostics"][0]["message"], "legacy");
        stop_all_servers();
    });
}

#[test]
fn oversized_editor_refresh_closes_previous_text_in_the_analyzer() {
    let ws = workspace("oversized");
    Arc::new(LspSession::default()).run(|| {
        start(&ws);
        open(&ws, "old", 1).unwrap();
        assert!(open(&ws, &"x".repeat(MAX_LSP_REQUEST_BYTES), 2)
            .unwrap_err()
            .contains("上限"));
        assert_eq!(symbols(&ws), Value::Null);
        open(&ws, "recovered", 3).unwrap();
        assert_eq!(symbols(&ws), "recovered");
        stop_all_servers();
    });
}

#[test]
fn project_switch_interrupts_initialization_before_the_server_is_registered() {
    let ws = workspace("starting");
    let owner = Arc::new(LspSession::default());
    thread::scope(|scope| {
        let startup = scope.spawn(|| {
            owner.run(|| spawn_server_candidate(&ws.path, LANG, LANG, &candidate(), None).is_err())
        });
        wait_until(|| ws.file_path("starting").exists());
        let started = Instant::now();
        owner.run(stop_all_servers);
        assert!(startup.join().unwrap());
        assert!(started.elapsed() < Duration::from_secs(2));
    });
}

#[test]
fn switching_projects_can_interrupt_a_stalled_stdin_write() {
    let ws = workspace("busy");
    let owner = Arc::new(LspSession::default());
    let handle = owner.run(|| start(&ws));
    wait_until(|| ws.file_path("busy").exists());
    thread::scope(|scope| {
        let writer = scope.spawn(|| owner.run(|| open(&ws, &"x".repeat(720_000), 1)));
        wait_until(|| handle.state.try_lock().is_err());
        let started = Instant::now();
        owner.run(stop_all_servers);
        assert!(writer.join().unwrap().is_err());
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(handle.child.exited().unwrap());
    });
}

fn summary(ws: &TestWorkspace) -> Value {
    crate::agent_runtime_lsp::dispatch(
        None,
        &ws.workspace_arg(),
        "workspace_lsp_diagnostics",
        &json!({}),
    )
    .unwrap()
    .0
}

fn enable_only_fixture(owner: &Arc<LspSession>) {
    crate::symbol_provider::register_default_providers();
    crate::shared::lock(&owner.disabled).extend(
        KNOWN_LSP_FAMILIES
            .iter()
            .copied()
            .filter(|id| *id != LANG)
            .map(String::from),
    );
}

#[test]
fn workspace_summary_never_starts_inactive_languages() {
    let ws = workspace("summary");
    let owner = Arc::new(LspSession::default());
    enable_only_fixture(&owner);
    let gate = owner.run(|| lsp_creation_lock(&server_key(&ws.workspace_arg(), LANG)));
    let hold = gate.lock().unwrap();
    thread::scope(|scope| {
        let (send, recv) = std::sync::mpsc::channel();
        let owner2 = Arc::clone(&owner);
        let workspace = &ws;
        scope.spawn(move || {
            let _ = send.send(owner2.run(|| summary(workspace)));
        });
        let result = recv.recv_timeout(Duration::from_secs(1));
        // A regression must not actually start a language service on the test machine.
        owner.run(stop_all_servers);
        drop(hold);
        assert_eq!(result.unwrap()["totalIssues"], 0);
    });
}

#[test]
fn workspace_summary_counts_only_currently_open_files_from_this_workspace() {
    let a = workspace("summary-a");
    let b = workspace("summary-b");
    let owner = Arc::new(LspSession::default());
    enable_only_fixture(&owner);
    owner.run(|| {
        for ws in [&a, &b] {
            let handle = start(ws);
            open(ws, "editing", 1).unwrap();
            for path in [PATH, "unopened.swift"] {
                let uri = file_uri_for(&ws.path, path).unwrap();
                push_lsp_message(
                    &lock_server(&handle).unwrap().messages,
                    json!({
                        "method":"textDocument/publishDiagnostics",
                        "params":{"uri":uri,"diagnostics":[{"message":ws.workspace_arg()}]}
                    }),
                );
            }
        }
        let summary = summary(&a);
        assert_eq!(summary["totalIssues"], 1, "{summary}");
        assert_eq!(summary["files"][0]["topIssues"][0], a.workspace_arg());
        stop_all_servers();
    });
}

#[test]
fn cancelling_a_tool_releases_only_its_request_and_keeps_the_editor() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let ws = workspace("cancel");
    fs::write(ws.file_path(PATH), "disk").unwrap();
    let owner = Arc::new(LspSession::default());
    owner.run(|| {
        start(&ws);
        open(&ws, "disk", 1).unwrap();
    });
    let flag = Arc::new(AtomicBool::new(false));
    thread::scope(|scope| {
        let request = scope.spawn(|| {
            owner.run(|| {
                with_tool_cancellation(Arc::clone(&flag), || {
                    crate::agent_runtime_lsp::dispatch(
                        None,
                        &ws.workspace_arg(),
                        "workspace_symbol_hover",
                        &json!({"relativePath":PATH,"line":1,"column":1}),
                    )
                })
            })
        });
        wait_until(|| ws.file_path("waiting").exists());
        let started = Instant::now();
        flag.store(true, Ordering::Release);
        let err = request.join().unwrap().unwrap_err();
        assert!(err.contains("取消"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(1));
        let expected = fs::read(ws.file_path("waiting")).unwrap();
        wait_until(|| {
            fs::read(ws.file_path("cancelled")).as_deref().ok() == Some(expected.as_slice())
        });
    });
    owner.run(|| {
        assert_eq!(symbols(&ws), "disk");
        stop_all_servers();
    });
}

#[test]
fn a_stalled_frame_is_bounded_even_without_a_project_switch() {
    let ws = workspace("busy");
    Arc::new(LspSession::default()).run(|| {
        let handle = start(&ws);
        wait_until(|| ws.file_path("busy").exists());
        let input = lock_server(&handle).unwrap().stdin.clone();
        let error = input
            .send(json!({"method":"shutdown","params":"x".repeat(720_000)}))
            .unwrap_err();
        assert!(error.contains("超时"), "{error}");
        assert!(handle.child.exited().unwrap());
    });
}

#[test]
fn editor_request_drops_a_result_for_superseded_text() {
    let ws = workspace("overlap");
    let owner = Arc::new(LspSession::default());
    owner.run(|| {
        start(&ws);
        open(&ws, "old", 1).unwrap();
        thread::scope(|scope| {
            let read = scope.spawn(|| {
                owner.run(|| {
                    let uri = file_uri_for(&ws.path, PATH).unwrap();
                    lsp_request_impl(
                        &ws.workspace_arg(),
                        LANG,
                        SYMBOLS,
                        json!({"textDocument":{"uri":uri}}),
                    )
                })
            });
            wait_until(|| ws.file_path("pending").exists());
            open(&ws, "new", 2).unwrap();
            assert!(read.join().unwrap().is_err());
            assert_eq!(symbols(&ws), "new");
        });
        stop_all_servers();
    });
}

#[test]
fn rename_never_applies_an_edit_from_another_open_buffer_to_new_disk_text() {
    for role in ["rename", "rename-plain"] {
        let ws = workspace(role);
        Arc::new(LspSession::default()).run(|| {
            start(&ws);
            let root = ws.workspace_arg();
            fs::write(ws.file_path(PATH), "foo()").unwrap();
            fs::write(ws.file_path("usage.swift"), "bar()").unwrap();
            lsp_open_document_with_sink(
                None,
                root.clone(),
                LANG.into(),
                "usage.swift".into(),
                "foo()".into(),
                1,
                Some(0),
            )
            .unwrap();
            let rename = || {
                crate::agent_runtime_lsp::dispatch(
                    None,
                    &root,
                    "workspace_rename_symbol",
                    &json!({"relativePath":PATH,"newName":"baz","line":1,"column":1}),
                )
            };
            let result = rename();
            assert!(
                result.is_err(),
                "conflicting second file should abort the whole edit: {result:?}"
            );
            assert_eq!(fs::read_to_string(ws.file_path(PATH)).unwrap(), "foo()");
            assert_eq!(
                fs::read_to_string(ws.file_path("usage.swift")).unwrap(),
                "bar()"
            );
            fs::write(ws.file_path("usage.swift"), "foo()").unwrap();
            let (_, changed) = rename().unwrap();
            assert_eq!(changed.len(), 2);
            assert_eq!(fs::read_to_string(ws.file_path(PATH)).unwrap(), "baz()");
            assert_eq!(
                fs::read_to_string(ws.file_path("usage.swift")).unwrap(),
                "baz()"
            );
            stop_all_servers();
        });
    }
}
#[cfg(windows)]
#[test]
fn diagnostics_accept_percent_encoded_drive_without_folding_the_file_name() {
    let ws = workspace("drive");
    Arc::new(LspSession::default()).run(|| {
        let handle = start(&ws);
        let uri = file_uri_for(&ws.path, PATH).unwrap();
        let encoded = uri.replacen(
            &uri[8..10],
            &format!("{}%3A", uri[8..9].to_ascii_lowercase()),
            1,
        );
        open(&ws, "editor", 1).unwrap();
        let response = lsp_request_impl(
            &ws.workspace_arg(),
            LANG,
            SYMBOLS,
            json!({"textDocument":{"uri":encoded}}),
        )
        .unwrap();
        assert_eq!(response.message["result"], "editor");
        for changed in [&encoded, &encoded.replace(".swift", ".SWIFT")] {
            push_lsp_message(
                &lock_server(&handle).unwrap().messages,
                json!({
                    "method":"textDocument/publishDiagnostics",
                    "params":{"uri":changed,"version":1,"diagnostics":[{"message":changed}]}
                }),
            );
        }
        let server = diagnostics::wait_for(&handle, &uri, None, Duration::ZERO).unwrap();
        let found = server.diagnostics_by_uri.get(&uri).unwrap();
        assert_eq!(found["uri"], uri);
        assert_eq!(found["diagnostics"][0]["message"], encoded);
        drop(server);
        stop_all_servers();
    });
}

#[test]
fn stale_analyzer_is_not_reported_running_after_protocol_disconnect() {
    let ws = workspace("disconnect");
    Arc::new(LspSession::default()).run(|| {
        let handle = start(&ws);
        open(&ws, "editor", 1).unwrap();
        let uri = file_uri_for(&ws.path, PATH).unwrap();
        let result = lsp_request_impl(
            &ws.workspace_arg(),
            LANG,
            SYMBOLS,
            json!({"textDocument":{"uri":uri}}),
        );
        assert!(result.is_err());
        wait_until(|| lookup_server_handle(&ws.workspace_arg(), LANG).is_none());
        assert!(handle.child.exited().unwrap());
        assert!(!running_family_ids().contains(LANG));
    });
}

#[test]
fn cancelling_a_queued_tool_does_not_wait_for_another_startup() {
    use std::sync::atomic::{AtomicBool, Ordering};
    let ws = workspace("queued");
    let owner = Arc::new(LspSession::default());
    let gate = owner.run(|| lsp_creation_lock(&server_key(&ws.workspace_arg(), LANG)));
    let guard = gate.lock().unwrap();
    let flag = Arc::new(AtomicBool::new(false));
    thread::scope(|scope| {
        let (send, recv) = std::sync::mpsc::channel();
        let owner2 = Arc::clone(&owner);
        let flag2 = Arc::clone(&flag);
        let root = ws.workspace_arg();
        scope.spawn(move || {
            let error = owner2.run(|| {
                with_tool_cancellation(flag2, || {
                    ensure_running_server_handle(None, &root, LANG).err()
                })
            });
            let _ = send.send(error);
        });
        let started = Instant::now();
        while Arc::strong_count(&gate) == 1 && started.elapsed() < Duration::from_secs(1) {
            thread::sleep(Duration::from_millis(5));
        }
        let queued = Arc::strong_count(&gate) > 1;
        flag.store(true, Ordering::Release);
        let result = recv.recv_timeout(Duration::from_secs(1));
        owner.run(stop_all_servers);
        drop(guard);
        assert!(queued);
        assert_eq!(result.unwrap().as_deref(), Some("已取消"));
    });
}

#[test]
fn stale_rename_version_is_rejected_even_if_the_editor_text_was_restored() {
    let ws = workspace("rename");
    Arc::new(LspSession::default()).run(|| {
        start(&ws);
        let root = ws.workspace_arg();
        for path in [PATH, "usage.swift"] {
            fs::write(ws.file_path(path), "foo()").unwrap();
        }
        lsp_open_document_with_sink(
            None,
            root.clone(),
            LANG.into(),
            "usage.swift".into(),
            "foo()".into(),
            8,
            Some(0),
        )
        .unwrap();
        let error = crate::agent_runtime_lsp::dispatch(
            None,
            &root,
            "workspace_rename_symbol",
            &json!({"relativePath":PATH,"line":1,"column":1,"newName":"baz"}),
        )
        .unwrap_err();
        assert!(error.contains("版本"), "{error}");
        for path in [PATH, "usage.swift"] {
            assert_eq!(fs::read_to_string(ws.file_path(path)).unwrap(), "foo()");
        }
        stop_all_servers();
    });
}

#[test]
fn an_unavailable_formatter_cannot_commit_an_earlier_format() {
    let ws = workspace("format");
    Arc::new(LspSession::default()).run(|| {
        start(&ws);
        let root = ws.workspace_arg();
        for path in [PATH, "other.rs"] {
            fs::write(ws.file_path(path), "foo()").unwrap();
        }
        lsp_start_failure_record(&root, "rust");
        let result = crate::agent_runtime_lsp::dispatch(
            None,
            &root,
            "workspace_format_files",
            &json!({"relativePaths":[PATH,"other.rs"]}),
        );
        assert!(
            result.is_err(),
            "partial formatting should not succeed: {result:?}"
        );
        assert_eq!(fs::read_to_string(ws.file_path(PATH)).unwrap(), "foo()");
        stop_all_servers();
    });
}

#[test]
fn unresponsive_shutdown_is_bounded() {
    let ws = workspace("hung");
    Arc::new(LspSession::default()).run(|| {
        let handle = start(&ws);
        let started = Instant::now();
        assert!(lsp_stop_server_impl(&ws.workspace_arg(), LANG).unwrap());
        assert!(started.elapsed() < Duration::from_secs(3));
        assert!(handle.child.exited().unwrap());
    });
}
