//! The server's current text is identified by its LSP version. Temporary
//! readers may share matching text, but only close documents they opened.
use super::*;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy)]
pub(super) struct OpenDocument {
    pub(super) version: i32,
    pub(super) digest: [u8; 32],
    // None means the editor owns this document.
    pub(super) readers: Option<usize>,
}

pub(super) fn check_version(
    server: &ManagedLspServer,
    uri: &str,
    version: i32,
) -> Result<(), String> {
    if server.open_documents.get(uri).map(|doc| doc.version) != Some(version) {
        return Err("LSP 文档已更新或关闭，请重新读取".into());
    }
    Ok(())
}

/// Check both sides of the unlocked response wait. The user may continue
/// editing or close/reopen the path while an analyzer is producing results.
pub(super) fn request_message(
    handle: &SharedLspServer,
    method: &str,
    params: &Value,
    timeout: Duration,
    expected: Option<(&str, i32)>,
) -> Result<Value, String> {
    let (response, version) = {
        let mut server = lock_server(handle)?;
        let version = if let Some((uri, version)) = expected {
            check_version(&server, uri, version)?;
            expected
        } else {
            params
                .pointer("/textDocument/uri")
                .and_then(Value::as_str)
                .and_then(|uri| server.open_documents.get(uri).map(|doc| (uri, doc.version)))
        };
        (begin_request(&mut server, method, params)?, version)
    };
    let message = response.wait(method, timeout)?;
    session::check_tool_cancellation()?;
    if LspSession::stopped() {
        return Err("LSP server 已停止".into());
    }
    if let Some((uri, version)) = version {
        let server = lock_server(handle)?;
        check_version(&server, uri, version)?;
    }
    Ok(message)
}

pub(super) fn send_text(
    server: &mut ManagedLspServer,
    uri: &str,
    language_id: &str,
    content: &str,
    version: i32,
    temporary: bool,
) -> Result<i32, String> {
    // A closed path can be reopened while late diagnostics are still in
    // flight. Do not recycle versions during the server's lifetime.
    let version = version.max(server.document_version.checked_add(1).unwrap_or(1));
    let updating = server.open_documents.contains_key(uri);
    diagnostics::forget(server, uri);
    let sent = if updating {
        send_notification(
            server,
            "textDocument/didChange",
            json!({
                "textDocument": {"uri": uri, "version": version},
                "contentChanges": [{"text": content}]
            }),
        )
    } else {
        send_notification(
            server,
            "textDocument/didOpen",
            json!({"textDocument": {
                "uri":uri, "languageId":language_id, "version":version, "text":content,
            }}),
        )
    };
    if let Err(error) = sent {
        // A rejected change (for example an oversized message) must not
        // leave the analyzer serving the previous document to the caller.
        if updating {
            let _ = close_text(server, uri);
        }
        return Err(error);
    }
    server.document_version = version;
    server.open_documents.insert(
        uri.to_string(),
        OpenDocument {
            version,
            digest: Sha256::digest(content.as_bytes()).into(),
            readers: temporary.then_some(1),
        },
    );
    Ok(version)
}

pub(super) fn close_text(server: &mut ManagedLspServer, uri: &str) -> Result<bool, String> {
    diagnostics::forget(server, uri);
    if server.open_documents.remove(uri).is_none() {
        return Ok(false);
    }
    send_notification(
        server,
        "textDocument/didClose",
        json!({"textDocument":{"uri":uri}}),
    )
    .inspect_err(|_| server.child.stop())?;
    Ok(true)
}

pub fn lsp_open_document_with_sink(
    sink: Option<&dyn EventSink>,
    workspace_path: String,
    language_id: String,
    relative_path: String,
    content: String,
    version: i32,
    diag_wait_ms: Option<u64>,
) -> Result<LspResponse, String> {
    let workspace = live_workspace(&workspace_path, &language_id)?;
    let uri = file_uri_for(&workspace, &relative_path)?;
    let handle = match ensure_running_server_handle(sink, &workspace_path, &language_id) {
        Ok(handle) => handle,
        Err(err) => {
            require_active_language(&language_id)?;
            if content.len() > MAX_LSP_REQUEST_BYTES {
                lsp_fallback::close_document(&workspace_path, &language_id, &uri);
                return Err(format!("LSP 请求超过上限 {MAX_LSP_REQUEST_BYTES} bytes"));
            }
            let snapshot =
                lsp_fallback::open_document(&workspace_path, &language_id, &uri, &content, version)
                    .ok_or(err)?;
            return Ok(LspResponse {
                message: json!({
                    "opened": true,
                    "diagnostics": [],
                    "workspaceDiagnostics": [],
                    "server": fallback_status(&language_id, snapshot),
                }),
            });
        }
    };
    let (version, wait) = {
        let mut server = lock_server(&handle)?;
        lsp_fallback::close_document(&workspace_path, &language_id, &uri);
        let wait = if server.open_documents.contains_key(&uri) {
            diag_wait_ms.unwrap_or(0)
        } else {
            diag_wait_ms.unwrap_or(300)
        };
        let version = send_text(&mut server, &uri, &language_id, &content, version, false)?;
        (version, Duration::from_millis(wait))
    };
    let server = diagnostics::wait_for(&handle, &uri, Some(version), wait)?;
    let current: Vec<_> = server.diagnostics_by_uri.get(&uri).into_iter().collect();
    let workspace: Vec<_> = server.diagnostics_by_uri.values().collect();
    Ok(LspResponse {
        message: json!({
            "opened": true,
            "diagnostics": current,
            "workspaceDiagnostics": workspace,
            "server": server_status(&language_id, &server),
        }),
    })
}

pub async fn lsp_open_document(
    workspace_path: String,
    language_id: String,
    relative_path: String,
    content: String,
    version: i32,
    diag_wait_ms: Option<u64>,
) -> Result<LspResponse, String> {
    run_lsp_task(move || {
        lsp_open_document_with_sink(
            None,
            workspace_path,
            language_id,
            relative_path,
            content,
            version,
            diag_wait_ms,
        )
    })
    .await
}

pub(crate) fn lsp_close_document_impl(
    workspace_path: &str,
    language_id: &str,
    relative_path: &str,
) -> Result<bool, String> {
    if LspSession::stopped() {
        return Ok(false);
    }
    let workspace = live_workspace(workspace_path, language_id)?;
    let uri = file_uri_for(&workspace, relative_path)?;
    let fallback = lsp_fallback::close_document(workspace_path, language_id, &uri);
    let Some(handle) = lookup_server_handle(workspace_path, language_id) else {
        return fallback.ok_or_else(|| "LSP server 未启动".to_string());
    };
    let mut server = lock_server(&handle)?;
    if !server_is_running(&mut server)? {
        drop(server);
        discard_stale_server(workspace_path, language_id, &handle);
        return Ok(fallback.unwrap_or(false));
    }
    Ok(close_text(&mut server, &uri)? || fallback.unwrap_or(false))
}

pub async fn lsp_close_document(
    workspace_path: String,
    language_id: String,
    relative_path: String,
) -> Result<bool, String> {
    run_lsp_task(move || lsp_close_document_impl(&workspace_path, &language_id, &relative_path))
        .await
}
