//! One-shot desktop queries use the same document leases and edit checks as
//! the native agent. Authorization and the eventual writes stay with the caller.
use super::{edits::visit_changes, relative_from_uri};
use crate::events::EventSink;
use crate::lsp::{EditDocuments, LspDocumentInput, ScopedDocument};
use serde_json::{json, Value};
use std::collections::BTreeMap;

fn open(
    sink: Option<&dyn EventSink>,
    workspace: &str,
    input: &LspDocumentInput,
) -> Result<ScopedDocument, String> {
    ScopedDocument::open(
        sink,
        workspace,
        &input.language_id,
        &input.path,
        &input.content,
    )
}

// Return only the versions of actual edit targets. The UI compares them with
// the complete, authorized reads it already needs before any file is written.
fn digests(
    workspace: &str,
    documents: &EditDocuments,
    edit: &mut Value,
) -> Result<BTreeMap<String, String>, String> {
    let mut expected = BTreeMap::new();
    visit_changes(edit, |uri, version, edits| {
        if edits
            .as_array()
            .ok_or("语言服务文件改动必须是数组")?
            .is_empty()
        {
            return Ok(());
        }
        let path = relative_from_uri(workspace, uri).ok_or("无效或不在当前工作区的文件地址")?;
        if let Some(hash) = documents.expected_digest(uri, &path, version)? {
            expected.insert(path, hex::encode(hash));
        }
        Ok(())
    })?;
    // The versioned form takes precedence even if its array is empty.
    if !edit["documentChanges"].is_null() {
        if let Some(map) = edit.as_object_mut() {
            map.remove("changes");
        }
    }
    Ok(expected)
}

pub fn request_document(
    sink: Option<&dyn EventSink>,
    workspace: &str,
    input: &LspDocumentInput,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    if !params.is_object() {
        return Err("LSP 请求参数必须是对象".into());
    }
    let document = open(sink, workspace, input)?;
    let targets = matches!(method, "textDocument/rename" | "textDocument/codeAction")
        .then(|| document.edit_documents())
        .transpose()?;
    let mut message = document.request(method, params)?.message;
    let mut expected = BTreeMap::new();
    if let Some(targets) = targets {
        if method == "textDocument/rename" {
            expected = digests(workspace, &targets, &mut message["result"])?;
        } else if let Some(actions) = message["result"].as_array_mut() {
            // One unsupported action (e.g. a file move) must not block a separate
            // text-only action. Never let the UI select an unchecked candidate.
            let mut available = false;
            let mut rejected = None;
            for action in actions {
                if action["disabled"].is_object() || action["command"].is_object() {
                    continue;
                }
                let Some(edit) = action.get_mut("edit").filter(|edit| !edit.is_null()) else {
                    continue;
                };
                match digests(workspace, &targets, edit) {
                    Ok(digests) => {
                        available = true;
                        expected.extend(digests);
                    }
                    Err(reason) => {
                        action["disabled"] = json!({ "reason": reason });
                        rejected = Some(reason);
                    }
                }
            }
            if let Some(reason) = rejected.filter(|_| !available) {
                return Err(reason);
            }
        }
    }
    Ok(json!({ "message": message, "expectedDigests": expected }))
}

pub fn workspace_diagnostics(
    sink: Option<&dyn EventSink>,
    workspace: &str,
    document: Option<&LspDocumentInput>,
    top_limit: usize,
) -> Result<Value, String> {
    if let Some(input) = document {
        let diagnostics = open(sink, workspace, input)?.diagnostics()?;
        let entries = diagnostics.as_array().ok_or("语言服务器返回了无效诊断")?;
        return Ok(json!({
            "relativePath": input.path,
            "totalCount": entries.len(),
            "diagnostics": entries,
        }));
    }

    let mut files = BTreeMap::new();
    let mut total = 0usize;
    for (uri, payload) in crate::lsp::workspace_diagnostics(workspace)? {
        let Some(diags) = payload.get("diagnostics").and_then(Value::as_array) else {
            continue;
        };
        if diags.is_empty() {
            continue;
        }
        let Some(file) = relative_from_uri(workspace, &uri) else {
            continue;
        };
        let top: Vec<&str> = diags
            .iter()
            .take(top_limit)
            .filter_map(|d| d.get("message").and_then(Value::as_str))
            .collect();
        total += diags.len();
        let row = json!({ "file": file, "count": diags.len(), "topIssues": top });
        files.insert(file, row);
    }
    Ok(json!({
        "totalFiles": files.len(),
        "totalIssues": total,
        "files": files.into_values().collect::<Vec<_>>(),
    }))
}
