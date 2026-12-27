//! P2: host LSP / lsp_edit / diagnostics in Rust so they do not wait on WebView JS.
//! Graph / project-wide diagnostics stay UI-bridged (AST + multi-stage TS).

mod document_request;
mod edits;

pub use document_request::{request_document, workspace_diagnostics};

use crate::events::EventSink;
use crate::workspace_fs::{self, types::ReadFileResult};
use edits::EditBatch;
use serde_json::{json, Value};
use std::path::Path;

const SYMBOL_KINDS: &[&str] = &[
    "",
    "File",
    "Module",
    "Namespace",
    "Package",
    "Class",
    "Method",
    "Property",
    "Field",
    "Constructor",
    "Enum",
    "Interface",
    "Function",
    "Variable",
    "Constant",
    "String",
    "Number",
    "Boolean",
    "Array",
    "Object",
    "Key",
    "Null",
    "EnumMember",
    "Struct",
    "Event",
    "Operator",
    "TypeParameter",
];

pub fn lsp_language_from_path(path: &str) -> Option<&'static str> {
    let filename = path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let extension = if filename.contains('.') {
        filename.rsplit('.').next().unwrap_or("")
    } else {
        filename.as_str()
    };
    Some(match extension {
        "c" | "cc" | "cpp" | "cxx" | "h" | "hh" | "hpp" | "hxx" => "cpp",
        "cs" | "csx" => "csharp",
        "java" => "java",
        "ts" => "typescript",
        "tsx" => "typescriptreact",
        "js" | "mjs" | "cjs" => "javascript",
        "jsx" => "javascriptreact",
        "htm" | "html" | "shtml" => "html",
        "css" => "css",
        "scss" => "scss",
        "less" => "less",
        "json" => "json",
        "jsonc" => "jsonc",
        "yaml" | "yml" => "yaml",
        "py" | "pyi" | "pyw" => "python",
        "sh" | "bash" | "zsh" => "shellscript",
        "sql" => "sql",
        "md" | "mdx" => "markdown",
        "rs" => "rust",
        "go" => "go",
        "swift" => "swift",
        _ => return None,
    })
}

pub fn dispatch(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    name: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    dispatch_checked(sink, workspace_path, name, args, None, None, &|_| Ok(()))
}

pub(crate) fn dispatch_checked(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    name: &str,
    args: &Value,
    cancel: Option<&crate::agent_runtime_tools::HostedToolCancellation>,
    versions: Option<&crate::agent_runtime_tools::TurnFiles<'_>>,
    check_write: &dyn Fn(&str) -> Result<(), String>,
) -> Result<(Value, Vec<String>), String> {
    let batch = EditBatch::new(cancel, check_write).with_versions(versions);
    match name {
        "lsp" => dispatch_lsp_action(sink, workspace_path, args),
        "workspace_symbol_definition" => {
            navigation(sink, workspace_path, args, "textDocument/definition")
        }
        "workspace_symbol_references" => references(sink, workspace_path, args),
        "workspace_symbol_hover" => hover(sink, workspace_path, args),
        "workspace_document_symbol" => document_symbol(sink, workspace_path, args),
        "workspace_workspace_symbol" => workspace_symbol(sink, workspace_path, args),
        "workspace_implementation" => {
            navigation(sink, workspace_path, args, "textDocument/implementation")
        }
        "workspace_prepare_call_hierarchy" => prepare_call_hierarchy(sink, workspace_path, args),
        "workspace_incoming_calls" => call_hierarchy_calls(sink, workspace_path, args, true),
        "workspace_outgoing_calls" => call_hierarchy_calls(sink, workspace_path, args, false),
        "diagnostics" | "workspace_lsp_diagnostics" => diagnostics(sink, workspace_path, args),
        "lsp_edit" => dispatch_lsp_edit(sink, workspace_path, args, batch),
        "workspace_rename_symbol" => rename(sink, workspace_path, args, batch),
        "workspace_apply_code_action" => apply_code_action(sink, workspace_path, args, batch),
        "workspace_organize_imports" => apply_code_action(
            sink,
            workspace_path,
            &with_kind(args, "source.organizeImports"),
            batch,
        ),
        "workspace_fix_diagnostics" => {
            apply_code_action(sink, workspace_path, &with_kind(args, "quickfix"), batch)
        }
        "workspace_format_files" => format_files(sink, workspace_path, args, batch),
        other => Err(format!("sidecar 宿主未实现语言工具: {other}")),
    }
}

