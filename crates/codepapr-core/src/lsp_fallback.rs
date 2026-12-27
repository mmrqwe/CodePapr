#![forbid(unsafe_code)]

use crate::lsp::LspSession;
use regex::Regex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, OnceLock},
};

const BUILTIN_COMMAND: &str = "codepapr-builtin-symbols";

#[derive(Clone)]
pub struct FallbackServerSnapshot {
    pub server_family: String,
    pub command: String,
    pub open_documents: usize,
    pub stderr_tail: Vec<String>,
}

pub(crate) struct FallbackDocument {
    text: String,
    parsed: OnceLock<ParsedDocument>,
}

struct ParsedDocument {
    lines: Vec<usize>,
    symbols: Vec<ParsedSymbol>,
}

pub(crate) struct FallbackServerState {
    server_family: String,
    open_documents: HashMap<String, Arc<FallbackDocument>>,
}

#[derive(Clone)]
struct ParsedSymbol {
    name: String,
    detail: String,
    signature: String,
    kind: u64,
    line: usize,
    column: usize,
    end_column: usize,
}

pub(crate) fn stop_family(family: &str) {
    crate::shared::lock(&LspSession::current().fallback)
        .retain(|_, server| server.server_family != family);
}

pub fn supports_language(language_id: &str) -> bool {
    fallback_family(language_id).is_some()
}

pub fn ensure_server(workspace_path: &str, language_id: &str) -> Option<FallbackServerSnapshot> {
    update_server(workspace_path, language_id, None)
}

fn update_server(
    workspace_path: &str,
    language_id: &str,
    document: Option<(&str, &str)>,
) -> Option<FallbackServerSnapshot> {
    let key = fallback_key(workspace_path, language_id)?;
    let server_family = fallback_family(language_id)?.to_string();
    let session = LspSession::current();
    let mut servers = session.fallback.lock().ok()?;
    if LspSession::stopped() || crate::shared::lock(&session.disabled).contains(&server_family) {
        return None;
    }
    let server = servers.entry(key).or_insert_with(|| FallbackServerState {
        server_family,
        open_documents: HashMap::new(),
    });
    if let Some((uri, text)) = document {
        server.open_documents.insert(
            uri.to_string(),
            Arc::new(FallbackDocument::new(text)),
        );
    }
    Some(snapshot(server))
}

pub fn open_document(
    workspace_path: &str,
    language_id: &str,
    uri: &str,
    content: &str,
    _version: i32,
) -> Option<FallbackServerSnapshot> {
    update_server(workspace_path, language_id, Some((uri, content)))
}

pub fn close_document(workspace_path: &str, language_id: &str, uri: &str) -> Option<bool> {
    let key = fallback_key(workspace_path, language_id)?;
    let session = LspSession::current();
    let mut servers = session.fallback.lock().ok()?;
    if LspSession::stopped() {
        return Some(false);
    }
    let Some(server) = servers.get_mut(&key) else {
        return Some(false);
    };
    let removed = server.open_documents.remove(uri).is_some();
    Some(removed)
}

pub fn stop_server(workspace_path: &str, language_id: &str) -> Option<bool> {
    stop_server_if(workspace_path, language_id, false)
}

pub(crate) fn stop_server_if(
    workspace_path: &str,
    language_id: &str,
    only_if_idle: bool,
) -> Option<bool> {
    let key = fallback_key(workspace_path, language_id)?;
    let session = LspSession::current();
    let mut servers = session.fallback.lock().ok()?;
    if only_if_idle
        && servers
            .get(&key)
            .is_some_and(|server| !server.open_documents.is_empty())
    {
        return Some(false);
    }
    Some(servers.remove(&key).is_some())
}

pub fn request(
    workspace_path: &str,
    language_id: &str,
    method: &str,
    params: &Value,
) -> Option<Result<Value, String>> {
    let key = fallback_key(workspace_path, language_id)?;
    let uri = params
        .get("textDocument")
        .and_then(|value| value.get("uri"))
        .and_then(Value::as_str)?
        .to_string();

    let document = {
        let session = LspSession::current();
        let servers = session.fallback.lock().ok()?;
        let server = servers.get(&key)?;
        server.open_documents.get(&uri)?.clone()
    };

    Some(document.request(language_id, &uri, method, params))
}

