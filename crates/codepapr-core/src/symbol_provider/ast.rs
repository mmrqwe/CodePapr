//! Tree-sitter traversal shared by symbol resolution and the file outline.
use super::{
    identifier_at_position, line_start_offsets, nearest_symbol, AstLanguageConfig, FileSymbolInfo,
    HoverResult, ProviderCapability, SymbolLocation, SymbolProvider, SymbolSource,
    SyntaxCheckResult, SyntaxErrorInfo, UnifiedSymbolDefinition,
};
use tree_sitter::{Node, Parser};

mod declarations;
mod names;

/// 统计语法错误节点数（ERROR / MISSING），并收集前 `limit` 个错误位置（迭代遍历，避免大文件栈溢出）。
fn collect_syntax_errors(
    node: Node<'_>,
    content: &str,
    errors: &mut Vec<SyntaxErrorInfo>,
    limit: usize,
) -> usize {
    let mut count = 0;
    let mut stack = vec![node];
    while let Some(n) = stack.pop() {
        if n.is_error() || n.is_missing() {
            count += 1;
            if errors.len() < limit {
                let pos = n.start_position();
                errors.push(SyntaxErrorInfo {
                    line: pos.row + 1,
                    column: Utf16Columns::default().at(content, n) + 1,
                    kind: if n.is_missing() { "missing" } else { "error" }.to_string(),
                });
            }
        }
        let mut cursor = n.walk();
        stack.extend(n.children(&mut cursor).filter(|child| child.has_error()));
    }
    count
}

pub(super) struct AstSymbolProvider {
    config: AstLanguageConfig,
    provider_name: String,
}

impl AstSymbolProvider {
    pub(super) fn new(config: AstLanguageConfig) -> Self {
        let provider_name = format!("ast-{}", config.language_id);
        AstSymbolProvider {
            config,
            provider_name,
        }
    }

    fn parse_and_extract(&self, content: &str) -> Result<Vec<UnifiedSymbolDefinition>, String> {
        let mut columns = Utf16Columns::default();
        let mut symbols = Vec::new();
        let parsed = self.walk_symbols(content, |item| {
            let name = item.name;
            let column = columns.at(content, item.name_node);
            let exported = declarations::exported(
                self.language_id(),
                item.node,
                name,
                item.container,
                &item.signature,
            );
            symbols.push(UnifiedSymbolDefinition {
                name: name.to_owned(),
                kind: item.kind,
                signature: item.signature,
                detail: item.node.kind().to_owned(),
                line: item.name_node.start_position().row,
                column,
                end_column: column + name.encode_utf16().count(),
                container_name: item.container.map(str::to_owned),
                exported,
                symbol_source: SymbolSource::Ast,
            });
        });
        if !parsed && symbols.is_empty() {
            return Err(format!("{} 无法解析文档", self.provider_name()));
        }
        symbols.sort_by_key(|s| (s.line, s.column));
        Ok(symbols)
    }

    fn extract_file_symbols_inner(&self, content: &str) -> Vec<FileSymbolInfo> {
        let mut symbols = Vec::new();
        self.walk_symbols(content, |item| {
            symbols.push(FileSymbolInfo {
                name: item.name.to_owned(),
                kind: item.node.kind().to_owned(),
                line: item.node.start_position().row + 1,
                end_line: item.node.end_position().row + 1,
                signature: item.signature,
                container_name: item.container.map(str::to_owned),
            });
        });
        symbols.sort_by_key(|s| s.line);
        symbols
    }

    fn walk_symbols(&self, content: &str, mut emit: impl FnMut(AstItem<'_, '_>)) -> bool {
        let mut parser = Parser::new();
        if parser.set_language(&(self.config.language_fn)()).is_err() {
            return false;
        }
        let Some(tree) = parser.parse(content, None) else {
            return false;
        };
        let mut stack = vec![(tree.root_node(), None)];
        while let Some((node, container)) = stack.pop() {
            let container = declarations::receiver(node, content).or(container);
            let mut child_container = container;
            if let Some(item) = self.item(node, container, content) {
                child_container = Some(item.name);
                emit(item);
            }
            // Keep the original pre-order without recursing on deeply nested expressions.
            let start = stack.len();
            let mut cursor = node.walk();
            stack.extend(
                node.named_children(&mut cursor)
                    .map(|child| (child, child_container)),
            );
            stack[start..].reverse();
        }
        !tree.root_node().has_error()
    }