fn with_kind(args: &Value, kind: &str) -> Value {
    let mut obj = args.as_object().cloned().unwrap_or_default();
    obj.entry("kind".to_string())
        .or_insert_with(|| json!(kind));
    Value::Object(obj)
}

fn dispatch_lsp_action(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let action = arg_string(args, "action").ok_or_else(|| "action 必须是字符串".to_string())?;
    match action.as_str() {
        "goToDefinition" => navigation(sink, workspace_path, args, "textDocument/definition"),
        "findReferences" => references(sink, workspace_path, args),
        "hover" => hover(sink, workspace_path, args),
        "documentSymbol" => document_symbol(sink, workspace_path, args),
        "workspaceSymbol" => workspace_symbol(sink, workspace_path, args),
        "goToImplementation" => {
            navigation(sink, workspace_path, args, "textDocument/implementation")
        }
        "prepareCallHierarchy" => prepare_call_hierarchy(sink, workspace_path, args),
        "incomingCalls" => call_hierarchy_calls(sink, workspace_path, args, true),
        "outgoingCalls" => call_hierarchy_calls(sink, workspace_path, args, false),
        other => Err(format!("未知的 lsp action: {other}")),
    }
}

fn dispatch_lsp_edit(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    batch: EditBatch<'_>,
) -> Result<(Value, Vec<String>), String> {
    let action = arg_string(args, "action").ok_or_else(|| "action 必须是字符串".to_string())?;
    match action.as_str() {
        "rename" => rename(sink, workspace_path, args, batch),
        "code_action" => apply_code_action(sink, workspace_path, args, batch),
        "format" => format_files(sink, workspace_path, args, batch),
        other => Err(format!("未知的 lsp_edit action: {other}")),
    }
}

fn navigation(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    method: &str,
) -> Result<(Value, Vec<String>), String> {
    let result = lsp_position_request(sink, workspace_path, args, method, json!({}))?;
    let locations = normalize_locations(workspace_path, &result);
    Ok((
        json!({
            "available": true,
            "locations": locations,
            "source": "lsp",
            "confidence": "high",
        }),
        Vec::new(),
    ))
}

fn references(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let include = args
        .get("includeDeclaration")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let result = lsp_position_request(
        sink,
        workspace_path,
        args,
        "textDocument/references",
        json!({ "context": { "includeDeclaration": include } }),
    )?;
    let locations = normalize_locations(workspace_path, &result);
    Ok((
        json!({
            "available": true,
            "locations": locations,
            "source": "lsp",
            "confidence": "high",
        }),
        Vec::new(),
    ))
}

fn hover(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let result = lsp_position_request(sink, workspace_path, args, "textDocument/hover", json!({}))?;
    match hover_contents(&result) {
        Some(contents) => Ok((
            json!({
                "available": true,
                "contents": contents,
                "source": "lsp",
                "confidence": "high",
            }),
            Vec::new(),
        )),
        None => Ok((
            json!({
                "available": true,
                "message": "该位置没有 hover 信息。",
                "source": "lsp",
                "confidence": "high",
            }),
            Vec::new(),
        )),
    }
}

fn document_symbol(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let path = require_path(args)?;
    let result = lsp_position_request(
        sink,
        workspace_path,
        args,
        "textDocument/documentSymbol",
        json!({}),
    )?;
    let symbols = flatten_document_symbols(&path, &result);
    Ok((
        json!({
            "available": true,
            "symbols": symbols,
            "source": "lsp",
            "confidence": "high",
        }),
        Vec::new(),
    ))
}