impl FallbackDocument {
    pub(crate) fn new(text: &str) -> Self {
        Self {
            text: text.to_string(),
            parsed: OnceLock::new(),
        }
    }

    // One-shot tools can analyze their own text without replacing an
    // editor's snapshot. Parse lazily outside the document registry.
    pub(crate) fn request(
        &self,
        language_id: &str,
        uri: &str,
        method: &str,
        params: &Value,
    ) -> Result<Value, String> {
        let parsed = || self.parsed.get_or_init(|| parse_document(language_id, &self.text));
        match method {
            "textDocument/documentSymbol" => Ok(document_symbol_result(&self.text, parsed())),
            "textDocument/definition" => definition_result(params, uri, &self.text, parsed()),
            "textDocument/hover" => hover_result(params, &self.text, parsed()),
            _ => Ok(Value::Null),
        }
    }
}
fn fallback_family(language_id: &str) -> Option<&'static str> {
    match language_id {
        "csharp" => Some("csharp"),
        "java" => Some("java"),
        "c" | "cpp" => Some("cpp"),
        "swift" => Some("swift"),
        "rust" => Some("rust"),
        "go" => Some("go"),
        _ => None,
    }
}

fn fallback_key(workspace_path: &str, language_id: &str) -> Option<String> {
    Some(format!(
        "{}::{}",
        workspace_path,
        fallback_family(language_id)?
    ))
}

fn snapshot(server: &FallbackServerState) -> FallbackServerSnapshot {
    FallbackServerSnapshot {
        server_family: server.server_family.clone(),
        command: BUILTIN_COMMAND.to_string(),
        open_documents: server.open_documents.len(),
        stderr_tail: vec![
            "using built-in same-file fallback for outline, definition, and basic hover".to_string(),
            "external diagnostics and richer project-wide language features still require a real LSP server"
                .to_string(),
        ],
    }
}

fn document_symbol_result(text: &str, parsed: &ParsedDocument) -> Value {
    Value::Array(
        parsed
            .symbols
            .iter()
            .map(|symbol| {
                let line_text = line_text(text, &parsed.lines, symbol.line).unwrap_or("");
                let line_len = line_text.encode_utf16().count();
                json!({
                    "name": symbol.name,
                    "detail": symbol.detail,
                    "kind": symbol.kind,
                    "range": range_value(symbol.line, 0, line_len),
                    "selectionRange": range_value(symbol.line, symbol.column, symbol.end_column),
                })
            })
            .collect(),
    )
}

fn definition_result(
    params: &Value,
    uri: &str,
    text: &str,
    parsed: &ParsedDocument,
) -> Result<Value, String> {
    let position =
        request_position(params).ok_or_else(|| "fallback definition 缺少 position".to_string())?;
    let Some((identifier, _, _)) =
        identifier_at_position(text, &parsed.lines, position.0, position.1)
    else {
        return Ok(Value::Array(Vec::new()));
    };

    let Some(symbol) = nearest_symbol(&parsed.symbols, &identifier, position.0) else {
        return Ok(Value::Array(Vec::new()));
    };

    Ok(Value::Array(vec![json!({
        "uri": uri,
        "range": range_value(symbol.line, symbol.column, symbol.end_column),
    })]))
}

fn hover_result(params: &Value, text: &str, parsed: &ParsedDocument) -> Result<Value, String> {
    let position =
        request_position(params).ok_or_else(|| "fallback hover 缺少 position".to_string())?;
    let Some((identifier, start_column, end_column)) =
        identifier_at_position(text, &parsed.lines, position.0, position.1)
    else {
        return Ok(Value::Null);
    };

    let Some(symbol) = nearest_symbol(&parsed.symbols, &identifier, position.0) else {
        return Ok(Value::Null);
    };

    Ok(json!({
        "contents": {
            "kind": "plaintext",
            "value": format!("{}\n{}", symbol.signature, symbol.detail),
        },
        "range": range_value(position.0, start_column, end_column),
    }))
}

fn request_position(params: &Value) -> Option<(usize, usize)> {
    let line = params.get("position")?.get("line")?.as_u64()? as usize;
    let character = params.get("position")?.get("character")?.as_u64()? as usize;
    Some((line, character))
}

