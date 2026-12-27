//! Batch graph queries share one host call and borrow a specific document
//! version. Only successfully acquired, temporary documents are closed.
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDocumentInput {
    pub path: String,
    pub language_id: String,
    pub content: String,
}

pub use self::LspDocumentInput as LspBatchSymbolInput;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchSymbolOutput {
    pub path: String,
    /// Builtin outlines must not mask the graph's more accurate AST fallback.
    pub builtin: bool,
    pub result: Value,
    pub error: Option<String>,
}

pub async fn lsp_batch_symbols(
    workspace_path: String,
    files: Vec<LspBatchSymbolInput>,
) -> Result<Vec<LspBatchSymbolOutput>, String> {
    run_lsp_task(move || lsp_batch_symbols_impl(&workspace_path, &files)).await
}

pub(crate) fn lsp_batch_symbols_impl(
    workspace_path: &str,
    files: &[LspBatchSymbolInput],
) -> Result<Vec<LspBatchSymbolOutput>, String> {
    lsp_batch_symbols_with_limits(
        workspace_path,
        files,
        Instant::now() + LSP_BATCH_DEADLINE,
        LSP_BATCH_ITEM_TIMEOUT,
    )
}

pub(crate) fn lsp_batch_symbols_with_limits(
    workspace_path: &str,
    files: &[LspBatchSymbolInput],
    deadline: Instant,
    item_timeout: Duration,
) -> Result<Vec<LspBatchSymbolOutput>, String> {
    canonical_workspace(workspace_path)?;

    let mut by_language: HashMap<String, Vec<&LspBatchSymbolInput>> = HashMap::new();
    for file in files {
        by_language
            .entry(file.language_id.clone())
            .or_default()
            .push(file);
    }

    let mut outputs = Vec::with_capacity(files.len());
    for (_, group) in by_language {
        let mut consecutive_timeouts = 0usize;
        let mut circuit_open = false;
        let documents: Vec<_> = group
            .iter()
            .map(|file| {
                remaining_until(deadline, item_timeout)
                    .ok_or_else(|| "LSP 批处理超过时限，已降级".to_string())?;
                ScopedDocument::open(
                    None,
                    workspace_path,
                    &file.language_id,
                    &file.path,
                    &file.content,
                )
            })
            .collect();
        for (file, document) in group.into_iter().zip(documents) {
            let Some(timeout) = remaining_until(deadline, item_timeout) else {
                outputs.push(LspBatchSymbolOutput {
                    path: file.path.clone(),
                    builtin: false,
                    result: Value::Null,
                    error: Some("LSP 批处理超过时限，已降级".to_string()),
                });
                continue;
            };
            if circuit_open {
                outputs.push(LspBatchSymbolOutput {
                    path: file.path.clone(),
                    builtin: false,
                    result: Value::Null,
                    error: Some("LSP 连续超时，已熔断降级".to_string()),
                });
                continue;
            }
            let builtin = document.as_ref().is_ok_and(ScopedDocument::is_builtin);
            let response = document.and_then(|doc| {
                doc.request_timed(
                    "textDocument/documentSymbol",
                    &json!({"textDocument":{"uri":doc.uri}}),
                    timeout,
                )
            });
            match response {
                Ok(response) => {
                    consecutive_timeouts = 0;
                    outputs.push(LspBatchSymbolOutput {
                        path: file.path.clone(),
                        builtin,
                        result: response
                            .message
                            .get("result")
                            .cloned()
                            .unwrap_or(Value::Null),
                        error: None,
                    });
                }
                Err(err) => {
                    if is_lsp_timeout_error(&err) {
                        consecutive_timeouts += 1;
                        if consecutive_timeouts >= LSP_BATCH_MAX_CONSECUTIVE_TIMEOUTS {
                            circuit_open = true;
                        }
                    } else {
                        consecutive_timeouts = 0;
                    }
                    outputs.push(LspBatchSymbolOutput {
                        path: file.path.clone(),
                        builtin,
                        result: Value::Null,
                        error: Some(err),
                    });
                }
            }
        }
    }

    Ok(outputs)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchEnrichSymbol {
    pub name: String,
    pub line: usize,
    pub character: usize,
    pub kind: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchEnrichFile {
    pub path: String,
    pub language_id: String,
    pub content: String,
    pub symbols: Vec<LspBatchEnrichSymbol>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchEnrichReference {
    pub uri: String,
    pub line: usize,
    pub character: usize,
    pub from_symbol: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchEnrichInheritance {
    pub from_symbol: String,
    pub to_symbol: String,
    pub kind: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchEnrichFileOutput {
    pub path: String,
    /// A successful request can legitimately return no locations.
    pub available: bool,
    pub references: Vec<LspBatchEnrichReference>,
    pub inheritance: Vec<LspBatchEnrichInheritance>,
}

static LSP_EXTENDS_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
static LSP_IMPLEMENTS_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();

fn lsp_extends_pattern() -> &'static regex::Regex {
    LSP_EXTENDS_PATTERN.get_or_init(|| {
        regex::Regex::new(r"(?i-u)\bextends\s+(\w+)").expect("valid static extends regex")
    })
}

fn lsp_implements_pattern() -> &'static regex::Regex {
    LSP_IMPLEMENTS_PATTERN.get_or_init(|| {
        regex::Regex::new(r"(?i-u)\bimplements\s+([\w,\s]+)")
            .expect("valid static implements regex")
    })
}

pub async fn lsp_batch_enrich(
    workspace_path: String,
    files: Vec<LspBatchEnrichFile>,
) -> Result<Vec<LspBatchEnrichFileOutput>, String> {
    run_lsp_task(move || lsp_batch_enrich_impl(&workspace_path, &files)).await
}

pub(crate) fn lsp_batch_enrich_impl(
    workspace_path: &str,
    files: &[LspBatchEnrichFile],
) -> Result<Vec<LspBatchEnrichFileOutput>, String> {
    lsp_batch_enrich_with_limits(
        workspace_path,
        files,
        Instant::now() + LSP_BATCH_DEADLINE,
        LSP_BATCH_ITEM_TIMEOUT,
    )
}

pub(crate) fn lsp_batch_enrich_with_limits(
    workspace_path: &str,
    files: &[LspBatchEnrichFile],
    deadline: Instant,
    item_timeout: Duration,
) -> Result<Vec<LspBatchEnrichFileOutput>, String> {
    canonical_workspace(workspace_path)?;
    let mut outputs = Vec::with_capacity(files.len());
    let mut consecutive_timeouts = 0usize;
    let mut circuit_open = false;

    for file in files {
        let Some(_) = remaining_until(deadline, item_timeout) else {
            outputs.push(LspBatchEnrichFileOutput {
                path: file.path.clone(),
                available: false,
                references: Vec::new(),
                inheritance: Vec::new(),
            });
            continue;
        };
        if circuit_open {
            outputs.push(LspBatchEnrichFileOutput {
                path: file.path.clone(),
                available: false,
                references: Vec::new(),
                inheritance: Vec::new(),
            });
            continue;
        }

        let Ok(document) = ScopedDocument::open(
            None,
            workspace_path,
            &file.language_id,
            &file.path,
            &file.content,
        ) else {
            outputs.push(LspBatchEnrichFileOutput {
                path: file.path.clone(),
                available: false,
                references: Vec::new(),
                inheritance: Vec::new(),
            });
            continue;
        };
        let mut available = false;
        let uri = &document.uri;
        let mut references: Vec<LspBatchEnrichReference> = Vec::new();
        let mut inheritance: Vec<LspBatchEnrichInheritance> = Vec::new();
        for sym in &file.symbols {
            let Some(timeout) = remaining_until(deadline, item_timeout) else {
                circuit_open = true;
                break;
            };
            // 与旧实现一致：单个请求失败静默跳过（符号提取不到引用/继承不
            // 影响其余符号与整体图构建）。
            match document.request_timed(
                "textDocument/references",
                &json!({
                    "textDocument": { "uri": uri },
                    "position": { "line": sym.line, "character": sym.character },
                    "context": { "includeDeclaration": false },
                }),
                timeout,
            ) {
                Ok(response) => {
                    consecutive_timeouts = 0;
                    available |= !document.is_builtin();
                    let locations = crate::symbol_provider::parse_lsp_locations(&response.message);
                    for loc in locations {
                        references.push(LspBatchEnrichReference {
                            uri: loc.uri,
                            line: loc.line,
                            character: loc.character,
                            from_symbol: sym.name.clone(),
                        });
                    }
                }
                Err(err) if is_lsp_timeout_error(&err) => {
                    consecutive_timeouts += 1;
                    if consecutive_timeouts >= LSP_BATCH_MAX_CONSECUTIVE_TIMEOUTS {
                        circuit_open = true;
                        break;
                    }
                }
                Err(_) => {
                    consecutive_timeouts = 0;
                }
            }

            if circuit_open || remaining_until(deadline, item_timeout).is_none() {
                break;
            }

            if sym.kind == "class" || sym.kind == "interface" {
                let Some(timeout) = remaining_until(deadline, item_timeout) else {
                    circuit_open = true;
                    break;
                };
                match document.request_timed(
                    "textDocument/hover",
                    &json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": sym.line, "character": sym.character },
                    }),
                    timeout,
                ) {
                    Ok(response) => {
                        consecutive_timeouts = 0;
                        available |= !document.is_builtin();
                        let contents = response
                            .message
                            .get("result")
                            .and_then(|r| r.get("contents"))
                            .map(crate::symbol_provider::lsp_markdown_to_plain)
                            .unwrap_or_default();
                        if let Some(captures) = lsp_extends_pattern().captures(&contents) {
                            inheritance.push(LspBatchEnrichInheritance {
                                from_symbol: sym.name.clone(),
                                to_symbol: captures[1].to_string(),
                                kind: "extends".to_string(),
                            });
                        }
                        if let Some(captures) = lsp_implements_pattern().captures(&contents) {
                            for iface in captures[1]
                                .split(',')
                                .map(|s| s.trim())
                                .filter(|s| !s.is_empty())
                            {
                                inheritance.push(LspBatchEnrichInheritance {
                                    from_symbol: sym.name.clone(),
                                    to_symbol: iface.to_string(),
                                    kind: "implements".to_string(),
                                });
                            }
                        }
                    }
                    Err(err) if is_lsp_timeout_error(&err) => {
                        consecutive_timeouts += 1;
                        if consecutive_timeouts >= LSP_BATCH_MAX_CONSECUTIVE_TIMEOUTS {
                            circuit_open = true;
                            break;
                        }
                    }
                    Err(_) => {
                        consecutive_timeouts = 0;
                    }
                }
            }
        }

        outputs.push(LspBatchEnrichFileOutput {
            path: file.path.clone(),
            available,
            references,
            inheritance,
        });
    }

    Ok(outputs)
}