fn workspace_symbol(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let query = arg_string(args, "query").unwrap_or_default();
    let result = lsp_request_opened(
        sink,
        workspace_path,
        args,
        "workspace/symbol",
        json!({ "query": query }),
    )?;
    let symbols = flatten_workspace_symbols(workspace_path, &result);
    Ok((
        json!({
            "available": true,
            "symbols": symbols,
            "source": "lsp",
            "confidence": "high",
        }),
        Vec::new(),
    ))
}

fn prepare_call_hierarchy(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let result = lsp_position_request(
        sink,
        workspace_path,
        args,
        "textDocument/prepareCallHierarchy",
        json!({}),
    )?;
    Ok((
        json!({
            "available": true,
            "items": flatten_call_items(workspace_path, &result),
            "source": "lsp",
            "confidence": "high",
        }),
        Vec::new(),
    ))
}

fn call_hierarchy_calls(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    incoming: bool,
) -> Result<(Value, Vec<String>), String> {
    let prepared = lsp_position_request(
        sink,
        workspace_path,
        args,
        "textDocument/prepareCallHierarchy",
        json!({}),
    )?;
    let items = match prepared {
        Value::Array(items) => items,
        other if !other.is_null() => vec![other],
        _ => Vec::new(),
    };
    let Some(item) = items.into_iter().next() else {
        return Ok((
            json!({
                "available": true,
                "calls": [],
                "message": "该位置没有可用的调用层级项。",
                "source": "lsp",
                "confidence": "high",
            }),
            Vec::new(),
        ));
    };
    let method = if incoming {
        "callHierarchy/incomingCalls"
    } else {
        "callHierarchy/outgoingCalls"
    };
    let result = lsp_request_opened(sink, workspace_path, args, method, json!({ "item": item }))?;
    let key = if incoming { "from" } else { "to" };
    Ok((
        json!({
            "available": true,
            "calls": flatten_call_calls(workspace_path, &result, key),
            "source": "lsp",
            "confidence": "high",
        }),
        Vec::new(),
    ))
}

fn diagnostics(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
) -> Result<(Value, Vec<String>), String> {
    let document = if let Some(path) = arg_string(args, "relativePath") {
        Some(crate::lsp::LspDocumentInput {
            language_id: language_id_for(&path, args)?,
            content: read_document(workspace_path, &path)?.content,
            path,
        })
    } else {
        None
    };
    let result = workspace_diagnostics(sink, workspace_path, document.as_ref(), 3)?;
    Ok((result, Vec::new()))
}

fn rename(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    mut batch: EditBatch<'_>,
) -> Result<(Value, Vec<String>), String> {
    let new_name = arg_string(args, "newName").ok_or_else(|| "newName 必须是字符串".to_string())?;
    let (edit, source) = edit_request(
        &mut batch,
        sink,
        workspace_path,
        args,
        "textDocument/rename",
        json!({ "newName": new_name }),
    )?;
    batch.apply(workspace_path, &edit, Some(&source))
}

fn apply_code_action(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    mut batch: EditBatch<'_>,
) -> Result<(Value, Vec<String>), String> {
    let position = lsp_position(args);
    let mut context = json!({ "diagnostics": [] });
    if let Some(kind) = arg_string(args, "kind") {
        context["only"] = json!([kind]);
    }
    let (actions, source) = edit_request(
        &mut batch,
        sink,
        workspace_path,
        args,
        "textDocument/codeAction",
        json!({
            "range": { "start": position, "end": position },
            "context": context,
        }),
    )?;
    let list = match actions {
        Value::Array(items) => items,
        other if !other.is_null() => vec![other],
        _ => Vec::new(),
    };
    let desired_title = arg_string(args, "title").map(|s| s.to_ascii_lowercase());
    let desired_kind = arg_string(args, "kind").map(|s| s.to_ascii_lowercase());
    let preferred_only = args.get("preferredOnly").and_then(Value::as_bool).unwrap_or(false);
    let chosen = list.into_iter().find(|action| {
        let edit = action.get("edit");
        if edit.is_none() || edit == Some(&Value::Null) {
            return false;
        }
        if preferred_only && action.get("isPreferred") != Some(&Value::Bool(true)) {
            return false;
        }
        if let Some(title) = &desired_title {
            let actual = action
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if !actual.contains(title.as_str()) {
                return false;
            }
        }
        if let Some(kind) = &desired_kind {
            let actual = action
                .get("kind")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            if !actual.starts_with(kind.as_str()) {
                return false;
            }
        }
        true
    });
    let Some(action) = chosen else {
        return Ok((
            json!({
                "available": true,
                "ok": false,
                "changedFiles": [],
                "appliedEdits": 0,
                "message": "没有可应用的 code action。",
            }),
            Vec::new(),
        ));
    };
    let edit = action.get("edit").cloned().unwrap_or(Value::Null);
    batch.apply(workspace_path, &edit, Some(&source))
}