/// 从同名符号中挑"最可能的目标"：声明行距引用位置最近者优先（同作用域/
/// 就近定义），平局取更靠前者。旧实现 `.find()` 取解析顺序首个，重载/
/// 多作用域同名时定位到错误定义（#14）。
fn nearest_symbol<'a>(
    symbols: &'a [ParsedSymbol],
    name: &str,
    near_line: usize,
) -> Option<&'a ParsedSymbol> {
    symbols
        .iter()
        .filter(|symbol| symbol.name == name)
        .min_by_key(|symbol| (symbol.line.abs_diff(near_line), symbol.line))
}

fn range_value(line: usize, start_column: usize, end_column: usize) -> Value {
    json!({
        "start": { "line": line, "character": start_column },
        "end": { "line": line, "character": end_column.max(start_column + 1) },
    })
}

fn parse_document(language_id: &str, text: &str) -> ParsedDocument {
    let lines = line_start_offsets(text);
    let mut symbols = match language_id {
        "csharp" => parse_csharp_symbols(text, &lines),
        "java" => parse_java_symbols(text, &lines),
        "c" | "cpp" => parse_cpp_symbols(text, &lines),
        "swift" => parse_swift_symbols(text, &lines),
        "rust" => parse_rust_symbols(text, &lines),
        "go" => parse_go_symbols(text, &lines),
        _ => Vec::new(),
    };
    symbols.sort_by_key(|symbol| (symbol.line, symbol.column));
    ParsedDocument { lines, symbols }
}

fn parse_csharp_symbols(text: &str, lines: &[usize]) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    for (line_index, line) in iter_lines(text, lines) {
        if let Some(symbol) = class_like_symbol(line_index, line, csharp_type_regex(), "csharp") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
        if let Some(symbol) = callable_symbol(line_index, line, csharp_callable_regex(), "csharp") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
    }
    symbols
}

fn parse_java_symbols(text: &str, lines: &[usize]) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    for (line_index, line) in iter_lines(text, lines) {
        if let Some(symbol) = class_like_symbol(line_index, line, java_type_regex(), "java") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
        if let Some(symbol) = callable_symbol(line_index, line, java_callable_regex(), "java") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
    }
    symbols
}

fn parse_cpp_symbols(text: &str, lines: &[usize]) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    let callable_positions = cpp_callable_positions(text, lines);
    for (line_index, line) in iter_lines(text, lines) {
        if let Some(symbol) = class_like_symbol(line_index, line, cpp_type_regex(), "cpp") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
        if let Some(symbol) = callable_symbol(line_index, line, cpp_callable_regex(), "cpp") {
            if callable_positions.contains(&(symbol.line, symbol.column)) {
                push_unique(&mut symbols, &mut seen, symbol);
            }
        }
    }
    symbols
}

fn cpp_callable_positions(text: &str, lines: &[usize]) -> HashSet<(usize, usize)> {
    let mut parser = tree_sitter::Parser::new();
    if parser.set_language(&tree_sitter_cpp::LANGUAGE.into()).is_err() {
        return HashSet::new();
    }
    let Some(tree) = parser.parse(text, None) else { return HashSet::new() };
    let mut positions = HashSet::new();
    let mut pending = vec![tree.root_node()];
    while let Some(node) = pending.pop() {
        // A call expression can look like a prototype to the signature regex.
        // Only use candidates that actually begin a function declarator.
        if node.kind() == "function_declarator" {
            if let Some(declarator) = node.child_by_field_name("declarator") {
                let point = declarator.start_position();
                if let Some(line) = line_text(text, lines, point.row) {
                    positions.insert((point.row, byte_to_column(line, point.column)));
                }
            }
        }
        let mut cursor = node.walk();
        pending.extend(node.named_children(&mut cursor));
    }
    positions
}

fn parse_swift_symbols(text: &str, lines: &[usize]) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    for (line_index, line) in iter_lines(text, lines) {
        if let Some(symbol) = class_like_symbol(line_index, line, swift_type_regex(), "swift") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
        if let Some(symbol) = callable_symbol(line_index, line, swift_callable_regex(), "swift") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
    }
    symbols
}

