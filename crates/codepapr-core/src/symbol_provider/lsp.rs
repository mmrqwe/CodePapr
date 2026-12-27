//! LSP-backed symbols and JSON-RPC result decoding.
use super::{
    HoverResult, ProviderCapability, SymbolLocation, SymbolProvider, SymbolSource,
    UnifiedSymbolDefinition,
};
use serde_json::{json, Value};
use std::path::Path;

pub(super) struct LspSymbolProvider {
    language_id: String,
    provider_name: String,
}

impl LspSymbolProvider {
    pub(super) fn new(language_id: &str) -> Self {
        Self {
            language_id: language_id.to_string(),
            provider_name: format!("lsp-{language_id}"),
        }
    }

    fn ensure_workspace(&self, path: &str) -> Result<(String, String), String> {
        let file = Path::new(path);
        // A parent workspace seen earlier must not shadow a nested package.
        if file.is_absolute() {
            for root in file.ancestors().skip(1) {
                if [".git", "package.json", "Cargo.toml"]
                    .iter()
                    .any(|marker| root.join(marker).exists())
                {
                    let relative = file
                        .strip_prefix(root)
                        .map_err(|_| format!("无法计算相对路径: {path}"))?;
                    return Ok((
                        root.to_string_lossy().into_owned(),
                        relative.to_string_lossy().into_owned(),
                    ));
                }
            }
        }
        Err(format!("无法确定 {path} 的工作区"))
    }

    fn request(
        &self,
        path: &str,
        content: &str,
        method: &str,
        params: Value,
    ) -> Result<Value, String> {
        let (workspace, relative) = self.ensure_workspace(path)?;
        let document = crate::lsp::ScopedDocument::open(
            None,
            &workspace,
            &self.language_id,
            &relative,
            content,
        )?;
        Ok(document.request(method, params)?.message)
    }
}

impl SymbolProvider for LspSymbolProvider {
    fn language_id(&self) -> &str {
        &self.language_id
    }

    fn provider_name(&self) -> &str {
        &self.provider_name
    }

    fn source(&self) -> SymbolSource {
        SymbolSource::Lsp
    }

    fn capability(&self) -> ProviderCapability {
        ProviderCapability::SYMBOLS
            | ProviderCapability::DEFINITION
            | ProviderCapability::HOVER
            | ProviderCapability::REFERENCES
            | ProviderCapability::DIAGNOSTICS
            | ProviderCapability::EDGE_ENRICH
    }

    fn extract_symbols(
        &self,
        path: &str,
        content: &str,
    ) -> Result<Vec<UnifiedSymbolDefinition>, String> {
        let response = self.request(path, content, "textDocument/documentSymbol", json!({}))?;
        Ok(flatten_lsp_symbols(&response, SymbolSource::Lsp))
    }

    fn hover(
        &self,
        path: &str,
        content: &str,
        line: usize,
        character: usize,
    ) -> Result<Option<HoverResult>, String> {
        let response = self.request(
            path,
            content,
            "textDocument/hover",
            json!({"position": {"line": line, "character": character}}),
        )?;
        let result = &response["result"];
        let contents = lsp_markdown_to_plain(&result["contents"]);
        if contents.is_empty() {
            return Ok(None);
        }
        let range = &result["range"];
        let start = &range["start"];
        let end = &range["end"];
        let columns = match (
            start["line"].as_u64(),
            end["line"].as_u64(),
            start["character"].as_u64(),
            end["character"].as_u64(),
        ) {
            (Some(a), Some(b), Some(c), Some(d)) if a == line as u64 && b == a && c <= d => {
                (c as usize, d as usize)
            }
            _ => (character, character.saturating_add(1)),
        };
        Ok(Some(HoverResult {
            contents,
            line,
            start_column: columns.0,
            end_column: columns.1,
        }))
    }

    fn definition(
        &self,
        path: &str,
        content: &str,
        line: usize,
        character: usize,
    ) -> Result<Vec<SymbolLocation>, String> {
        let result = self.request(
            path,
            content,
            "textDocument/definition",
            json!({"position":{"line":line,"character":character}}),
        )?;
        Ok(parse_lsp_locations(&result))
    }

    fn references(
        &self,
        path: &str,
        content: &str,
        line: usize,
        character: usize,
    ) -> Result<Vec<SymbolLocation>, String> {
        let result = self.request(
            path,
            content,
            "textDocument/references",
            json!({
                "position": { "line": line, "character": character },
                "context": { "includeDeclaration": false },
            }),
        )?;
        Ok(parse_lsp_locations(&result))
    }
}

fn flatten_lsp_symbols(message: &Value, source: SymbolSource) -> Vec<UnifiedSymbolDefinition> {
    let mut symbols = Vec::new();
    let mut pending = vec![(&message["result"], None)];
    while let Some((item, parent)) = pending.pop() {
        if let Some(items) = item.as_array() {
            pending.extend(items.iter().rev().map(|child| (child, parent)));
            continue;
        }
        let Some(name) = item["name"].as_str().filter(|name| !name.is_empty()) else {
            continue;
        };
        if let Some(children) = item.get("children") {
            pending.push((children, Some(name)));
        }
        let Some(range) = item
            .get("selectionRange")
            .or_else(|| item.get("range"))
            .or_else(|| item.pointer("/location/range"))
        else {
            continue;
        };
        let start = &range["start"];
        let end = &range["end"];
        let (Some(line), Some(column)) = (start["line"].as_u64(), start["character"].as_u64())
        else {
            continue;
        };
        let end_column = end["character"]
            .as_u64()
            .filter(|end_col| end["line"].as_u64() == Some(line) && *end_col >= column)
            .unwrap_or_else(|| column.saturating_add(name.encode_utf16().count() as u64));
        let detail = item["detail"].as_str().unwrap_or_default().to_owned();
        symbols.push(UnifiedSymbolDefinition {
            name: name.to_string(),
            kind: item["kind"].as_u64().unwrap_or(0),
            signature: detail.clone(),
            detail,
            line: line as usize,
            column: column as usize,
            end_column: end_column as usize,
            container_name: parent
                .or_else(|| item["containerName"].as_str())
                .map(str::to_owned),
            // LSP SymbolTag 1 means deprecated. It does not mark an export.
            exported: false,
            symbol_source: source,
        });
    }
    symbols
}