fn format_files(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    mut batch: EditBatch<'_>,
) -> Result<(Value, Vec<String>), String> {
    let mut paths = arg_string_array(args, "relativePaths");
    paths.extend(arg_string_array(args, "filePaths"));
    if paths.is_empty() {
        if let Some(path) = arg_string(args, "relativePath") {
            paths.push(path);
        }
    }
    if paths.is_empty() {
        return Err("relativePaths 必须是非空字符串数组".to_string());
    }
    let tab_size = args.get("tabSize").and_then(Value::as_u64).unwrap_or(2);
    let insert_spaces = args
        .get("insertSpaces")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let mut seen = std::collections::HashSet::new();
    for path in paths {
        if !seen.insert(path.clone()) {
            continue;
        }
        let mut file_args = args.as_object().cloned().unwrap_or_default();
        file_args.insert("relativePath".to_string(), json!(path));
        let (edits, source) = edit_request(
            &mut batch,
            sink,
            workspace_path,
            &Value::Object(file_args),
            "textDocument/formatting",
            json!({
                "options": { "tabSize": tab_size, "insertSpaces": insert_spaces }
            }),
        )?;
        if edits.is_null() {
            continue;
        }
        let uri = file_uri(workspace_path, &path);

        batch.prepare(
            workspace_path,
            &json!({ "changes": { (uri): edits } }),
            Some(&source),
        )?;
    }
    let (mut response, changed) = batch.commit(workspace_path)?;
    response["message"] = Value::String(if changed.is_empty() {
        "没有需要格式化的改动。".to_string()
    } else {
        format!("已格式化 {} 个文件。", changed.len())
    });
    Ok((response, changed))
}

fn position_params(args: &Value, mut params: Value) -> Value {
    if let Some(obj) = params.as_object_mut() {
        obj.entry("position".to_string())
            .or_insert_with(|| lsp_position(args));
    }
    params
}

fn edit_request(
    batch: &mut EditBatch<'_>,
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    method: &str,
    extra: Value,
) -> Result<(Value, ReadFileResult), String> {
    let path = require_path(args)?;
    batch.check_path(&path)?;
    let params = position_params(args, extra);
    let source = read_document(workspace_path, &path)?;
    batch.check_version(&path, &source)?;
    let language_id = language_id_for(&path, args)?;
    let document = crate::lsp::ScopedDocument::open(
        sink, workspace_path, &language_id, &path, &source.content,
    )?;
    // Formatting is restricted to its single, already verified source.
    if method != "textDocument/formatting" {
        batch.documents = Some(document.edit_documents()?);
    }
    let response = request_value(&document, method, params)?;
    Ok((response, source))
}

fn lsp_position_request(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    method: &str,
    extra: Value,
) -> Result<Value, String> {
    let params = position_params(args, extra);
    lsp_request_opened(sink, workspace_path, args, method, params)
}

fn lsp_request_opened(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    args: &Value,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let path = require_path(args)?;
    let source = read_document(workspace_path, &path)?;
    let language_id = language_id_for(&path, args)?;
    let document = crate::lsp::ScopedDocument::open(
        sink, workspace_path, &language_id, &path, &source.content,
    )?;
    request_value(&document, method, params)
}

fn request_value(
    document: &crate::lsp::ScopedDocument,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    let mut response = document.request(method, params)?;
    Ok(response
        .message
        .get_mut("result")
        .map(Value::take)
        .unwrap_or(Value::Null))
}

