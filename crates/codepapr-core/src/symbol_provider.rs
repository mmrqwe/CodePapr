use bitflags::bitflags;
use serde::Serialize;
use std::{
    collections::HashMap,
    sync::{Arc, OnceLock, RwLock},
};

// ── Unified symbol model ─────────────────────────────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnifiedSymbolDefinition {
    pub name: String,
    pub kind: u64,
    pub signature: String,
    pub detail: String,
    pub line: usize,
    pub column: usize,
    pub end_column: usize,
    pub container_name: Option<String>,
    pub exported: bool,
    pub symbol_source: SymbolSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
#[allow(dead_code)]
pub enum SymbolSource {
    Lsp,
    Ast,
    Regex,
    None,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolLocation {
    pub uri: String,
    pub line: usize,
    pub character: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HoverResult {
    pub contents: String,
    pub line: usize,
    pub start_column: usize,
    pub end_column: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
#[allow(dead_code)]
pub struct ReferenceResult {
    pub locations: Vec<SymbolLocation>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxErrorInfo {
    pub line: usize,
    pub column: usize,
    pub kind: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyntaxCheckResult {
    pub supported: bool,
    pub error_count: usize,
    pub errors: Vec<SyntaxErrorInfo>,
}

/// 文件符号信息（含行范围），用于 read 工具的符号切片与文件大纲。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileSymbolInfo {
    pub name: String,
    pub kind: String,
    pub line: usize,
    pub end_line: usize,
    pub signature: String,
    pub container_name: Option<String>,
}

// ── Provider capability ──────────────────────────────────────────────

bitflags! {
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct ProviderCapability: u8 {
        const SYMBOLS       = 1 << 0;
        const DEFINITION    = 1 << 1;
        const HOVER         = 1 << 2;
        const REFERENCES     = 1 << 3;
        const DIAGNOSTICS   = 1 << 4;
        const EDGE_ENRICH   = 1 << 5;
    }
}

impl Serialize for ProviderCapability {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut flags = Vec::new();
        if self.contains(ProviderCapability::SYMBOLS) {
            flags.push("symbols");
        }
        if self.contains(ProviderCapability::DEFINITION) {
            flags.push("definition");
        }
        if self.contains(ProviderCapability::HOVER) {
            flags.push("hover");
        }
        if self.contains(ProviderCapability::REFERENCES) {
            flags.push("references");
        }
        if self.contains(ProviderCapability::DIAGNOSTICS) {
            flags.push("diagnostics");
        }
        if self.contains(ProviderCapability::EDGE_ENRICH) {
            flags.push("edge-enrich");
        }
        flags.serialize(serializer)
    }
}

// ── Provider trait ────────────────────────────────────────────────────

pub trait SymbolProvider: Send + Sync {
    // 返回借用 self 的 &str 而非 &'static str：旧签名逼着 String 字段的实现
    // 用 Box::leak 每次调用都永久泄漏一份字符串（随使用无界增长）。
    fn language_id(&self) -> &str;
    fn provider_name(&self) -> &str;
    fn source(&self) -> SymbolSource;
    fn capability(&self) -> ProviderCapability;

    fn extract_symbols(
        &self,
        path: &str,
        content: &str,
    ) -> Result<Vec<UnifiedSymbolDefinition>, String>;

    fn hover(
        &self,
        _path: &str,
        _content: &str,
        _line: usize,
        _character: usize,
    ) -> Result<Option<HoverResult>, String> {
        Ok(None)
    }

    fn definition(
        &self,
        _path: &str,
        _content: &str,
        _line: usize,
        _character: usize,
    ) -> Result<Vec<SymbolLocation>, String> {
        Ok(Vec::new())
    }

    fn references(
        &self,
        _path: &str,
        _content: &str,
        _line: usize,
        _character: usize,
    ) -> Result<Vec<SymbolLocation>, String> {
        Ok(Vec::new())
    }

    /// 语法检查（tree-sitter）。返回 None 表示该 provider 不支持语法检查。
    fn check_syntax(&self, _content: &str) -> Option<SyntaxCheckResult> {
        None
    }

    /// 提取文件符号（含行范围），用于符号切片与文件大纲。返回空表示该 provider 不支持。
    fn file_symbols(&self, _content: &str) -> Vec<FileSymbolInfo> {
        Vec::new()
    }
}

// ── Provider registry ─────────────────────────────────────────────────

type SharedProvider = Arc<dyn SymbolProvider>;

struct ProviderRegistry {
    providers: Vec<SharedProvider>,
    language_index: HashMap<String, Vec<usize>>,
}

impl ProviderRegistry {
    fn new() -> Self {
        ProviderRegistry {
            providers: Vec::new(),
            language_index: HashMap::new(),
        }
    }

    fn register(&mut self, provider: SharedProvider) {
        let index = self.providers.len();
        let language_id = provider.language_id().to_string();
        self.providers.push(provider);
        self.language_index
            .entry(language_id)
            .or_default()
            .push(index);
    }

    fn providers_for_language(&self, language_id: &str) -> Vec<SharedProvider> {
        let Some(indices) = self.language_index.get(language_id) else {
            return Vec::new();
        };
        indices
            .iter()
            .filter_map(|index| self.providers.get(*index).cloned())
            .collect()
    }

    pub fn all_languages(&self) -> Vec<String> {
        self.language_index.keys().cloned().collect()
    }
}

// ── Symbol provider queries ──────────────────────────────────────────

pub fn resolve_symbol_provider(language_id: String) -> Result<ResolvedProviderInfo, String> {
    ProviderSelector::resolve(&language_id)
        .ok_or_else(|| format!("{language_id} 无可用 SymbolProvider"))
}

pub fn list_available_symbol_providers() -> Result<Vec<ResolvedProviderInfo>, String> {
    let languages = registry()
        .read()
        .map_err(|_| "ProviderRegistry 锁中毒".to_string())?
        .all_languages();
    let mut infos = Vec::new();
    for lang in languages {
        if let Some(info) = ProviderSelector::resolve(&lang) {
            infos.push(info);
        }
    }
    infos.sort_by(|a, b| a.language_id.cmp(&b.language_id));
    Ok(infos)
}

static PROVIDER_REGISTRY: OnceLock<RwLock<ProviderRegistry>> = OnceLock::new();

fn registry() -> &'static RwLock<ProviderRegistry> {
    PROVIDER_REGISTRY.get_or_init(|| RwLock::new(ProviderRegistry::new()))
}

// Snapshot inexpensive Arc handles, then release the registry before parsing
// or waiting for a language server. Provider callbacks can query the registry.
fn language_providers(language_id: &str) -> Result<Vec<SharedProvider>, String> {
    let registry = registry()
        .read()
        .map_err(|_| "ProviderRegistry 锁中毒".to_string())?;
    Ok(registry.providers_for_language(language_id))
}

pub fn register_provider(provider: SharedProvider) -> Result<(), String> {
    let mut reg = registry()
        .write()
        .map_err(|_| "ProviderRegistry 锁中毒".to_string())?;
    reg.register(provider);
    Ok(())
}

/// 对指定语言做 tree-sitter 语法检查。无 AST provider（或解析失败）时返回 `supported: false`，
/// 调用方据此降级（跳过语法预检），而非报错。
pub fn check_syntax_for_language(language_id: &str, content: &str) -> SyntaxCheckResult {
    let Ok(providers) = language_providers(language_id) else {
        return SyntaxCheckResult {
            supported: false,
            error_count: 0,
            errors: vec![],
        };
    };
    for provider in providers {
        if let Some(result) = provider.check_syntax(content) {
            return result;
        }
    }
    SyntaxCheckResult {
        supported: false,
        error_count: 0,
        errors: vec![],
    }
}

pub fn check_syntax(language_id: String, content: String) -> Result<SyntaxCheckResult, String> {
    Ok(check_syntax_for_language(&language_id, &content))
}

/// 提取文件符号（含行范围），用于 read 工具的符号切片与文件大纲。
/// 无 AST provider（或解析失败）时返回空 Vec，调用方据此降级，绝不报错。
pub fn extract_file_symbols_for_language(language_id: &str, content: &str) -> Vec<FileSymbolInfo> {
    let Ok(providers) = language_providers(language_id) else {
        return Vec::new();
    };
    for provider in providers {
        let symbols = provider.file_symbols(content);
        if !symbols.is_empty() {
            return symbols;
        }
    }
    Vec::new()
}

pub fn extract_file_symbols(
    language_id: String,
    content: String,
) -> Result<Vec<FileSymbolInfo>, String> {
    Ok(extract_file_symbols_for_language(&language_id, &content))
}

// ── Provider selector: LSP → AST → Regex 降级链 ─────────────────────

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedProviderInfo {
    pub language_id: String,
    pub provider_name: String,
    pub source: SymbolSource,
    pub capability: ProviderCapability,
    pub fallback_chain: Vec<String>,
}

pub struct ProviderSelector;

impl ProviderSelector {
    pub fn select(language_id: &str) -> Option<(SharedProvider, ResolvedProviderInfo)> {
        let providers = language_providers(language_id).ok()?;
        if providers.is_empty() {
            return None;
        }

        let mut chain = Vec::new();
        for provider in &providers {
            chain.push(provider.provider_name().to_string());
        }

        let best = providers.first()?;
        let info = ResolvedProviderInfo {
            language_id: language_id.to_string(),
            provider_name: best.provider_name().to_string(),
            source: best.source(),
            capability: best.capability(),
            fallback_chain: chain,
        };

        Some((Arc::clone(best), info))
    }

    pub fn resolve(language_id: &str) -> Option<ResolvedProviderInfo> {
        Self::select(language_id).map(|(_, info)| info)
    }

    #[allow(dead_code)]
    pub fn best_source(language_id: &str) -> SymbolSource {
        Self::select(language_id)
            .map(|(_, info)| info.source)
            .unwrap_or(SymbolSource::None)
    }
}

// ── Regex-based provider (declarative patterns) ────────────────────────

use regex::Regex;
use std::collections::HashSet;

struct LanguagePatterns {
    language_id: &'static str,
    type_regex: Option<&'static str>,
    callable_regex: Option<&'static str>,
    variable_regex: Option<&'static str>,
    import_regex: Option<&'static str>,
    kind_map: HashMap<&'static str, u64>,
}

struct RegexSymbolProvider {
    language_id: &'static str,
    provider_name: String,
    patterns: LanguagePatterns,
    compiled: OnceLock<CompiledPatterns>,
}

struct CompiledPatterns {
    types: Option<Regex>,
    callables: Option<Regex>,
    variables: Option<Regex>,
}

impl RegexSymbolProvider {
    fn new(patterns: LanguagePatterns) -> Self {
        let provider_name = format!("regex-{}", patterns.language_id);
        RegexSymbolProvider {
            language_id: patterns.language_id,
            provider_name,
            patterns,
            compiled: OnceLock::new(),
        }
    }

    fn parse_symbols(&self, text: &str, lines: &[usize]) -> Vec<UnifiedSymbolDefinition> {
        let mut symbols = Vec::new();
        let mut seen = HashSet::new();

        let patterns = self.compiled.get_or_init(|| CompiledPatterns {
            types: self.patterns.type_regex.and_then(compile_regex),
            callables: self.patterns.callable_regex.and_then(compile_regex),
            variables: self.patterns.variable_regex.and_then(compile_regex),
        });
        for (line_index, line) in iter_lines(text, lines) {
            if let Some(symbol) = patterns
                .types
                .as_ref()
                .and_then(|r| self.extract_type_like(line_index, line, r))
            {
                push_unique(&mut symbols, &mut seen, symbol);
                continue;
            }
            if let Some(symbol) = patterns
                .callables
                .as_ref()
                .and_then(|r| self.extract_callable(line_index, line, r))
            {
                push_unique(&mut symbols, &mut seen, symbol);
            }
            if let Some(symbol) = patterns
                .variables
                .as_ref()
                .and_then(|r| self.extract_variable(line_index, line, r))
            {
                push_unique(&mut symbols, &mut seen, symbol);
            }
        }

        symbols.sort_by_key(|s| (s.line, s.column));
        symbols
    }

    fn extract_type_like(
        &self,
        line_index: usize,
        line: &str,
        regex: &Regex,
    ) -> Option<UnifiedSymbolDefinition> {
        let captures = regex.captures(line)?;
        let kind_text = captures.get(1)?.as_str();
        let name_match = pick_name_capture(&captures, &[2, 3])?;
        let kind = self
            .patterns
            .kind_map
            .get(kind_text)
            .or_else(|| {
                self.patterns
                    .kind_map
                    .get(kind_text.to_ascii_uppercase().as_str())
            })
            .copied()
            .unwrap_or(5);
        Some(UnifiedSymbolDefinition {
            name: name_match.as_str().to_string(),
            kind,
            signature: line.trim().to_string(),
            detail: kind_text.to_string(),
            line: line_index,
            column: byte_to_column(line, name_match.start()),
            end_column: byte_to_column(line, name_match.end()),
            container_name: None,
            exported: false,
            symbol_source: SymbolSource::Regex,
        })
    }

    fn extract_callable(
        &self,
        line_index: usize,
        line: &str,
        regex: &Regex,
    ) -> Option<UnifiedSymbolDefinition> {
        let captures = regex.captures(line)?;
        let name_match = captures.get(1)?;
        let name = name_match.as_str();
        if matches!(self.language_id, "java" | "csharp" | "cpp" | "dart")
            && is_control_keyword(name)
        {
            return None;
        }
        let kind = if name.chars().next()?.is_uppercase() {
            9
        } else {
            12
        };
        Some(UnifiedSymbolDefinition {
            name: name.to_string(),
            kind,
            signature: line.trim().trim_end_matches('{').trim().to_string(),
            detail: "function".to_string(),
            line: line_index,
            column: byte_to_column(line, name_match.start()),
            end_column: byte_to_column(line, name_match.start() + name.len()),
            container_name: None,
            exported: false,
            symbol_source: SymbolSource::Regex,
        })
    }

    fn extract_variable(
        &self,
        line_index: usize,
        line: &str,
        regex: &Regex,
    ) -> Option<UnifiedSymbolDefinition> {
        let captures = regex.captures(line)?;
        let name_match = captures.get(1)?;
        let name = name_match.as_str();
        if matches!(self.language_id, "java" | "csharp" | "cpp" | "dart")
            && is_control_keyword(name)
        {
            return None;
        }
        Some(UnifiedSymbolDefinition {
            name: name.to_string(),
            kind: 13,
            signature: line.trim().trim_end_matches(';').trim().to_string(),
            detail: "variable".to_string(),
            line: line_index,
            column: byte_to_column(line, name_match.start()),
            end_column: byte_to_column(line, name_match.start() + name.len()),
            container_name: None,
            exported: false,
            symbol_source: SymbolSource::Regex,
        })
    }
}

impl SymbolProvider for RegexSymbolProvider {
    fn language_id(&self) -> &str {
        self.language_id
    }

    fn provider_name(&self) -> &str {
        &self.provider_name
    }

    fn source(&self) -> SymbolSource {
        SymbolSource::Regex
    }

    fn capability(&self) -> ProviderCapability {
        let mut cap = ProviderCapability::SYMBOLS;
        if self.patterns.type_regex.is_some() || self.patterns.callable_regex.is_some() {
            cap |= ProviderCapability::DEFINITION | ProviderCapability::HOVER;
        }
        if self.patterns.import_regex.is_some() {
            cap |= ProviderCapability::EDGE_ENRICH;
        }
        cap
    }

    fn extract_symbols(
        &self,
        _path: &str,
        content: &str,
    ) -> Result<Vec<UnifiedSymbolDefinition>, String> {
        Ok(self.parse_symbols(content, &line_start_offsets(content)))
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
        let symbols = self.parse_symbols(content, &line_starts);
        let Some(symbol) = nearest_symbol(&symbols, &identifier, line) else {
            return Ok(None);
        };
        Ok(Some(HoverResult {
            contents: format!("{}\n{}", symbol.signature, symbol.detail),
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
        let symbols = self.parse_symbols(content, &line_starts);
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

// ── Regex utilities (shared with lsp_fallback) ─────────────────────────

/// 从同名符号中挑"最可能的目标"：优先声明行距引用位置最近者（同作用域/
/// 就近定义优先），平局取更靠前（更早声明）者。旧实现 `.find()` 只取解析
/// 顺序首个——重载/多作用域同名时会把引用定位到错误定义（#14）。
fn nearest_symbol<'a>(
    symbols: &'a [UnifiedSymbolDefinition],
    name: &str,
    near_line: usize,
) -> Option<&'a UnifiedSymbolDefinition> {
    symbols
        .iter()
        .filter(|s| s.name == name)
        .min_by_key(|s| (s.line.abs_diff(near_line), s.line))
}

fn compile_regex(pattern: &str) -> Option<Regex> {
    Regex::new(pattern).ok()
}

fn pick_name_capture<'a>(
    captures: &'a regex::Captures<'a>,
    indices: &[usize],
) -> Option<regex::Match<'a>> {
    for index in indices {
        if let Some(m) = captures.get(*index) {
            if !m.as_str().is_empty() {
                return Some(m);
            }
        }
    }
    None
}

fn push_unique(
    symbols: &mut Vec<UnifiedSymbolDefinition>,
    seen: &mut HashSet<String>,
    symbol: UnifiedSymbolDefinition,
) {
    let key = format!("{}:{}:{}", symbol.name, symbol.line, symbol.column);
    if seen.insert(key) {
        symbols.push(symbol);
    }
}

pub(crate) mod positions;
use positions::{byte_to_column, identifier_at_position, iter_lines, line_start_offsets};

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
            | "else"
            | "case"
            | "default"
            | "break"
            | "continue"
            | "throw"
            | "try"
            | "finally"
            | "do"
            | "goto"
    )
}

// ── LSP-based provider ────────────────────────────────────────────────

mod lsp;
pub(crate) use lsp::{lsp_markdown_to_plain, parse_lsp_locations};

// ── AST-based provider (tree-sitter) ──────────────────────────────────

mod ast;
#[cfg(test)]
mod declaration_tests;
use tree_sitter::Language;

struct AstLanguageConfig {
    language_id: &'static str,
    language_fn: fn() -> Language,
    import_kinds: &'static [&'static str],
    kind_map: &'static [(&'static str, u64)],
}