fn parse_rust_symbols(text: &str, lines: &[usize]) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    for (line_index, line) in iter_lines(text, lines) {
        if let Some(symbol) = class_like_symbol(line_index, line, rust_type_regex(), "rust") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
        if let Some(symbol) = callable_symbol(line_index, line, rust_callable_regex(), "rust") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
    }
    symbols
}

fn parse_go_symbols(text: &str, lines: &[usize]) -> Vec<ParsedSymbol> {
    let mut symbols = Vec::new();
    let mut seen = HashSet::new();
    for (line_index, line) in iter_lines(text, lines) {
        if let Some(symbol) = go_type_like_symbol(line_index, line) {
            push_unique(&mut symbols, &mut seen, symbol);
        }
        if let Some(symbol) = callable_symbol(line_index, line, go_callable_regex(), "go") {
            push_unique(&mut symbols, &mut seen, symbol);
        }
    }
    symbols
}

// Go 的 `type Name struct`/`type Name interface` 把名字写在种类前面，与
// class_like_symbol 预期的“种类在前、名字在后”捕获顺序相反，所以单独写一个小函数，
// 而不去改共用的 class_like_symbol（避免影响其他语言）。
fn go_type_like_symbol(line_index: usize, line: &str) -> Option<ParsedSymbol> {
    let captures = go_type_regex().captures(line)?;
    let name_match = captures.get(1)?;
    let kind_text = captures.get(2)?.as_str();
    let kind = if kind_text == "interface" { 11 } else { 23 };
    Some(ParsedSymbol {
        name: name_match.as_str().to_string(),
        detail: kind_text.to_string(),
        signature: line.trim().to_string(),
        kind,
        line: line_index,
        column: byte_to_column(line, name_match.start()),
        end_column: byte_to_column(line, name_match.end()),
    })
}

fn push_unique(symbols: &mut Vec<ParsedSymbol>, seen: &mut HashSet<String>, symbol: ParsedSymbol) {
    let key = format!("{}:{}:{}", symbol.name, symbol.line, symbol.column);
    if seen.insert(key) {
        symbols.push(symbol);
    }
}

fn class_like_symbol(
    line_index: usize,
    line: &str,
    regex: &Regex,
    _language: &str,
) -> Option<ParsedSymbol> {
    let captures = regex.captures(line)?;
    let kind_text = captures.get(1)?.as_str();
    let name_match = captures.get(2)?;
    let detail = kind_text.to_string();
    let kind = match kind_text {
        "class" | "record" => 5,
        "interface" | "trait" => 11,
        "struct" => 23,
        "enum" => 10,
        _ => 5,
    };
    Some(ParsedSymbol {
        name: name_match.as_str().to_string(),
        detail,
        signature: line.trim().to_string(),
        kind,
        line: line_index,
        column: byte_to_column(line, name_match.start()),
        end_column: byte_to_column(line, name_match.end()),
    })
}

fn callable_symbol(
    line_index: usize,
    line: &str,
    regex: &Regex,
    language: &str,
) -> Option<ParsedSymbol> {
    let captures = regex.captures(line)?;
    let name_match = captures.get(1)?;
    let raw_name = name_match.as_str();
    let normalized_name = raw_name.rsplit("::").next().unwrap_or(raw_name);
    if matches!(language, "csharp" | "java" | "cpp") && is_control_keyword(normalized_name) {
        return None;
    }
    let detail = if language == "cpp" {
        "function"
    } else {
        "method"
    };
    let kind = if normalized_name == raw_name
        && normalized_name.chars().next()?.is_uppercase()
        && language != "cpp"
    {
        9
    } else if language == "cpp" {
        12
    } else {
        6
    };
    Some(ParsedSymbol {
        name: normalized_name.to_string(),
        detail: detail.to_string(),
        signature: line.trim().trim_end_matches('{').trim().to_string(),
        kind,
        line: line_index,
        column: byte_to_column(line, name_match.start()),
        end_column: byte_to_column(line, name_match.end()),
    })
}

fn is_control_keyword(value: &str) -> bool {
    matches!(
        value,
        "if" | "for"
            | "foreach"
            | "while"
            | "switch"
            | "catch"
            | "using"
            | "lock"
            | "return"
            | "sizeof"
            | "nameof"
            | "new"
            | "delete"
    )
}