    fn item<'tree, 'src>(
        &self,
        node: Node<'tree>,
        container: Option<&'src str>,
        content: &'src str,
    ) -> Option<AstItem<'tree, 'src>> {
        let &(_, kind) = self
            .config
            .kind_map
            .iter()
            .find(|(k, _)| *k == node.kind())?;
        let name_node = self.config.resolve_name_node(node)?;
        let name = content.get(name_node.byte_range())?;
        // The grammar already matched a declaration. "new" is valid in Rust.
        if name.is_empty() {
            return None;
        }
        let signature = content
            .get(node.byte_range())?
            .lines()
            .next()
            .unwrap_or("")
            .trim_end_matches('{')
            .trim()
            .to_owned();
        let kind = declarations::kind(self.language_id(), node, name, container, kind);
        Some(AstItem {
            node,
            name_node,
            name,
            kind,
            signature,
            container,
        })
    }
}

struct AstItem<'tree, 'src> {
    node: Node<'tree>,
    name_node: Node<'tree>,
    name: &'src str,
    kind: u64,
    signature: String,
    container: Option<&'src str>,
}

// Avoid recounting the same prefix for each identifier on a long single line.
#[derive(Default)]
struct Utf16Columns {
    byte: usize,
    units: usize,
}

impl Utf16Columns {
    fn at(&mut self, content: &str, node: Node<'_>) -> usize {
        let byte = node.start_byte();
        let line_start = byte - node.start_position().column;
        if self.byte < line_start || self.byte > byte {
            self.byte = line_start;
            self.units = 0;
        }
        self.units += content[self.byte..byte].encode_utf16().count();
        self.byte = byte;
        self.units
    }
}

impl SymbolProvider for AstSymbolProvider {
    fn language_id(&self) -> &str {
        self.config.language_id
    }

    fn provider_name(&self) -> &str {
        &self.provider_name
    }

    fn source(&self) -> SymbolSource {
        SymbolSource::Ast
    }

    fn capability(&self) -> ProviderCapability {
        let mut cap = ProviderCapability::SYMBOLS
            | ProviderCapability::DEFINITION
            | ProviderCapability::HOVER;
        if !self.config.import_kinds.is_empty() {
            cap |= ProviderCapability::EDGE_ENRICH;
        }
        cap
    }

    fn extract_symbols(
        &self,
        _path: &str,
        content: &str,
    ) -> Result<Vec<UnifiedSymbolDefinition>, String> {
        self.parse_and_extract(content)
    }

    fn check_syntax(&self, content: &str) -> Option<SyntaxCheckResult> {
        let mut parser = Parser::new();
        let language = (self.config.language_fn)();
        if parser.set_language(&language).is_err() {
            return Some(SyntaxCheckResult {
                supported: false,
                error_count: 0,
                errors: vec![],
            });
        }
        let tree = parser.parse(content, None)?;
        let mut errors = Vec::new();
        let error_count = collect_syntax_errors(tree.root_node(), content, &mut errors, 10);
        Some(SyntaxCheckResult {
            supported: true,
            error_count,
            errors,
        })
    }

    fn file_symbols(&self, content: &str) -> Vec<FileSymbolInfo> {
        self.extract_file_symbols_inner(content)
    }

    fn hover(
        &self,
        _path: &str,
        content: &str,
        line: usize,
        character: usize,
    ) -> Result<Option<HoverResult>, String> {
        let line_starts = line_start_offsets(content);
        let Some((identifier, start_col, end_col)) =
            identifier_at_position(content, &line_starts, line, character)
        else {
            return Ok(None);
        };
        let symbols = self.parse_and_extract(content)?;
        let Some(symbol) = nearest_symbol(&symbols, &identifier, line) else {
            return Ok(None);
        };
        Ok(Some(HoverResult {
            contents: symbol.signature.clone(),
            line,
            start_column: start_col,
            end_column: end_col,
        }))
    }

    fn definition(
        &self,
        _path: &str,
        content: &str,
        line: usize,
        character: usize,
    ) -> Result<Vec<SymbolLocation>, String> {
        let line_starts = line_start_offsets(content);
        let Some((identifier, _, _)) =
            identifier_at_position(content, &line_starts, line, character)
        else {
            return Ok(Vec::new());
        };
        let symbols = self.parse_and_extract(content)?;
        let Some(symbol) = nearest_symbol(&symbols, &identifier, line) else {
            return Ok(Vec::new());
        };
        Ok(vec![SymbolLocation {
            uri: String::new(),
            line: symbol.line,
            character: symbol.column,
        }])
    }
}