// ── Unified symbol resolver (LSP → AST → Regex fallback) ────────────

pub fn resolve_symbols(
    language_id: String,
    path: String,
    content: String,
) -> Result<Vec<UnifiedSymbolDefinition>, String> {
    let providers = language_providers(&language_id)?;
    if providers.is_empty() {
        return Err(format!("{language_id} 无可用 SymbolProvider"));
    }

    let mut last_error = String::new();
    for provider in &providers {
        match provider.extract_symbols(&path, &content) {
            // A successful empty parse (for example a comment-only file)
            // is authoritative. Only parser failures need the regex fallback.
            Ok(symbols) if !symbols.is_empty() || provider.source() == SymbolSource::Ast => {
                return Ok(symbols);
            }
            Ok(_) => {
                last_error = format!("{} 返回空符号列表", provider.provider_name());
            }
            Err(err) => {
                last_error = err;
            }
        }
    }

    Err(format!(
        "{language_id} 所有 Provider 均无法提取符号: {last_error}"
    ))
}

pub fn resolve_symbol_hover(
    language_id: String,
    path: String,
    content: String,
    line: usize,
    character: usize,
) -> Result<Option<HoverResult>, String> {
    let providers = language_providers(&language_id)?;
    for provider in &providers {
        if let Ok(Some(result)) = provider.hover(&path, &content, line, character) {
            return Ok(Some(result));
        }
    }
    Ok(None)
}