use crate::symbol_provider::positions::{
    byte_to_column, identifier_at_position, iter_lines, line_start_offsets, line_text,
};

fn csharp_type_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:\[[^\]]+\]\s*)*(?:(?:public|private|protected|internal|static|sealed|abstract|partial|readonly|unsafe|new)\s+)*(class|interface|struct|enum|record)\s+([\p{L}_][\p{L}\p{N}_]*)")
            .expect("valid csharp type regex")
    })
}

fn csharp_callable_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:\[[^\]]+\]\s*)*(?:(?:public|private|protected|internal|static|sealed|abstract|virtual|override|async|extern|unsafe|partial|new)\s+)*(?:<[\p{L}\p{N}_,\s]+>\s*)?(?:[\p{L}_][\p{L}\p{N}_<>,\[\]?.\s]*\s+)?([\p{L}_][\p{L}\p{N}_]*)\s*\(")
            .expect("valid csharp callable regex")
    })
}

fn java_type_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:(?:public|private|protected|static|final|abstract|sealed|non-sealed)\s+)*(class|interface|enum|record)\s+([\p{L}_][\p{L}\p{N}_]*)")
            .expect("valid java type regex")
    })
}

fn java_callable_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*(?:<[\p{L}\p{N}_,\s]+>\s*)?(?:[\p{L}_][\p{L}\p{N}_<>,\[\]?.\s]*\s+)?([\p{L}_][\p{L}\p{N}_]*)\s*\(")
            .expect("valid java callable regex")
    })
}

fn cpp_type_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:template\s*<[^>]+>\s*)?(class|struct|enum)\s+([\p{L}_][\p{L}\p{N}_]*)")
            .expect("valid cpp type regex")
    })
}

fn cpp_callable_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:template\s*<[^>]+>\s*)?(?:(?:inline|static|constexpr|virtual|explicit|friend|extern|auto|consteval|constinit)\s+)*(?:[\p{L}_~][\p{L}\p{N}_:<>*&\s,]*\s+)?([\p{L}_~][\p{L}\p{N}_:~]*)\s*\([^;]*\)\s*(?:const\s*)?(?:\{|;)" )
            .expect("valid cpp callable regex")
    })
}

fn swift_type_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:public\s+|private\s+|internal\s+|fileprivate\s+)*(?:final\s+)?(?:open\s+|public\s+)?\s*(class|struct|enum|protocol|actor|extension)\s+([\p{L}_][\p{L}\p{N}_]*)")
            .expect("valid swift type regex")
    })
}

fn swift_callable_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"(?i)^\s*(?:@[A-Za-z]+\s*)?(?:(?:public|private|internal|fileprivate|open)\s+)?(?:override\s+|mutating\s+|nonmutating\s+|static\s+|class\s+)?(?:async\s+)?(?:throws\s+|rethrows\s+)?func\s+([\p{L}_][\p{L}\p{N}_]*)")
            .expect("valid swift callable regex")
    })
}

fn rust_type_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*(?:pub(?:\([^)]*\))?\s+)?(struct|enum|trait)\s+([\p{L}_][\p{L}\p{N}_]*)")
            .expect("valid rust type regex")
    })
}

fn rust_callable_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r#"^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:extern\s+(?:"[^"]*"\s+)?)?fn\s+([\p{L}_][\p{L}\p{N}_]*)\s*[(<]"#)
            .expect("valid rust callable regex")
    })
}

fn go_type_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*type\s+([\p{L}_][\p{L}\p{N}_]*)\s+(struct|interface)\b")
            .expect("valid go type regex")
    })
}

fn go_callable_regex() -> &'static Regex {
    static REGEX: OnceLock<Regex> = OnceLock::new();
    REGEX.get_or_init(|| {
        Regex::new(r"^\s*func\s+(?:\([^)]*\)\s*)?([\p{L}_][\p{L}\p{N}_]*)\s*\(")
            .expect("valid go callable regex")
    })
}

#[cfg(test)]
mod tests {
    use super::{definition_result, nearest_symbol, parse_document};
    use serde_json::json;

    fn parse_symbols(language_id: &str, text: &str) -> Vec<super::ParsedSymbol> {
        parse_document(language_id, text).symbols
    }