fn read_document(workspace_path: &str, path: &str) -> Result<ReadFileResult, String> {
    let source = workspace_fs::read::read_text_file_impl(
        workspace_path.to_string(),
        path.to_string(),
        Some(1_000_000),
        None,
        None,
        None,
        None,
    )?;
    if source.truncated_by_bytes || source.truncated_by_range {
        return Err(format!("文件 {path} 读取不完整，无法发送到语言服务"));
    }
    Ok(source)
}

fn lsp_position(args: &Value) -> Value {
    let line = args
        .get("line")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .saturating_sub(1);
    let column = args
        .get("column")
        .and_then(Value::as_u64)
        .unwrap_or(1)
        .saturating_sub(1);
    json!({ "line": line, "character": column })
}

fn language_id_for(path: &str, args: &Value) -> Result<String, String> {
    if let Some(id) = arg_string(args, "languageId") {
        return Ok(id);
    }
    lsp_language_from_path(path)
        .map(str::to_string)
        .ok_or_else(|| {
            let extension = path
                .rsplit(['/', '\\'])
                .next()
                .and_then(|name| name.rsplit_once('.'))
                .map(|(_, ext)| format!("扩展名 `.{ext}` 的文件"))
                .unwrap_or_else(|| "该路径（无文件扩展名）".to_string());
            format!(
                "{extension}没有对应的语言服务，LSP 导航/格式化/诊断不可用（支持：ts/tsx、js/jsx、rs、py、go、java、c/cpp、cs、html、css/scss/less、json、yaml、md、sh、sql、swift）。读取内容请改用 read 工具。"
            )
        })
}