pub fn resolve_symbol_definition(
    language_id: String,
    path: String,
    content: String,
    line: usize,
    character: usize,
) -> Result<Vec<SymbolLocation>, String> {
    let providers = language_providers(&language_id)?;
    for provider in &providers {
        match provider.definition(&path, &content, line, character) {
            Ok(locs) if !locs.is_empty() => return Ok(locs),
            Ok(_) => continue,
            Err(_) => continue,
        }
    }
    Ok(Vec::new())
}

pub fn resolve_symbol_references(
    language_id: String,
    path: String,
    content: String,
    line: usize,
    character: usize,
) -> Result<Vec<SymbolLocation>, String> {
    let providers = language_providers(&language_id)?;
    for provider in &providers {
        match provider.references(&path, &content, line, character) {
            Ok(locs) if !locs.is_empty() => return Ok(locs),
            Ok(_) => continue,
            Err(_) => continue,
        }
    }
    Ok(Vec::new())
}

mod languages;
pub use languages::register_default_providers;

#[cfg(test)]
mod symbol_resolution_tests {
    use super::*;

    #[test]
    fn fallback_patterns_capture_identifiers_instead_of_modifiers() {
        register_default_providers();
        let cases = [
            ("typescript", "export abstract class Widget {}\nexport async function run() {}\nconst answer = 42;", vec!["Widget", "run", "answer"]),
            ("ruby", "def self.run()", vec!["run"]),
            ("php", "final class Widget {}\npublic static function run() {}", vec!["Widget","run"]),
            ("kotlin", "data class Widget()\nsuspend fun run() {}\nval answer = 42", vec!["Widget","run","answer"]),
            ("dart", "abstract class Widget {}\nstatic int run() {}\nfinal int answer = 42;", vec!["Widget","run","answer"]),
            ("sql", "create function getter()", vec!["getter"]),
            ("java", "public class 组件 {}\npublic int 求和() {}", vec!["组件","求和"]),
        ];
        let mut wrong = Vec::new();
        for (language, text, expected) in cases {
            let provider = registry()
                .read()
                .unwrap()
                .providers_for_language(language)
                .into_iter()
                .find(|p| p.source() == SymbolSource::Regex)
                .unwrap()
                .clone();
            let symbols = provider.extract_symbols("", text).unwrap();
            let names = symbols.iter().map(|s| s.name.as_str()).collect::<Vec<_>>();
            if names != expected || (language == "sql" && symbols[0].kind != 12) {
                wrong.push((
                    language,
                    symbols.into_iter().map(|s| s.name).collect::<Vec<_>>(),
                ));
            }
        }
        assert!(wrong.is_empty(), "{wrong:?}");
    }

