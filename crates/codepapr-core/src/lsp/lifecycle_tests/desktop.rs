use super::*;
use crate::agent_runtime_lsp::{request_document, workspace_diagnostics};
use sha2::{Digest, Sha256};

fn file(content: &str) -> LspDocumentInput {
    LspDocumentInput {
        path: PATH.into(),
        language_id: LANG.into(),
        content: content.into(),
    }
}

#[test]
fn scoped_queries_keep_existing_text_and_distinguish_empty_diagnostics() {
    let ws = workspace("desktop");
    Arc::new(LspSession::default()).run(|| {
        let handle = start(&ws);
        let root = ws.workspace_arg();
        let query = |text| request_document(None, &root, &file(text), SYMBOLS, json!({}));
        assert_eq!(query("disk").unwrap()["message"]["result"], "disk");
        assert_eq!(symbols(&ws), Value::Null);

        open(&ws, "editor", 9).unwrap();
        assert!(query("disk").is_err());
        assert_eq!(query("editor").unwrap()["message"]["result"], "editor");
        assert!(workspace_diagnostics(None, &root, Some(&file("disk")), 5).is_err());
        let uri = file_uri_for(&ws.path, PATH).unwrap();
        let publish = |diagnostics: Value| {
            push_lsp_message(
                &lock_server(&handle).unwrap().messages,
                json!({
                    "method":"textDocument/publishDiagnostics",
                    "params":{"uri":uri,"version":9,"diagnostics":diagnostics}
                }),
            );
        };
        publish(Value::Null);
        assert!(workspace_diagnostics(None, &root, Some(&file("editor")), 5).is_err());
        publish(json!([]));
        let result = workspace_diagnostics(None, &root, Some(&file("editor")), 5).unwrap();
        assert_eq!(result["diagnostics"], json!([]));
        assert_eq!(symbols(&ws), "editor");
        stop_all_servers();
    });
}

#[test]
fn desktop_checks_version_and_returns_only_the_open_edit_targets() {
    for role in ["rename", "rename-plain"] {
        let ws = workspace(role);
        Arc::new(LspSession::default()).run(|| {
            start(&ws);
            let root = ws.workspace_arg();
            let edit = |method| request_document(None, &root, &file("foo()"), method, json!({}));
            let other = |path: &str, version| {
                lsp_open_document_with_sink(
                    None,
                    root.clone(),
                    LANG.into(),
                    path.into(),
                    "foo()".into(),
                    version,
                    Some(0),
                )
                .unwrap();
            };
            other("usage.swift", 1);
            other("unrelated.swift", 1);
            let hash = hex::encode(Sha256::digest(b"foo()"));
            for method in ["textDocument/rename", "textDocument/codeAction"] {
                let reply = edit(method).unwrap();
                assert_eq!(
                    reply["expectedDigests"],
                    json!({(PATH):hash, "usage.swift":hash})
                );
                if method == "textDocument/codeAction" {
                    let list = &reply["message"]["result"];
                    assert!(list[0]["disabled"]["reason"].is_string());
                    assert!(list[1].get("disabled").is_none());
                }
            }
            // Same text, but an older versioned response cannot address this buffer.
            other("usage.swift", 2);
            for method in ["textDocument/rename", "textDocument/codeAction"] {
                let reply = edit(method);
                if role == "rename" {
                    assert!(reply.unwrap_err().contains("usage.swift"));
                } else {
                    assert_eq!(reply.unwrap()["expectedDigests"]["usage.swift"], hash);
                }
            }
            stop_all_servers();
        });
    }
}