fn json_type_name(value: &Value) -> &'static str {
    match value {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

fn require_path(args: &Value) -> Result<String, String> {
    for key in ["relativePath", "path"] {
        match args.get(key) {
            None | Some(Value::Null) => continue,
            Some(Value::String(value)) if value.trim().is_empty() => {
                return Err(format!(
                    "{key} 不能为空字符串，请传入文件的相对路径，如 \"src/main.ts\""
                ));
            }
            Some(Value::String(value)) => return Ok(value.trim().to_string()),
            Some(value) => {
                return Err(format!(
                    "{key} 必须是非空字符串（实际类型: {}），请传入文件的相对路径，如 \"src/main.ts\"",
                    json_type_name(value)
                ));
            }
        }
    }
    Err("缺少 relativePath 参数：需要文件的相对路径，如 \"src/main.ts\"".to_string())
}

fn arg_string(args: &Value, key: &str) -> Option<String> {
    args.get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

fn arg_string_array(args: &Value, key: &str) -> Vec<String> {
    args.get(key)
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn file_uri(workspace_path: &str, relative: &str) -> String {
    crate::lsp::file_uri_for(Path::new(workspace_path), relative)
        .unwrap_or_else(|_| crate::lsp::path_to_file_uri(&format!("{workspace_path}/{relative}")))
}

fn relative_from_uri(workspace_path: &str, uri: &str) -> Option<String> {
    let uri = url::Url::parse(uri).ok()?;
    if uri.scheme() != "file" || uri.query().is_some() || uri.fragment().is_some() {
        return None;
    }
    let target = uri.to_file_path().ok()?;
    let root = url::Url::parse(&crate::lsp::path_to_file_uri(workspace_path))
        .ok()?
        .to_file_path()
        .ok()?;
    if !crate::shared::path_is_same_or_child(&target, &root) {
        return None;
    }
    let relative: std::path::PathBuf = target
        .components()
        .skip(root.components().count())
        .collect();
    // The workspace tools use slash-separated paths. A literal Unix
    // backslash must never redirect an edit to an unrelated nested file.
    #[cfg(unix)]
    if relative.to_str()?.contains('\\') {
        return None;
    }
    let path = relative.to_str()?.replace('\\', "/");
    // A server supplies literal names. Do not reinterpret "#L3" or ":23" as a different file.
    if path.is_empty() || crate::shared::parse_workspace_path_input(Some(&path)).path != path {
        return None;
    }
    crate::lsp::normalize_relative_path(&path).ok()?;
    Some(path)
}

fn symbol_kind_name(kind: Option<&Value>) -> &'static str {
    let n = kind.and_then(Value::as_u64).unwrap_or(0) as usize;
    SYMBOL_KINDS.get(n).copied().unwrap_or("Unknown")
}

fn loc_from_range(workspace_path: &str, uri: Option<&str>, range: Option<&Value>) -> Option<Value> {
    let relative = relative_from_uri(workspace_path, uri?)?;
    let start = range?.get("start")?;
    let end = range.and_then(|r| r.get("end")).unwrap_or(start);
    Some(json!({
        "relativePath": relative,
        "line": start.get("line").and_then(Value::as_u64).unwrap_or(0) + 1,
        "column": start.get("character").and_then(Value::as_u64).unwrap_or(0) + 1,
        "endLine": end.get("line").and_then(Value::as_u64).unwrap_or(0) + 1,
        "endColumn": end.get("character").and_then(Value::as_u64).unwrap_or(0) + 1,
    }))
}

fn normalize_locations(workspace_path: &str, result: &Value) -> Vec<Value> {
    let entries = result
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_else(|| std::slice::from_ref(result));
    let mut locations = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for entry in entries {
        let uri = entry
            .get("targetUri")
            .and_then(Value::as_str)
            .or_else(|| entry.get("uri").and_then(Value::as_str));
        let range = entry
            .get("targetSelectionRange")
            .or_else(|| entry.get("targetRange"))
            .or_else(|| entry.get("range"));
        if let Some(loc) = loc_from_range(workspace_path, uri, range) {
            let key = loc.to_string();
            if seen.insert(key) {
                locations.push(loc);
                if locations.len() == 100 {
                    break;
                }
            }
        }
    }
    locations
}

fn hover_contents(result: &Value) -> Option<String> {
    let contents = result.get("contents")?;
    if let Some(text) = contents.as_str() {
        return Some(text.to_string());
    }
    if let Some(items) = contents.as_array() {
        let joined = items
            .iter()
            .filter_map(marked_string)
            .collect::<Vec<_>>()
            .join("\n\n");
        return if joined.is_empty() { None } else { Some(joined) };
    }
    marked_string(contents)
}

fn marked_string(value: &Value) -> Option<String> {
    value
        .as_str()
        .map(str::to_string)
        .or_else(|| value.get("value").and_then(Value::as_str).map(str::to_string))
}

fn flatten_document_symbols(relative_path: &str, result: &Value) -> Vec<Value> {
    let mut symbols = Vec::new();
    fn walk(
        items: &[Value],
        relative_path: &str,
        container: Option<&str>,
        symbols: &mut Vec<Value>,
    ) {
        for entry in items {
            if symbols.len() >= 500 {
                return;
            }
            let name = entry.get("name").and_then(Value::as_str).unwrap_or("");
            let range = entry
                .get("selectionRange")
                .or_else(|| entry.get("range"))
                .or_else(|| entry.pointer("/location/range"));
            let start = range.and_then(|r| r.get("start"));
            symbols.push(json!({
                "name": name,
                "kind": symbol_kind_name(entry.get("kind")),
                "relativePath": relative_path,
                "line": start.and_then(|s| s.get("line")).and_then(Value::as_u64).unwrap_or(0) + 1,
                "column": start.and_then(|s| s.get("character")).and_then(Value::as_u64).unwrap_or(0) + 1,
                "containerName": container.or_else(|| entry.get("containerName").and_then(Value::as_str)),
            }));
            if let Some(children) = entry.get("children").and_then(Value::as_array) {
                walk(children, relative_path, Some(name), symbols);
            }
        }
    }
    if let Value::Array(items) = result {
        walk(items, relative_path, None, &mut symbols);
    }
    symbols
}

fn flatten_workspace_symbols(workspace_path: &str, result: &Value) -> Vec<Value> {
    let mut symbols = Vec::new();
    let items = match result {
        Value::Array(items) => items,
        _ => return symbols,
    };
    for entry in items.iter().take(200) {
        let uri = entry
            .pointer("/location/uri")
            .and_then(Value::as_str)
            .or_else(|| entry.get("uri").and_then(Value::as_str));
        let range = entry
            .pointer("/location/range")
            .or_else(|| entry.get("selectionRange"))
            .or_else(|| entry.get("range"));
        let Some(loc) = loc_from_range(workspace_path, uri, range) else {
            continue;
        };
        symbols.push(json!({
            "name": entry.get("name").and_then(Value::as_str).unwrap_or(""),
            "kind": symbol_kind_name(entry.get("kind")),
            "relativePath": loc.get("relativePath"),
            "line": loc.get("line"),
            "column": loc.get("column"),
            "containerName": entry.get("containerName"),
        }));
    }
    symbols
}

fn flatten_call_items(workspace_path: &str, result: &Value) -> Vec<Value> {
    let items = match result {
        Value::Array(items) => items,
        _ => return Vec::new(),
    };
    items
        .iter()
        .filter_map(|entry| {
            let uri = entry.get("uri").and_then(Value::as_str);
            let range = entry
                .get("selectionRange")
                .or_else(|| entry.get("range"));
            let loc = loc_from_range(workspace_path, uri, range)?;
            Some(json!({
                "name": entry.get("name").and_then(Value::as_str).unwrap_or(""),
                "kind": symbol_kind_name(entry.get("kind")),
                "relativePath": loc.get("relativePath"),
                "line": loc.get("line"),
                "column": loc.get("column"),
            }))
        })
        .collect()
}

fn flatten_call_calls(workspace_path: &str, result: &Value, key: &str) -> Vec<Value> {
    let items = match result {
        Value::Array(items) => items,
        _ => return Vec::new(),
    };
    items
        .iter()
        .take(100)
        .filter_map(|entry| {
            let item = entry.get(key)?;
            let uri = item.get("uri").and_then(Value::as_str);
            let range = item.get("selectionRange").or_else(|| item.get("range"));
            let loc = loc_from_range(workspace_path, uri, range)?;
            Some(json!({
                "name": item.get("name").and_then(Value::as_str).unwrap_or(""),
                "relativePath": loc.get("relativePath"),
                "line": loc.get("line"),
                "column": loc.get("column"),
            }))
        })
        .collect()
}

#[cfg(test)]
mod edit_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsp_language_maps_ts_and_tsx() {
        assert_eq!(lsp_language_from_path("src/a.ts"), Some("typescript"));
        assert_eq!(lsp_language_from_path("src/a.tsx"), Some("typescriptreact"));
        assert_eq!(lsp_language_from_path("src/a.py"), Some("python"));
        assert_eq!(lsp_language_from_path("README.md"), Some("markdown"));
        assert_eq!(lsp_language_from_path("notes.txt"), None);
    }

    #[test]
    fn utf16_offset_handles_ascii() {
        let edit = json!({
            "range":{"start":{"line":1,"character":1},"end":{"line":1,"character":2}},
            "newText":"!"
        });
        assert_eq!(edits::apply_text_edits("ab\ncd", &[edit]).unwrap().0, "ab\nc!");
    }

    #[test]
    fn require_path_rejects_missing_with_clear_hint() {
        let err = require_path(&json!({ "action": "hover" })).unwrap_err();
        assert!(err.contains("缺少 relativePath"), "{err}");
    }

    #[test]
    fn require_path_reports_actual_type_for_broken_shape() {
        let err = require_path(&json!({ "relativePath": 7 })).unwrap_err();
        assert!(err.contains("number"), "{err}");
        assert!(err.contains("src/main.ts"), "{err}");
    }

    #[test]
    fn require_path_falls_back_to_path_key() {
        assert_eq!(
            require_path(&json!({ "path": " a/b.ts " })).unwrap(),
            "a/b.ts"
        );
    }

    #[test]
    fn language_id_for_unsupported_extension_gives_friendly_message() {
        let err = language_id_for("notes.txt", &json!({})).unwrap_err();
        assert!(err.contains(".txt"), "{err}");
        assert!(err.contains("语言服务"), "{err}");
        assert!(!err.contains("languageId"), "{err}");
        let explicit =
            language_id_for("notes.txt", &json!({ "languageId": "plaintext" })).unwrap();
        assert_eq!(explicit, "plaintext");
    }
}