    #[test]
    fn fallback_cache_lasts_only_for_the_open_document_version() {
        let ws = "fallback-cache-test";
        let uri = "file:///fixture.rs";
        let key = super::fallback_key(ws, "rust").unwrap();
        let params = json!({"textDocument":{"uri":uri},"position":{"line":0,"character":3}});
        let request = |method| {
            super::request(ws, "rust", method, &params)
                .unwrap()
                .unwrap()
        };
        super::open_document(ws, "rust", uri, "fn old() {}", 1).unwrap();
        let session = super::LspSession::current();
        let doc = session.fallback.lock().unwrap()[&key].open_documents[uri].clone();
        assert_eq!(request("textDocument/formatting"), serde_json::Value::Null);
        assert!(doc.parsed.get().is_none());
        assert_eq!(request("textDocument/documentSymbol")[0]["name"], "old");
        assert!(doc.parsed.get().is_some());
        assert_eq!(
            request("textDocument/definition")[0]["range"]["start"]["character"],
            3
        );
        super::open_document(ws, "rust", uri, "fn new() {}", 2).unwrap();
        assert_eq!(std::sync::Arc::strong_count(&doc), 1);
        assert_eq!(request("textDocument/documentSymbol")[0]["name"], "new");
        assert_eq!(super::close_document(ws, "rust", uri), Some(true));
        assert!(super::request(ws, "rust", "textDocument/hover", &params).is_none());
        assert_eq!(super::stop_server(ws, "rust"), Some(true));
    }

    #[test]
    fn unicode_callable_names_round_trip_in_each_fallback_family() {
        let cases = [
            ("csharp", "public int 求和() {}"),
            ("java", "public int 求和() {}"),
            ("cpp", "int 求和() { return 1; }"),
            ("rust", "fn 求和() {}"),
            ("swift", "func 求和() {}"),
            ("go", "func 求和() {}"),
        ];
        let mut missing = Vec::new();
        for (language, declaration) in cases {
            let symbols = parse_symbols(language, declaration);
            let column = declaration
                .split("求和")
                .next()
                .unwrap()
                .encode_utf16()
                .count();
            if !symbols
                .iter()
                .any(|s| s.name == "求和" && (s.column, s.end_column) == (column, column + 2))
            {
                missing.push(language);
            }
        }
        assert!(missing.is_empty(), "{missing:?}");
    }

    #[test]
    fn utf16_hover_and_ranges_ignore_crlf_and_multibyte_prefixes() {
        let text = "fn value() {} // 🚀\r\nlet x = \"中文🚀\"; value();\r\n";
        let symbols = parse_document("rust", text);
        let first = text.lines().next().unwrap();
        let outline = super::document_symbol_result(text, &symbols);
        assert_eq!(
            outline[0]["range"]["end"]["character"],
            first.encode_utf16().count()
        );
        let column = "let x = \"中文🚀\"; ".encode_utf16().count();
        let params = json!({"position":{"line":1,"character":column}});
        let hover = super::hover_result(&params, text, &symbols).unwrap();
        assert_eq!(hover["range"]["start"]["character"], column);
        assert_eq!(hover["range"]["end"]["character"], column + 5);
    }

    #[test]
    fn parses_csharp_symbols() {
        let text = "internal static class Program\n{\n    private static int Add(int left, int right) => left + right;\n\n    private static void Main()\n    {\n        Add(1, 2);\n    }\n}\n";
        let symbols = parse_symbols("csharp", text);
        assert!(symbols.iter().any(|symbol| symbol.name == "Program"));
        assert!(symbols.iter().any(|symbol| symbol.name == "Add"));
        assert!(symbols.iter().any(|symbol| symbol.name == "Main"));
    }

    #[test]
    fn parses_java_symbols() {
        let text = "public class Main {\n    private static int add(int left, int right) {\n        return left + right;\n    }\n}\n";
        let symbols = parse_symbols("java", text);
        assert!(symbols.iter().any(|symbol| symbol.name == "Main"));
        assert!(symbols.iter().any(|symbol| symbol.name == "add"));
    }

    #[test]
    fn parses_cpp_symbols() {
        let text = "class Math {\n};\n\nint add(int left, int right) { return left + right; }\n";
        let symbols = parse_symbols("cpp", text);
        assert!(symbols.iter().any(|symbol| symbol.name == "Math"));
        assert!(symbols.iter().any(|symbol| symbol.name == "add"));
    }

