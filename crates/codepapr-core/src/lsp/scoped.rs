//! Graph and agent reads must not replace editor content. Bind each read
//! to one server and version, and keep fallback snapshots off the registry.
use super::documents::{close_text, send_text};
use super::*;
use sha2::{Digest, Sha256};

enum Source {
    Native(SharedLspServer, i32),
    Builtin(lsp_fallback::FallbackDocument),
}

pub(crate) struct ScopedDocument {
    pub(super) uri: String,
    language_id: String,
    source: Source,
}

/// A rename/code action can address other open files. Capture only
/// versions and content digests, never an extra copy of the file bodies.
pub(crate) struct EditDocuments {
    server: SharedLspServer,
    before: HashMap<String, documents::OpenDocument>,
}

impl EditDocuments {
    pub(crate) fn expected_digest(
        &self,
        uri: &str,
        path: &str,
        version: Option<i32>,
    ) -> Result<Option<[u8; 32]>, String> {
        let key = canonical_file_uri(uri).ok_or("语言服务返回了无效的文件地址")?;
        let initial = self.before.get(&key).copied();
        let current = lock_server(&self.server)?.open_documents.get(&key).copied();
        let mut expected = None;
        for document in [initial, current].into_iter().flatten() {
            if expected.is_some_and(|hash| hash != document.digest)
                || version.is_some_and(|v| v != document.version)
            {
                return Err(format!(
                    "文件 {path} 已与语言服务中的文档版本不一致，请刷新后重试"
                ));
            }
            expected = Some(document.digest);
        }
        Ok(expected)
    }

    pub(crate) fn verify(
        &self,
        uri: &str,
        path: &str,
        version: Option<i32>,
        disk: &str,
    ) -> Result<(), String> {
        if let Some(expected) = self.expected_digest(uri, path, version)? {
            let digest: [u8; 32] = Sha256::digest(disk.as_bytes()).into();
            if expected != digest {
                return Err(format!(
                    "文件 {path} 已与语言服务中的文档版本不一致，请刷新后重试"
                ));
            }
        }
        Ok(())
    }
}

impl ScopedDocument {
    pub(super) fn is_builtin(&self) -> bool {
        matches!(self.source, Source::Builtin(_))
    }

    pub(crate) fn open(
        sink: Option<&dyn EventSink>,
        workspace_path: &str,
        language_id: &str,
        relative_path: &str,
        content: &str,
    ) -> Result<Self, String> {
        let workspace = live_workspace(workspace_path, language_id)?;
        let uri = file_uri_for(&workspace, relative_path)?;
        let source = match ensure_running_server_handle(sink, workspace_path, language_id) {
            Ok(handle) => {
                let mut server = lock_server(&handle)?;
                let version = if let Some(document) = server.open_documents.get_mut(&uri) {
                    let digest: [u8; 32] = Sha256::digest(content.as_bytes()).into();
                    if document.digest != digest {
                        return Err(format!(
                            "LSP 已打开的文档内容与本次读取不一致: {relative_path}"
                        ));
                    }
                    if let Some(readers) = &mut document.readers {
                        *readers += 1;
                    }
                    document.version
                } else {
                    send_text(&mut server, &uri, language_id, content, 1, true)?
                };
                drop(server);
                Source::Native(handle, version)
            }
            Err(_) if lsp_fallback::supports_language(language_id) => {
                require_active_language(language_id)?;
                if content.len() > MAX_LSP_REQUEST_BYTES {
                    return Err(format!("LSP 文件过大: {relative_path}"));
                }
                Source::Builtin(lsp_fallback::FallbackDocument::new(content))
            }
            Err(err) => return Err(err),
        };
        Ok(Self {
            uri,
            language_id: language_id.to_string(),
            source,
        })
    }

    pub(crate) fn edit_documents(&self) -> Result<EditDocuments, String> {
        let Source::Native(handle, _) = &self.source else {
            return Err("内建符号解析器不提供代码编辑，请启用语言服务器".into());
        };
        Ok(EditDocuments {
            server: Arc::clone(handle),
            before: lock_server(handle)?.open_documents.clone(),
        })
    }

    pub(crate) fn request(&self, method: &str, mut params: Value) -> Result<LspResponse, String> {
        if method.starts_with("textDocument/") {
            params["textDocument"] = json!({"uri": self.uri});
        }
        self.request_timed(method, &params, LSP_REQUEST_TIMEOUT)
    }

    pub(super) fn request_timed(
        &self,
        method: &str,
        params: &Value,
        timeout: Duration,
    ) -> Result<LspResponse, String> {
        require_active_language(&self.language_id)?;
        let message = match &self.source {
            Source::Builtin(document) => {
                if !matches!(
                    method,
                    "textDocument/documentSymbol"
                        | "textDocument/definition"
                        | "textDocument/hover"
                ) {
                    return Err(format!("内建符号解析器不支持 {method}，请启用语言服务器"));
                }
                let result = document.request(&self.language_id, &self.uri, method, params)?;
                json!({ "result": result })
            }
            Source::Native(handle, version) => {
                let message = documents::request_message(
                    handle,
                    method,
                    params,
                    timeout,
                    Some((&self.uri, *version)),
                )?;
                requests::check_response(method, message)?
            }
        };
        Ok(LspResponse { message })
    }

    pub(crate) fn diagnostics(&self) -> Result<Value, String> {
        let Source::Native(handle, version) = &self.source else {
            return Err("内建符号解析器不提供诊断，请启用语言服务器".into());
        };
        let server =
            diagnostics::wait_for(handle, &self.uri, Some(*version), Duration::from_secs(2))?;
        server
            .diagnostics_by_uri
            .get(&self.uri)
            .and_then(|params| params.get("diagnostics"))
            .filter(|diagnostics| diagnostics.is_array())
            .cloned()
            .ok_or_else(|| "尚未收到语言服务器的文件诊断，请稍后重试".to_string())
    }
}

impl Drop for ScopedDocument {
    fn drop(&mut self) {
        let Source::Native(handle, version) = &self.source else {
            return;
        };
        let Ok(mut server) = lock_server(handle) else {
            return;
        };
        let Some(doc) = server.open_documents.get_mut(&self.uri) else {
            return;
        };
        if doc.version != *version {
            return;
        }
        if let Some(readers) = &mut doc.readers {
            *readers -= 1;
            if *readers == 0 {
                let _ = close_text(&mut server, &self.uri);
            }
        }
    }
}