    fn symbol(name: &str, line: usize) -> UnifiedSymbolDefinition {
        UnifiedSymbolDefinition {
            name: name.to_string(),
            kind: 1,
            signature: format!("fn {name}()"),
            detail: String::new(),
            line,
            column: 1,
            end_column: 4,
            container_name: None,
            exported: false,
            symbol_source: SymbolSource::Regex,
        }
    }

    // 回归 #14：同名符号（重载/多作用域）必须就近解析，而不是取解析顺序首个。
    #[test]
    fn nearest_symbol_prefers_declaration_closest_to_reference_line() {
        let symbols = vec![symbol("foo", 10), symbol("foo", 40), symbol("bar", 30)];

        let near_first = nearest_symbol(&symbols, "foo", 12).expect("foo should resolve");
        assert_eq!(near_first.line, 10, "引用靠近第一个声明时应解析到它");

        let near_second = nearest_symbol(&symbols, "foo", 38).expect("foo should resolve");
        assert_eq!(near_second.line, 40, "引用靠近第二个声明时应解析到它（旧实现取 10）");

        let tie = nearest_symbol(&symbols, "foo", 25).expect("foo should resolve");
        assert_eq!(tie.line, 10, "距离平局时取更靠前（更早声明）者");

        assert!(nearest_symbol(&symbols, "missing", 20).is_none());
    }