pub(crate) fn lsp_markdown_to_plain(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Object(_) => value["value"].as_str().unwrap_or_default().to_owned(),
        Value::Array(items) => items
            .iter()
            .map(lsp_markdown_to_plain)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
            .join("\n\n"),
        _ => String::new(),
    }
}

fn parse_lsp_location_item(item: &serde_json::Value) -> Option<SymbolLocation> {
    // Location: { uri, range }
    // LocationLink: { targetUri, targetRange, targetSelectionRange }
    // 初始化声明了 definition.linkSupport=true，tsserver / rust-analyzer
    // 会返回 LocationLink；只认 uri/range 会把合法定义结果丢掉。
    let uri = item
        .get("targetUri")
        .and_then(|v| v.as_str())
        .or_else(|| item.get("uri").and_then(|v| v.as_str()))?
        .to_string();
    let range = item
        .get("targetSelectionRange")
        .or_else(|| item.get("targetRange"))
        .or_else(|| item.get("range"))?;
    let line = range.get("start")?.get("line")?.as_u64()? as usize;
    let character = range.get("start")?.get("character")?.as_u64()? as usize;
    Some(SymbolLocation {
        uri,
        line,
        character,
    })
}

pub(crate) fn parse_lsp_locations(value: &Value) -> Vec<SymbolLocation> {
    match &value["result"] {
        Value::Array(items) => items.iter().filter_map(parse_lsp_location_item).collect(),
        item => parse_lsp_location_item(item).into_iter().collect(),
    }
}

#[cfg(test)]
mod lsp_location_parse_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn document_symbols_accept_hierarchical_and_flat_rpc_results() {
        let selection = json!({"start":{"line":2,"character":11},"end":{"line":2,"character":14}});
        let message = json!({"jsonrpc":"2.0","id":1,"result":[
            {"name":"Box","kind":5,"range":{"start":{"line":2,"character":0},"end":{"line":15,"character":1}},
             "selectionRange":selection, "tags":[1],
             "children":[{"name":"run","kind":6,"selectionRange":selection}]},
            {"name":"get","kind":6,"location":{"uri":"file:///app.ts","range":selection},"containerName":"Other"}
        ]});
        let symbols = flatten_lsp_symbols(&message, SymbolSource::Lsp);
        assert_eq!(symbols.len(), 3);
        for symbol in &symbols {
            assert_eq!((symbol.line, symbol.column, symbol.end_column), (2, 11, 14));
            assert!(!symbol.exported);
        }
        assert_eq!(symbols[1].container_name.as_deref(), Some("Box"));
        assert_eq!(symbols[2].container_name.as_deref(), Some("Other"));
    }

    #[test]
    fn marked_string_arrays_preserve_all_hover_text() {
        let value = json!([{"language":"ts","value":"function f()"}, "doc"]);
        assert_eq!(lsp_markdown_to_plain(&value), "function f()\n\ndoc");
    }

    #[test]
    fn nested_workspace_resolution_does_not_depend_on_request_order() {
        let ws = crate::test_helpers::TestWorkspace::new("lsp-nested");
        let nested = ws.file_path("packages/app");
        std::fs::create_dir_all(&nested).unwrap();
        std::fs::write(ws.file_path("package.json"), "{}").unwrap();
        std::fs::write(nested.join("package.json"), "{}").unwrap();
        let provider = LspSymbolProvider::new("typescript");
        provider
            .ensure_workspace(ws.file_path("root.ts").to_str().unwrap())
            .unwrap();
        let (root, path) = provider
            .ensure_workspace(nested.join("src.ts").to_str().unwrap())
            .unwrap();
        assert_eq!(Path::new(&root), nested);
        assert_eq!(path, "src.ts");
    }

    #[test]
    fn parse_lsp_locations_reads_plain_location() {
        let message = json!({
            "result": [{
                "uri": "file:///tmp/proj/src/a.ts",
                "range": {
                    "start": { "line": 3, "character": 8 },
                    "end": { "line": 3, "character": 11 }
                }
            }]
        });
        let locations = parse_lsp_locations(&message);
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].uri, "file:///tmp/proj/src/a.ts");
        assert_eq!(locations[0].line, 3);
        assert_eq!(locations[0].character, 8);
    }

    #[test]
    fn parse_lsp_locations_reads_location_link() {
        let message = json!({
            "result": [{
                "originSelectionRange": {
                    "start": { "line": 10, "character": 2 },
                    "end": { "line": 10, "character": 5 }
                },
                "targetUri": "file:///tmp/proj/src/def.ts",
                "targetRange": {
                    "start": { "line": 0, "character": 0 },
                    "end": { "line": 20, "character": 1 }
                },
                "targetSelectionRange": {
                    "start": { "line": 4, "character": 16 },
                    "end": { "line": 4, "character": 19 }
                }
            }]
        });
        let locations = parse_lsp_locations(&message);
        assert_eq!(locations.len(), 1);
        assert_eq!(locations[0].uri, "file:///tmp/proj/src/def.ts");
        assert_eq!(locations[0].line, 4);
        assert_eq!(locations[0].character, 16);
    }
}