    #[test]
    fn cpp_fallback_jumps_to_declaration_from_call_statements() {
        let text = "class C {\n    C();\n};\nint add(int a, int b) { return a + b; }\nint main() {\n    add(1, 2);\n    unknown();\n    return add(1, 2);\n}\n";
        let parsed = parse_document("cpp", text);
        let symbols = &parsed.symbols;
        assert!(symbols
            .iter()
            .any(|symbol| symbol.name == "C" && symbol.line == 1));
        assert_eq!(
            symbols.iter().filter(|symbol| symbol.name == "add").count(),
            1
        );
        let uri = "file:///test/main.cpp";
        for (line, character) in [(5, 5), (7, 12)] {
            let result = definition_result(
                &json!({"position":{"line":line,"character":character}}),
                uri,
                text,
                &parsed,
            )
            .unwrap();
            assert_eq!(result[0]["uri"], uri);
            assert_eq!(result[0]["range"]["start"], json!({"line":3,"character":4}));
        }
        assert!(!symbols.iter().any(|symbol| symbol.name == "unknown"));

        let qualified = "struct C { int get(); ~C(); };\nint C::get() { return 42; }\nC::~C() {}\n";
        let symbols = parse_symbols("cpp", qualified);
        assert!(symbols.iter().any(|symbol| symbol.name == "get"
            && (symbol.line, symbol.column, symbol.end_column) == (1, 4, 10)));
        assert!(symbols.iter().any(|symbol| symbol.name == "~C"
            && (symbol.line, symbol.column, symbol.end_column) == (2, 0, 5)));
    }

    #[test]
    fn parses_swift_symbols() {
        let text = "class ViewController: UIViewController {\n    func viewDidLoad() {\n        super.viewDidLoad()\n    }\n\n    @IBAction func buttonTapped() {}\n}\n";
        let symbols = parse_symbols("swift", text);
        assert!(symbols.iter().any(|symbol| symbol.name == "ViewController"));
        assert!(symbols.iter().any(|symbol| symbol.name == "viewDidLoad"));
        assert!(symbols.iter().any(|symbol| symbol.name == "buttonTapped"));
    }

    #[test]
    fn parses_rust_symbols() {
        let text = "pub struct Point {\n    x: i32,\n}\n\nimpl Point {\n    pub fn add(&self, other: &Point) -> i32 {\n        self.x + other.x\n    }\n}\n";
        let symbols = parse_symbols("rust", text);
        assert!(symbols.iter().any(|symbol| symbol.name == "Point"));
        assert!(symbols.iter().any(|symbol| symbol.name == "add"));
    }

    #[test]
    fn parses_go_symbols() {
        let text = "package main\n\ntype Point struct {\n\tX int\n}\n\nfunc (p Point) Add(other Point) int {\n\treturn p.X + other.X\n}\n\nfunc NewPoint(x int) Point {\n\treturn Point{X: x}\n}\n";
        let symbols = parse_symbols("go", text);
        assert!(symbols.iter().any(|symbol| symbol.name == "Point"));
        assert!(symbols.iter().any(|symbol| symbol.name == "Add"));
        assert!(symbols.iter().any(|symbol| symbol.name == "NewPoint"));
    }

    // 回归 #14：同名符号（重载/多作用域）就近解析，而非解析顺序首个。
    #[test]
    fn nearest_symbol_resolves_closest_same_named_declaration() {
        let text = "func Add() int {\n\treturn 1\n}\n\nfunc Add(x int) int {\n\treturn x\n}\n";
        let symbols = parse_symbols("go", text);
        let first = nearest_symbol(&symbols, "Add", 0).expect("Add should resolve");
        assert_eq!(first.line, 0, "引用靠近第一个声明时应解析到它");

        // 第二个 Add 在 0 基第 4 行；引用在第 3 行 → 就近解析到第 4 行
        let second = nearest_symbol(&symbols, "Add", 3).expect("Add should resolve");
        assert_eq!(second.line, 4, "引用靠近第二个声明时应解析到它（旧实现返回 0）");

        assert!(nearest_symbol(&symbols, "Missing", 0).is_none());
    }
}