    // 回归 #14 集成：regex provider 的 definition 对同一文件内两个同名函数，
    // 按引用位置就近返回目标声明（行号 0 基，LSP 语义）。
    #[test]
    fn regex_provider_definition_resolves_nearest_same_named_symbol() {
        let provider = RegexSymbolProvider::new(LanguagePatterns {
            language_id: "python",
            type_regex: None,
            callable_regex: Some(r"^\s*def\s+(\w+)\s*\("),
            variable_regex: None,
            import_regex: None,
            kind_map: HashMap::new(),
        });
        let content = "def foo(): # first\n    pass\n\n\ndef foo(): # second\n    return 2\n";

        // 引用第二个 foo（第 4 行，0 基）→ 应定位到第 4 行声明
        let defs = provider
            .definition("test.py", content, 4, 5)
            .expect("definition should succeed");
        assert_eq!(defs.len(), 1);
        assert_eq!(defs[0].line, 4, "应定位到第 4 行的 foo（旧实现返回第 0 行）");

        // 引用第一个 foo（第 0 行）→ 定位到第 0 行
        let defs = provider
            .definition("test.py", content, 0, 5)
            .expect("definition should succeed");
        assert_eq!(defs[0].line, 0);

        // hover 同样就近
        let hover = provider
            .hover("test.py", content, 4, 5)
            .expect("hover should succeed")
            .expect("hover should find symbol");
        assert!(
            hover.contents.contains("second"),
            "hover 应命中就近声明: {}",
            hover.contents
        );
    }
}

