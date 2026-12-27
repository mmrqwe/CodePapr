//! Diagnostics arrive independently of requests. A wait may overlap an
//! editor update or a project switch, so never sleep under the state lock.
use super::*;

fn downgrade_pyright_diagnostics(mut params: Value) -> Value {
    let diagnostics = match params.get_mut("diagnostics") {
        Some(Value::Array(arr)) => arr,
        _ => return params,
    };
    for diag in diagnostics.iter_mut() {
        let code = diag.get("code").and_then(Value::as_str).unwrap_or("");
        let severity = diag.get("severity").and_then(|v| v.as_i64()).unwrap_or(1);
        let new_severity = match code {
            "reportMissingImports" | "reportMissingModuleSource" if severity <= 2 => 2,
            "reportUnknownMemberType"
            | "reportUnknownVariableType"
            | "reportUnknownArgumentType"
                if severity <= 2 =>
            {
                3
            }
            "reportGeneralTypeIssues" if severity <= 2 => 2,
            _ => severity,
        };
        if new_severity != severity {
            diag["severity"] = Value::Number(serde_json::Number::from(new_severity));
        }
    }
    params
}

pub(super) fn forget(server: &mut ManagedLspServer, uri: &str) {
    server.diagnostics_by_uri.remove(uri);
    crate::shared::lock(&server.messages).retain(|msg| {
        msg.get("method").and_then(Value::as_str) != Some("textDocument/publishDiagnostics")
            || msg.pointer("/params/uri").and_then(Value::as_str) != Some(uri)
    });
}

fn collect(server: &mut ManagedLspServer) {
    let messages = std::mem::take(&mut *crate::shared::lock(&server.messages));
    for mut message in messages {
        if message.get("method").and_then(Value::as_str) != Some("textDocument/publishDiagnostics")
        {
            continue;
        }
        let Some(params) = message.get_mut("params") else {
            continue;
        };
        let Some(uri) = params.get("uri").and_then(Value::as_str) else {
            continue;
        };
        // Older analyzers omit the optional version. When it is provided
        // only the exact currently open version can be trusted.
        if let Some(version) = params.get("version").and_then(Value::as_i64) {
            if server
                .open_documents
                .get(uri)
                .map(|doc| i64::from(doc.version))
                != Some(version)
            {
                continue;
            }
        }
        let uri = uri.to_string();
        let params = if server.server_family == "python" {
            downgrade_pyright_diagnostics(params.take())
        } else {
            params.take()
        };
        server.diagnostics_by_uri.insert(uri, params);
    }
}

pub(super) fn wait_for<'a>(
    handle: &'a SharedLspServer,
    uri: &str,
    version: Option<i32>,
    wait: Duration,
) -> Result<std::sync::MutexGuard<'a, ManagedLspServer>, String> {
    let started = Instant::now();
    loop {
        session::check_tool_cancellation()?;
        let mut server = lock_server(handle)?;
        if LspSession::stopped() || !server_is_running(&mut server)? {
            return Err(format!(
                "LSP 进程已退出，未能返回诊断{}",
                format_stderr_tail(&server.stderr_tail)
            ));
        }
        if let Some(version) = version {
            documents::check_version(&server, uri, version)?;
        }
        collect(&mut server);
        let remaining = wait.saturating_sub(started.elapsed());
        if server.diagnostics_by_uri.contains_key(uri) || remaining.is_zero() {
            return Ok(server);
        }
        drop(server);
        thread::sleep(remaining.min(Duration::from_millis(25)));
    }
}

/// This is a snapshot of active editor documents. Listing available
/// providers would also launch (or install) every unopened language.
pub(crate) fn workspace_diagnostics(
    workspace_path: &str,
) -> Result<HashMap<String, Value>, String> {
    canonical_workspace(workspace_path)?;
    let session = LspSession::current();
    let servers: Vec<_> = read(&session.servers)
        .iter()
        .filter_map(|(key, handle)| {
            let (root, _) = key.rsplit_once("::")?;
            (root == workspace_path).then(|| Arc::clone(handle))
        })
        .collect();
    let mut result = HashMap::new();
    for handle in servers {
        if LspSession::stopped() {
            return Err("LSP server 已停止".into());
        }
        let mut server = lock_server(&handle)?;
        if !server_is_running(&mut server)? {
            continue;
        }
        collect(&mut server);
        for (uri, doc) in &server.open_documents {
            if doc.readers.is_none() {
                if let Some(params) = server.diagnostics_by_uri.get(uri) {
                    result.insert(uri.clone(), params.clone());
                }
            }
        }
    }
    Ok(result)
}

fn lsp_get_diagnostics_impl(
    workspace_path: &str,
    language_id: &str,
    relative_path: Option<&str>,
) -> Result<LspDiagnosticsResponse, String> {
    let workspace = live_workspace(workspace_path, language_id)?;
    let handle = match ensure_running_server_handle(None, workspace_path, language_id) {
        Ok(handle) => handle,
        Err(_) if lsp_fallback::supports_language(language_id) => {
            require_active_language(language_id)?;
            return Ok(LspDiagnosticsResponse {
                diagnostics: HashMap::new(),
            });
        }
        Err(err) => return Err(err),
    };
    let (uri, wait) = match relative_path.filter(|path| !path.trim().is_empty()) {
        Some(path) => (file_uri_for(&workspace, path)?, Duration::from_secs(2)),
        None => (String::new(), Duration::from_millis(300)),
    };
    let version = lock_server(&handle)?
        .open_documents
        .get(&uri)
        .map(|doc| doc.version);
    let server = wait_for(&handle, &uri, version, wait)?;
    Ok(LspDiagnosticsResponse {
        diagnostics: server.diagnostics_by_uri.clone(),
    })
}

pub async fn lsp_get_diagnostics(
    workspace_path: String,
    language_id: String,
    relative_path: Option<String>,
) -> Result<LspDiagnosticsResponse, String> {
    run_lsp_task(move || {
        lsp_get_diagnostics_impl(&workspace_path, &language_id, relative_path.as_deref())
    })
    .await
}