#[cfg(test)]
mod syntax_check_tests {
    use super::*;

    #[test]
    fn ast_symbols_use_the_identifier_utf16_range() {
        register_default_providers();
        let provider = registry()
            .read()
            .unwrap()
            .providers_for_language("typescript")
            .into_iter()
            .find(|provider| provider.source() == SymbolSource::Ast)
            .unwrap()
            .clone();
        let prefix = "/* 🚀 */ function ";
        let content = format!("{prefix}求和() {{\r\n  return 1;\r\n}}\r\n\"中文🚀\"; 求和();");
        let symbols = provider.extract_symbols("a.ts", &content).unwrap();
        let name = symbols.iter().find(|symbol| symbol.name == "求和").unwrap();
        let expected = prefix.encode_utf16().count();
        assert_eq!(
            (name.line, name.column, name.end_column),
            (0, expected, expected + 2)
        );
        let column = "\"中文🚀\"; ".encode_utf16().count();
        let locations = provider.definition("a.ts", &content, 3, column).unwrap();
        assert_eq!((locations[0].line, locations[0].character), (0, expected));
    }

    #[test]
    fn outlines_find_names_below_language_specific_declaration_nodes() {
        register_default_providers();
        let cases = [
            ("cpp", "int C::answer(int x) { return x; }", "answer"),
            ("cpp", "const char *name() { return \"\"; }", "name"),
            ("python", "answer = 42\n", "answer"),
            ("rust", "fn test() { let answer = 42; }", "answer"),
            ("rust", "impl C { fn new() -> Self { Self } }", "new"),
            ("java", "class C { int answer = 42; }", "answer"),
            ("csharp", "class C { int answer = 42; }", "answer"),
            ("go", "package test\ntype Answer struct {}\n", "Answer"),
            ("go", "package test\nvar answer = 42\n", "answer"),
            (
                "go",
                "package test\nfunc test() { answer := 42 }\n",
                "answer",
            ),
            ("html", "<section>title</section>", "section"),
            ("json", r#"{"answer": 42}"#, "answer"),
            ("kotlin", "fun answer(): Int = 42\n", "answer"),
            ("swift", "func answer() -> Int { 42 }\n", "answer"),
        ];
        let mut missing = Vec::new();
        for (language, text, name) in cases {
            let symbols = extract_file_symbols_for_language(language, text);
            if !symbols.iter().any(|s| s.name == name) {
                missing.push((
                    language,
                    text,
                    symbols.iter().map(|s| s.name.clone()).collect::<Vec<_>>(),
                ));
            }
        }
        assert!(missing.is_empty(), "{missing:?}");
    }

    #[test]
    fn syntax_error_columns_count_utf16_units() {
        register_default_providers();
        let a = check_syntax_for_language("typescript", "\"🚀\"; const x = ;");
        let b = check_syntax_for_language("typescript", "\"xx\"; const x = ;");
        assert!(!a.errors.is_empty());
        assert_eq!(a.errors[0].column, b.errors[0].column);
    }

    #[test]
    fn check_syntax_valid_typescript_has_no_errors() {
        register_default_providers();
        let result =
            check_syntax_for_language("typescript", "const x = 1;\nfunction foo() { return x; }\n");
        assert!(result.supported);
        assert_eq!(result.error_count, 0);
        assert!(result.errors.is_empty());
    }

    #[test]
    fn check_syntax_broken_typescript_reports_errors() {
        register_default_providers();
        let result = check_syntax_for_language("typescript", "const x = ;\nfunction foo( { return x;\n");
        assert!(result.supported);
        assert!(result.error_count > 0);
    }

    #[test]
    fn check_syntax_unsupported_language_is_not_supported() {
        register_default_providers();
        let result = check_syntax_for_language("nonexistent_language_xyz", "some code");
        assert!(!result.supported);
        assert_eq!(result.error_count, 0);
    }

    #[test]
    fn extract_file_symbols_typescript_returns_symbols_with_ranges() {
        register_default_providers();
        let content = "const x = 1;\nfunction getUser() {\n  return x;\n}\n";
        let symbols = extract_file_symbols_for_language("typescript", content);
        assert!(!symbols.is_empty());
        let get_user = symbols.iter().find(|s| s.name == "getUser");
        assert!(get_user.is_some());
        let s = get_user.unwrap();
        assert_eq!(s.line, 2);
        assert!(s.end_line >= 2);
    }

    #[test]
    fn extract_file_symbols_unsupported_language_is_empty() {
        register_default_providers();
        let symbols = extract_file_symbols_for_language("nonexistent_language_xyz", "some code");
        assert!(symbols.is_empty());
    }

    #[test]
    fn check_syntax_valid_sql_has_no_errors() {
        register_default_providers();
        let result = check_syntax_for_language(
            "sql",
            "CREATE TABLE users (\n  id INT PRIMARY KEY,\n  email VARCHAR(255)\n);\n",
        );
        assert!(result.supported);
        assert_eq!(result.error_count, 0);
        assert!(result.errors.is_empty());
    }

    #[test]
    fn check_syntax_broken_sql_reports_errors() {
        register_default_providers();
        let result = check_syntax_for_language("sql", "CREATE TABLE users (id INT;\n");
        assert!(result.supported);
        assert!(result.error_count > 0);
    }

    #[test]
    fn extract_file_symbols_sql_returns_create_statements() {
        register_default_providers();
        let content = "CREATE TABLE users (\n  id INT\n);\nCREATE INDEX idx_users_email ON users(email);\n";
        let symbols = extract_file_symbols_for_language("sql", content);
        let table = symbols.iter().find(|s| s.name == "users");
        assert!(table.is_some(), "expected users table symbol, got: {symbols:?}");
        let table = table.unwrap();
        assert_eq!(table.kind, "create_table");
        assert_eq!(table.line, 1);
        assert!(table.end_line >= 3);
        let index = symbols.iter().find(|s| s.name == "idx_users_email");
        assert!(
            index.is_some(),
            "expected idx_users_email index symbol, got: {symbols:?}"
        );
    }

    #[test]
    fn extract_file_symbols_sql_resolves_qualified_object_reference() {
        register_default_providers();
        let content = "CREATE TABLE public.orders (\n  id INT\n);\n";
        let symbols = extract_file_symbols_for_language("sql", content);
        assert!(
            symbols.iter().any(|s| s.name == "orders"),
            "expected orders table symbol, got: {symbols:?}"
        );
        assert!(
            !symbols.iter().any(|s| s.name == "public.orders"),
            "name should be resolved from object_reference name field, got: {symbols:?}"
        );
    }

    #[test]
    fn extract_file_symbols_sql_resolves_function_and_view() {
        register_default_providers();
        let content =
            "CREATE VIEW active_users AS SELECT * FROM users;\nCREATE FUNCTION inc(x INT) RETURNS INT AS $$ BEGIN RETURN x + 1; END; $$ LANGUAGE plpgsql;\n";
        let symbols = extract_file_symbols_for_language("sql", content);
        assert!(
            symbols.iter().any(|s| s.name == "active_users"),
            "expected active_users view symbol, got: {symbols:?}"
        );
        assert!(
            symbols.iter().any(|s| s.name == "inc"),
            "expected inc function symbol, got: {symbols:?}"
        );
    }
}
