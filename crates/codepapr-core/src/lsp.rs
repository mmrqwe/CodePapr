#![forbid(unsafe_code)]

mod batch;
mod diagnostics;
mod documents;
mod input;
#[cfg(test)]
mod lifecycle_tests;
mod process;
mod requests;
mod scoped;
mod session;
pub use batch::*;
pub use diagnostics::lsp_get_diagnostics;
pub(crate) use diagnostics::workspace_diagnostics;
pub use documents::{lsp_close_document, lsp_open_document, lsp_open_document_with_sink};
#[cfg(test)]
use documents::lsp_close_document_impl;
use process::{LanguageProcess, ServerHandle};
pub(crate) use scoped::{EditDocuments, ScopedDocument};
pub(crate) use session::with_tool_cancellation;
use session::run_lsp_task;
pub use session::LspSession;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::shell::process_tree::{background_command, ProcessTree};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    thread,
    time::{Duration, Instant},
};
use crate::events::EventSink;

use crate::lsp_fallback;
use crate::lsp_managed_tools::{
    bundled_dotnet_root, collect_lsp_inventory, dotnet_binary, ensure_managed_language_server, managed_lsp_commands,
    LspInventory, ManagedLspCommand, ManagedLspProgress,
};
use crate::shared::{read, write};

const LSP_STARTUP_TIMEOUT: Duration = Duration::from_secs(8);
const JAVA_LSP_STARTUP_TIMEOUT: Duration = Duration::from_secs(25);
// 常规语义请求（hover/definition/references/rename/...）单独用更长的超时：大型项目里
// rust-analyzer/clangd/JDTLS 首次索引期间响应经常超过 8 秒，复用启动超时会把"健康但繁忙"
// 的 server 误判为无响应。
const LSP_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const LSP_BATCH_DEADLINE: Duration = Duration::from_secs(12);
const LSP_BATCH_ITEM_TIMEOUT: Duration = Duration::from_secs(8);
const LSP_BATCH_MAX_CONSECUTIVE_TIMEOUTS: usize = 2;

fn remaining_until(deadline: Instant, cap: Duration) -> Option<Duration> {
    let remaining = deadline.checked_duration_since(Instant::now())?;
    if remaining.is_zero() {
        None
    } else {
        Some(cap.min(remaining))
    }
}
const MAX_LSP_REQUEST_BYTES: usize = 1_000_000;
const MAX_LSP_RESPONSE_BYTES: usize = 2_000_000;
const MAX_LSP_QUEUED_MESSAGES: usize = 256;
const MAX_LSP_STDERR_LINES: usize = 80;
const MANAGED_LSP_STATUS_EVENT: &str = "codepapr://lsp-managed-status";

#[derive(Clone, Copy)]
struct LspCommandCandidate {
    command: &'static str,
    args: &'static [&'static str],
}

#[derive(Clone)]
struct ResolvedLspConfig {
    family_key: &'static str,
    candidates: &'static [LspCommandCandidate],
    initialization_options: Option<serde_json::Value>,
}

#[derive(Clone)]
struct ResolvedLspCommandCandidate {
    command: String,
    args: Vec<String>,
    tool_origin: String,
    tool_source: String,
    tool_label: String,
    managed_cache_path: Option<String>,
}

const TYPESCRIPT_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "typescript-language-server",
    args: &["--stdio"],
}];

const HTML_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "vscode-html-language-server",
    args: &["--stdio"],
}];

const CSS_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "vscode-css-language-server",
    args: &["--stdio"],
}];

const JSON_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "vscode-json-language-server",
    args: &["--stdio"],
}];

const YAML_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "yaml-language-server",
    args: &["--stdio"],
}];

const PYTHON_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "pyright-langserver",
    args: &["--stdio"],
}];

const CSHARP_LANGUAGE_SERVER: &[LspCommandCandidate] = &[
    LspCommandCandidate {
        command: "csharp-ls",
        args: &[],
    },
    LspCommandCandidate {
        command: "omnisharp",
        args: &["-lsp"],
    },
    LspCommandCandidate {
        command: "OmniSharp",
        args: &["-lsp"],
    },
];

const SWIFT_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "sourcekit-lsp",
    args: &[],
}];

const SQL_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "sqls",
    args: &[],
}];

const MARKDOWN_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "marksman",
    args: &["server"],
}];

const JAVA_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "jdtls",
    args: &[],
}];

const CPP_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "clangd",
    args: &[],
}];

const SHELL_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "bash-language-server",
    args: &["start"],
}];

const RUST_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "rust-analyzer",
    args: &[],
}];

const GO_LANGUAGE_SERVER: &[LspCommandCandidate] = &[LspCommandCandidate {
    command: "gopls",
    args: &[],
}];

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LspServerStatus {
    pub language_id: String,
    pub server_family: String,
    pub running: bool,
    pub command: String,
    pub tool_origin: String,
    pub tool_source: String,
    pub tool_label: String,
    pub managed_cache_path: Option<String>,
    pub pid: Option<u32>,
    pub open_documents: usize,
    pub stderr_tail: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct LspAvailabilityInfo {
    pub language_id: String,
    pub available: bool,
    pub running: bool,
    pub tool_origin: Option<String>,
    pub tool_source: Option<String>,
    pub server_status: Option<LspServerStatus>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedLspStatusEvent {
    pub workspace_path: String,
    pub language_id: String,
    pub phase: String,
    pub tool_label: String,
    pub detail: String,
    pub cache_path: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspResponse {
    pub message: Value,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspDiagnosticsResponse {
    pub diagnostics: HashMap<String, Value>,
}

struct ManagedLspServer {
    server_family: String,
    command: String,
    args: Vec<String>,
    tool_origin: String,
    tool_source: String,
    tool_label: String,
    managed_cache_path: Option<String>,
    child: Arc<LanguageProcess>,
    stdin: input::Input,
    messages: Arc<Mutex<VecDeque<Value>>>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    open_documents: HashMap<String, documents::OpenDocument>,
    document_version: i32,
    diagnostics_by_uri: HashMap<String, Value>,
    next_id: u64,
    pending_responses: requests::Pending,
}

type SharedLspServer = Arc<ServerHandle>;

const LSP_DISABLED_MARKER: &str = "CODEPAPR_LSP_DISABLED";
const KNOWN_LSP_FAMILIES: &[&str] = &[
    "typescript",
    "html",
    "css",
    "json",
    "yaml",
    "python",
    "csharp",
    "java",
    "cpp",
    "shellscript",
    "rust",
    "go",
    "swift",
    "sql",
    "markdown",
];

fn is_family_disabled(language_id: &str) -> bool {
    let Some(family) = lsp_server_family(language_id) else {
        return false;
    };
    LspSession::current().disabled
        .lock()
        .map(|set| set.contains(family))
        .unwrap_or(false)
}

fn require_active_language(language_id: &str) -> Result<(), String> {
    session::check_tool_cancellation()?;
    if LspSession::stopped() {
        return Err("LSP server 已停止".into());
    }
    if is_family_disabled(language_id) {
        return Err(lsp_disabled_message(language_id));
    }
    Ok(())
}

fn is_lsp_disabled_error(err: &str) -> bool {
    err.contains(LSP_DISABLED_MARKER)
}

fn lsp_disabled_message(language_id: &str) -> String {
    format!("{LSP_DISABLED_MARKER}: `{language_id}` 已在设置中关闭")
}

fn stop_servers_for_family(family: &str) {
    let suffix = format!("::{family}");
    lsp_fallback::stop_family(family);
    let keys: Vec<String> = LspSession::current().servers
        .read()
        .ok()
        .map(|servers| {
            servers
                .keys()
                .filter(|key| key.ends_with(&suffix))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    for key in keys {
        if let Some((workspace, _)) = key.rsplit_once("::") {
            let _ = lsp_stop_server_impl(workspace, family);
        }
    }
}

fn running_family_ids() -> HashSet<String> {
    LspSession::current().servers
        .read()
        .ok()
        .map(|servers| {
            servers
                .keys()
                .filter_map(|key| key.rsplit_once("::").map(|(_, family)| family.to_string()))
                .collect()
        })
        .unwrap_or_default()
}

/// 每个 server key 的创建锁：并发请求同一 workspace::family 时，查找→启动→
/// 插入序列必须串行化，否则两个线程各自 spawn 一个真实 LSP 进程，后插入者
/// 顶掉先插入者，被顶掉的进程脱离注册表成为永久孤儿。
fn lsp_creation_lock(key: &str) -> Arc<Mutex<()>> {
    let session = LspSession::current();
    let mut map = crate::shared::lock(&session.creation);
    if let Some(gate) = map.get(key).and_then(std::sync::Weak::upgrade) {
        return gate;
    }
    map.retain(|_, gate| gate.strong_count() > 0);
    let gate = Arc::new(Mutex::new(()));
    map.insert(key.to_string(), Arc::downgrade(&gate));
    gate
}

fn wait_for_start_slot(gate: &Mutex<()>) -> Result<std::sync::MutexGuard<'_, ()>, String> {
    let poisoned = || "LSP server 创建锁已不可用".to_string();
    if !session::check_tool_cancellation()? {
        return gate.lock().map_err(|_| poisoned());
    }
    loop {
        session::check_tool_cancellation()?;
        if LspSession::stopped() {
            return Err("LSP server 已停止".into());
        }
        match gate.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(_)) => return Err(poisoned()),
            Err(std::sync::TryLockError::WouldBlock) => thread::sleep(Duration::from_millis(25)),
        }
    }
}

fn lock_server<'a>(
    server: &'a SharedLspServer,
) -> Result<std::sync::MutexGuard<'a, ManagedLspServer>, String> {
    server.state
        .lock()
        .map_err(|_| "LSP server 实例锁定失败".to_string())
}

fn lookup_server_handle(workspace_path: &str, language_id: &str) -> Option<SharedLspServer> {
    LspSession::current().servers.read().ok().and_then(|servers| {
        servers
            .get(&server_key(workspace_path, language_id))
            .cloned()
    })
}

fn remove_server_handle(workspace_path: &str, language_id: &str) -> Option<SharedLspServer> {
    LspSession::current().servers
        .write()
        .ok()
        .and_then(|mut servers| servers.remove(&server_key(workspace_path, language_id)))
}

fn discard_stale_server(workspace_path: &str, language_id: &str, stale: &SharedLspServer) {
    let key = server_key(workspace_path, language_id);
    if let Ok(mut servers) = LspSession::current().servers.write() {
        if servers.get(&key).is_some_and(|server| Arc::ptr_eq(server, stale)) {
            servers.remove(&key);
        }
    }
}

fn insert_server_handle(
    workspace_path: &str,
    language_id: &str,
    server: SharedLspServer,
) -> Result<(), String> {
    let session = LspSession::current();
    let mut servers = session.servers
        .write()
        .map_err(|_| "LSP server registry 已不可用".to_string())?;
    require_active_language(language_id)?;
    servers.insert(server_key(workspace_path, language_id), server);
    Ok(())
}

fn canonical_workspace(workspace_path: &str) -> Result<PathBuf, String> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return Err("workspace_path 不能为空".to_string());
    }
    let path = PathBuf::from(trimmed);
    if path.components().any(|part| part == Component::ParentDir) {
        return Err("workspace_path 包含非法路径遍历".to_string());
    }
    if !path.exists() {
        return Err("工作区不存在".to_string());
    }
    let canonical = path
        .canonicalize()
        .map_err(|err| format!("无法访问工作区: {err}"))?;
    if !canonical.is_dir() {
        return Err("工作区路径不是文件夹".to_string());
    }
    Ok(canonical)
}

fn live_workspace(workspace_path: &str, language_id: &str) -> Result<PathBuf, String> {
    canonical_workspace(workspace_path).inspect_err(|_| {
        // There is no valid document URI to close after a project is moved.
        // A new project reusing this path must not inherit the old contents.
        lsp_fallback::stop_server(workspace_path, language_id);
        if let Some(server) = remove_server_handle(workspace_path, language_id) {
            server.child.stop();
        }
    })
}

pub(crate) fn normalize_relative_path(relative_path: &str) -> Result<PathBuf, String> {
    let raw = relative_path.trim();
    if raw.is_empty() {
        return Err("文件路径不能为空".to_string());
    }

    let mut normalized = PathBuf::new();
    for component in Path::new(raw).components() {
        match component {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err("拒绝访问项目文件夹之外的路径".to_string());
            }
        }
    }

    if normalized.as_os_str().is_empty() {
        return Err("文件路径不能为空".to_string());
    }
    Ok(normalized)
}

fn percent_encode_path(path: &str) -> String {
    let mut result = String::with_capacity(path.len());
    for byte in path.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' | b'/' | b':' => {
                result.push(byte as char)
            }
            _ => {
                result.push('%');
                result.push_str(&format!("{byte:02X}"));
            }
        }
    }
    result
}

fn strip_windows_unc_prefix(path: &str) -> String {
    let normalized = if cfg!(unix) && path.starts_with('/') {
        path.to_string()
    } else {
        path.replace('\\', "/")
    };
    if let Some(rest) = normalized.strip_prefix("//?/") {
        if rest.len() >= 2 && rest.as_bytes()[1] == b':' {
            return rest.to_string();
        }
        if let Some(unc) = rest.strip_prefix("UNC/") {
            return format!("//{unc}");
        }
    }
    normalized
}

fn strip_leading_slash(path: &str) -> &str {
    path.strip_prefix('/').unwrap_or(path)
}

fn is_unc_path(path: &str) -> bool {
    path.starts_with("//") && !path.starts_with("//?/") && path.len() > 2 && path[2..].contains('/')
}

pub(crate) fn path_to_file_uri(path_str: &str) -> String {
    let path_str = strip_windows_unc_prefix(path_str);
    if is_unc_path(&path_str) {
        return format!("file:{}", percent_encode_path(&path_str));
    }
    let normalized = strip_leading_slash(&path_str);
    #[cfg(windows)]
    if normalized.as_bytes().get(1) == Some(&b':') && normalized.as_bytes()[0].is_ascii_alphabetic() {
        let drive = normalized[..1].to_ascii_uppercase();
        return format!("file:///{drive}{}", percent_encode_path(&normalized[1..]));
    }
    format!("file:///{}", percent_encode_path(normalized))
}

pub(crate) fn file_uri_for(workspace: &Path, relative_path: &str) -> Result<String, String> {
    let relative = normalize_relative_path(relative_path)?;
    let target = workspace.join(relative);
    Ok(path_to_file_uri(&target.to_string_lossy()))
}

/// Some analyzers return file:///c%3A/... for file:///C:/....
/// Use the same encoding as didOpen, retaining the case of every file name.
fn canonical_file_uri(raw: &str) -> Option<String> {
    let url = url::Url::parse(raw).ok()?;
    if url.scheme() != "file" || url.query().is_some() || url.fragment().is_some() {
        return None;
    }
    let path = url.to_file_path().ok()?;
    Some(path_to_file_uri(path.to_str()?))
}

fn normalize_message_uri(message: &mut Value, pointer: &str) {
    if let Some(Value::String(raw)) = message.pointer_mut(pointer) {
        if let Some(uri) = canonical_file_uri(raw) {
            *raw = uri;
        }
    }
}

fn detect_python_path() -> Option<String> {
    // 探测要 spawn python 子进程：整个进程生命周期只做一次并缓存结果。
    // 旧实现在每次 registry 查/插/删（server_key → lsp_server_family →
    // lsp_server_config）都为 Python 重新 spawn 一遍。
    static PYTHON_PATH: OnceLock<Option<String>> = OnceLock::new();
    PYTHON_PATH
        .get_or_init(detect_python_path_uncached)
        .clone()
}

fn detect_python_path_uncached() -> Option<String> {
    #[cfg(target_os = "windows")]
    let primary_candidates: &[&str] = &["python", "py", "python3"];
    #[cfg(not(target_os = "windows"))]
    let primary_candidates: &[&str] = &["python3", "python"];

    for candidate in primary_candidates {
        if let Ok(output) = background_command(candidate)
            .arg("-c")
            .arg("import sys; print(sys.executable)")
            .output()
        {
            if output.status.success() {
                let path = String::from_utf8_lossy(&output.stdout).trim().to_string();
                if !path.is_empty() {
                    return Some(path);
                }
            }
        }
    }

    #[cfg(not(target_os = "windows"))]
    for base in &[
        "/usr/local/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/bin/python3",
    ] {
        let path = std::path::Path::new(base);
        if path.is_file() {
            return Some(base.to_string());
        }
    }

    #[cfg(target_os = "windows")]
    {
        for base in &[
            "C:\\Python311\\python.exe",
            "C:\\Python312\\python.exe",
            "C:\\Python313\\python.exe",
        ] {
            let path = std::path::Path::new(base);
            if path.is_file() {
                return Some(base.to_string());
            }
        }
        if let Ok(localappdata) = std::env::var("LOCALAPPDATA") {
            for name in &[
                "Programs\\Python\\Python311\\python.exe",
                "Programs\\Python\\Python312\\python.exe",
                "Programs\\Python\\Python313\\python.exe",
                "Microsoft\\WindowsApps\\python.exe",
                "Microsoft\\WindowsApps\\python3.exe",
            ] {
                let path = std::path::Path::new(&localappdata).join(name);
                if path.is_file() {
                    return Some(path.to_string_lossy().to_string());
                }
            }
        }
    }

    None
}

fn python_initialization_options() -> Option<serde_json::Value> {
    let python_path = detect_python_path()?;
    Some(json!({
        "settings": {
            "python": {
                "pythonPath": python_path,
                "analysis": {
                    "typeCheckingMode": "basic"
                }
            }
        }
    }))
}

fn load_pyright_project_config(workspace: &Path) -> Option<serde_json::Value> {
    let pyrightconfig = workspace.join("pyrightconfig.json");
    if let Ok(content) = fs::read_to_string(&pyrightconfig) {
        if let Ok(config) = serde_json::from_str::<serde_json::Value>(&content) {
            return Some(config);
        }
    }
    let pyproject = workspace.join("pyproject.toml");
    if let Ok(content) = fs::read_to_string(&pyproject) {
        if let Ok(toml_val) = content.parse::<toml::Value>() {
            if let Some(pyright) = toml_val.get("tool").and_then(|t| t.get("pyright")) {
                if let Ok(config) = serde_json::to_value(pyright) {
                    return Some(config);
                }
            }
        }
    }
    None
}

fn rust_initialization_options() -> Option<serde_json::Value> {
    Some(json!({
        "checkOnSave": true,
        "diagnostics": { "enable": true },
    }))
}

fn find_solution_in_workspace(workspace: &Path) -> Option<String> {
    let entries = std::fs::read_dir(workspace).ok()?;
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.extension().is_some_and(|ext| ext == "sln") {
            return path.to_str().map(|s| s.to_string());
        }
    }
    None
}

fn workspace_initialization_options(
    language_id: &str,
    workspace: &Path,
    config: &ResolvedLspConfig,
) -> Option<serde_json::Value> {
    match language_id {
        "csharp" => {
            let solution = find_solution_in_workspace(workspace)?;
            let mut opts = json!({ "solutionPath": solution });
            if let Some(Value::Object(base)) = &config.initialization_options {
                if let Value::Object(ref mut map) = opts {
                    for (key, value) in base {
                        map.insert(key.clone(), value.clone());
                    }
                }
            }
            Some(opts)
        }
        "python" => {
            // 惰性计算：只在真正启动 server（start_server）时探测解释器路径。
            let mut opts = python_initialization_options().unwrap_or_default();
            if let (Some(Value::Object(project)), Some(Value::Object(analysis))) = (
                load_pyright_project_config(workspace),
                opts.pointer_mut("/settings/python/analysis"),
            ) {
                analysis.extend(project);
            }
            Some(opts)
        }
        _ => config.initialization_options.clone(),
    }
}

fn lsp_server_config(language_id: &str) -> Option<ResolvedLspConfig> {
    match language_id {
        "typescript" | "typescriptreact" | "javascript" | "javascriptreact" => {
            Some(ResolvedLspConfig {
                family_key: "typescript",
                candidates: TYPESCRIPT_LANGUAGE_SERVER,
                initialization_options: None,
            })
        }
        "html" => Some(ResolvedLspConfig {
            family_key: "html",
            candidates: HTML_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "css" | "scss" | "less" => Some(ResolvedLspConfig {
            family_key: "css",
            candidates: CSS_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "json" | "jsonc" => Some(ResolvedLspConfig {
            family_key: "json",
            candidates: JSON_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "yaml" => Some(ResolvedLspConfig {
            family_key: "yaml",
            candidates: YAML_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        // initialization_options 保持 None（静态）：python 的选项需要 spawn
        // 子进程探测解释器路径，推迟到 start_server 的
        // workspace_initialization_options 里才算，避免每次 registry 操作都探测。
        "python" => Some(ResolvedLspConfig {
            family_key: "python",
            candidates: PYTHON_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "csharp" => Some(ResolvedLspConfig {
            family_key: "csharp",
            candidates: CSHARP_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "java" => Some(ResolvedLspConfig {
            family_key: "java",
            candidates: JAVA_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "c" | "cpp" => Some(ResolvedLspConfig {
            family_key: "cpp",
            candidates: CPP_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "shellscript" => Some(ResolvedLspConfig {
            family_key: "shellscript",
            candidates: SHELL_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "rust" => Some(ResolvedLspConfig {
            family_key: "rust",
            candidates: RUST_LANGUAGE_SERVER,
            initialization_options: rust_initialization_options(),
        }),
        "go" => Some(ResolvedLspConfig {
            family_key: "go",
            candidates: GO_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "swift" => Some(ResolvedLspConfig {
            family_key: "swift",
            candidates: SWIFT_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "sql" => Some(ResolvedLspConfig {
            family_key: "sql",
            candidates: SQL_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        "markdown" => Some(ResolvedLspConfig {
            family_key: "markdown",
            candidates: MARKDOWN_LANGUAGE_SERVER,
            initialization_options: None,
        }),
        _ => None,
    }
}

fn lsp_server_family(language_id: &str) -> Option<&'static str> {
    lsp_server_config(language_id).map(|config| config.family_key)
}

fn content_length(header: &str) -> Result<usize, String> {
    for line in header.lines() {
        let Some((name, value)) = line.split_once(':') else {
            continue;
        };
        if name.eq_ignore_ascii_case("content-length") {
            return value
                .trim()
                .parse::<usize>()
                .map_err(|err| format!("无法解析 LSP Content-Length: {err}"));
        }
    }
    Err("LSP 响应缺少 Content-Length".to_string())
}

fn read_lsp_message(reader: &mut dyn Read) -> Result<Value, String> {
    let mut header = Vec::new();
    let mut byte = [0_u8; 1];
    loop {
        reader
            .read_exact(&mut byte)
            .map_err(|err| format!("读取 LSP 响应头失败: {err}"))?;
        header.push(byte[0]);
        if header.ends_with(b"\r\n\r\n") {
            break;
        }
        if header.len() > 8192 {
            return Err("LSP 响应头过长".to_string());
        }
    }

    let header_text = String::from_utf8_lossy(&header);
    let len = content_length(&header_text)?;
    if len > MAX_LSP_RESPONSE_BYTES {
        return Err(format!("LSP 响应超过上限 {MAX_LSP_RESPONSE_BYTES} bytes"));
    }

    let mut body = vec![0_u8; len];
    reader
        .read_exact(&mut body)
        .map_err(|err| format!("读取 LSP 响应正文失败: {err}"))?;
    serde_json::from_slice::<Value>(&body).map_err(|err| format!("解析 LSP JSON 失败: {err}"))
}

fn push_lsp_message(queue: &Arc<Mutex<VecDeque<Value>>>, mut message: Value) {
    if message.get("method").and_then(Value::as_str) == Some("textDocument/publishDiagnostics") {
        normalize_message_uri(&mut message, "/params/uri");
    }
    let Ok(mut messages) = queue.lock() else {
        return;
    };
    if messages.len() >= MAX_LSP_QUEUED_MESSAGES {
        messages.pop_front();
    }
    messages.push_back(message);
}

fn push_stderr_line(queue: &Arc<Mutex<VecDeque<String>>>, line: String) {
    let trimmed = line.trim();
    if trimmed.is_empty() {
        return;
    }

    let Ok(mut stderr_tail) = queue.lock() else {
        return;
    };
    if stderr_tail.len() >= MAX_LSP_STDERR_LINES {
        stderr_tail.pop_front();
    }
    stderr_tail.push_back(trimmed.to_string());
}

/// 为 server→client 请求构造回复。未知方法统一回 result: null，
/// 保证服务器不会永久等待。
fn build_server_request_response(message: &Value) -> Value {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let result = match method {
        // 规范要求对 params.items 每项回一个配置值：全 null 即可，
        // 服务器会退回默认配置而不是卡死。
        "workspace/configuration" => {
            let count = message
                .get("params")
                .and_then(|params| params.get("items"))
                .and_then(Value::as_array)
                .map(|items| items.len())
                .unwrap_or(0);
            Value::Array(vec![Value::Null; count])
        }
        "workspace/applyEdit" => json!({
            "applied": false,
            "failureReason": "client does not apply workspace edits"
        }),
        _ => Value::Null,
    };
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn spawn_lsp_stderr_reader(
    stderr: impl Read + Send + 'static,
    queue: Arc<Mutex<VecDeque<String>>>,
) {
    thread::spawn(move || {
        crate::shell::output::read_output_lines(stderr, |line| push_stderr_line(&queue, line));
    });
}

fn stderr_tail_snapshot(queue: &Arc<Mutex<VecDeque<String>>>) -> Vec<String> {
    queue
        .lock()
        .map(|stderr_tail| stderr_tail.iter().cloned().collect())
        .unwrap_or_default()
}

fn format_stderr_tail(queue: &Arc<Mutex<VecDeque<String>>>) -> String {
    let stderr_tail = stderr_tail_snapshot(queue);
    if stderr_tail.is_empty() {
        String::new()
    } else {
        format!("\n最近 stderr:\n{}", stderr_tail.join("\n"))
    }
}

fn write_lsp_message(writer: &mut impl Write, message: &Value) -> Result<(), String> {
    let body = serde_json::to_vec(message).map_err(|err| format!("序列化 LSP JSON 失败: {err}"))?;
    if body.len() > MAX_LSP_REQUEST_BYTES {
        return Err(format!("LSP 请求超过上限 {MAX_LSP_REQUEST_BYTES} bytes"));
    }
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())
        .map_err(|err| format!("写入 LSP 请求头失败: {err}"))?;
    writer
        .write_all(&body)
        .map_err(|err| format!("写入 LSP 请求正文失败: {err}"))?;
    writer
        .flush()
        .map_err(|err| format!("刷新 LSP stdin 失败: {err}"))
}

fn describe_lsp_error(response: &Value) -> Option<String> {
    let error = response.get("error")?;
    let message = error
        .get("message")
        .and_then(Value::as_str)
        .unwrap_or("未知错误");
    let code = error.get("code").and_then(Value::as_i64);
    let data = error.get("data");
    let mut description = match code {
        Some(code) => format!("{message} (code {code})"),
        None => message.to_string(),
    };
    if let Some(data) = data {
        let rendered = if let Some(text) = data.as_str() {
            text.to_string()
        } else {
            data.to_string()
        };
        if !rendered.trim().is_empty() {
            description.push_str(&format!("\n{rendered}"));
        }
    }
    Some(description)
}

fn command_display(command: &str, args: &[String]) -> String {
    format!("{} {}", command, args.join(" ")).trim().to_string()
}

fn resolved_command_display(candidate: &ResolvedLspCommandCandidate) -> String {
    command_display(&candidate.command, &candidate.args)
}

fn emit_managed_lsp_status(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    language_id: &str,
    progress: ManagedLspProgress,
) {
    if let Some(sink) = sink {
        sink.emit(
            MANAGED_LSP_STATUS_EVENT,
            serde_json::to_value(ManagedLspStatusEvent {
                workspace_path: workspace_path.to_string(),
                language_id: language_id.to_string(),
                phase: progress.phase,
                tool_label: progress.tool_label,
                detail: progress.detail,
                cache_path: progress.cache_path,
            })
            .unwrap_or_default(),
        );
    }
}

fn server_status(language_id: &str, server: &ManagedLspServer) -> LspServerStatus {
    LspServerStatus {
        language_id: language_id.to_string(),
        server_family: server.server_family.clone(),
        running: true,
        command: command_display(&server.command, &server.args),
        tool_origin: server.tool_origin.clone(),
        tool_source: server.tool_source.clone(),
        tool_label: server.tool_label.clone(),
        managed_cache_path: server.managed_cache_path.clone(),
        pid: Some(server.child.id()),
        open_documents: server.open_documents.len(),
        stderr_tail: stderr_tail_snapshot(&server.stderr_tail),
    }
}

fn fallback_server_status(
    language_id: &str,
    workspace_path: &str,
) -> Result<LspServerStatus, String> {
    let snapshot = lsp_fallback::ensure_server(workspace_path, language_id)
        .ok_or_else(|| format!("内建 fallback 不支持该语言: {language_id}"))?;
    Ok(fallback_status(language_id, snapshot))
}

fn fallback_status(
    language_id: &str,
    snapshot: lsp_fallback::FallbackServerSnapshot,
) -> LspServerStatus {
    LspServerStatus {
        language_id: language_id.to_string(),
        server_family: snapshot.server_family,
        running: true,
        command: snapshot.command,
        tool_origin: "builtin".to_string(),
        tool_source: "builtin-fallback".to_string(),
        tool_label: "CodePapr builtin symbols".to_string(),
        managed_cache_path: None,
        pid: None,
        open_documents: snapshot.open_documents,
        stderr_tail: snapshot.stderr_tail,
    }
}

fn resolve_lsp_command_candidates(
    workspace: &Path,
    language_id: &str,
) -> Vec<ResolvedLspCommandCandidate> {
    let mut candidates = managed_lsp_commands(workspace, language_id)
        .into_iter()
        .map(|candidate: ManagedLspCommand| ResolvedLspCommandCandidate {
            command: candidate.command,
            args: candidate.args,
            tool_origin: candidate.tool_origin,
            tool_source: candidate.tool_source,
            tool_label: candidate.tool_label,
            managed_cache_path: candidate.managed_cache_path,
        })
        .collect::<Vec<_>>();

    if let Some(config) = lsp_server_config(language_id) {
        candidates.extend(config.candidates.iter().map(|candidate| {
            ResolvedLspCommandCandidate {
                command: candidate.command.to_string(),
                args: candidate
                    .args
                    .iter()
                    .map(|arg| (*arg).to_string())
                    .collect(),
                tool_origin: "external".to_string(),
                tool_source: "path".to_string(),
                tool_label: candidate.command.to_string(),
                managed_cache_path: None,
            }
        }));
    }

    let mut seen = std::collections::HashSet::new();
    candidates.retain(|candidate| {
        let key = format!("{}::{}", candidate.command, candidate.args.join("\u{1f}"));
        seen.insert(key)
    });
    candidates
}

fn begin_request(
    server: &mut ManagedLspServer,
    method: &str,
    params: &Value,
) -> Result<requests::Response, String> {
    let id = server.next_id;
    server.next_id += 1;
    requests::send(&server.pending_responses, &server.stdin, id, method, params)
}

fn send_request(
    server: &mut ManagedLspServer,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    begin_request(server, method, &params)?
        .wait(method, timeout)
        .and_then(|message| requests::check_response(method, message))
        .map_err(|error| format!("{error}{}", format_stderr_tail(&server.stderr_tail)))
}

fn send_notification(server: &ManagedLspServer, method: &str, params: Value) -> Result<(), String> {
    let message = json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    });
    server.stdin.send(message)
}

static EXPANDED_PATH_CACHE: std::sync::RwLock<Option<String>> = std::sync::RwLock::new(None);

#[cfg(any(target_os = "macos", test))]
fn macos_path_helper_value(output: &str) -> Option<&str> {
    output.lines().find_map(|line| {
        line.strip_prefix("PATH=\"")?.strip_suffix("\"; export PATH;")
    })
}

fn expanded_path() -> String {
    fn compute() -> String {
        let current = std::env::var_os("PATH").unwrap_or_default();
        let mut paths = Vec::new();

        #[cfg(target_os = "macos")]
        {
            if let Ok(output) = std::process::Command::new("/usr/libexec/path_helper")
                .arg("-s")
                .output()
            {
                let stdout = String::from_utf8_lossy(&output.stdout);
                if output.status.success() {
                    if let Some(value) = macos_path_helper_value(&stdout) {
                        paths.extend(std::env::split_paths(value).filter(|path| !path.as_os_str().is_empty()));
                    }
                }
            }
        }

        for path in std::env::split_paths(&current) {
            if !path.as_os_str().is_empty() && !paths.contains(&path) {
                paths.push(path);
            }
        }

        if let Some(home) = std::env::var_os("HOME").filter(|home| !home.is_empty())
            .or_else(|| std::env::var_os("USERPROFILE").filter(|home| !home.is_empty()))
        {
            let home_path = std::path::Path::new(&home);
            #[cfg(target_os = "macos")]
            for path in &mut paths {
                if let Ok(relative) = path.strip_prefix("~") {
                    *path = home_path.join(relative);
                }
            }

            let extras = [
                home_path.join(".cargo/bin"),
                home_path.join(".dotnet/tools"),
                home_path.join("go/bin"),
                home_path.join(".local/bin"),
                home_path.join("miniconda3/bin"),
                home_path.join("anaconda3/bin"),
            ];
            for extra in extras {
                if extra.is_dir() && !paths.contains(&extra) {
                    paths.push(extra);
                }
            }
        }

        #[cfg(target_os = "macos")]
        for directory in ["/opt/homebrew/bin", "/usr/local/bin"] {
            let path = PathBuf::from(directory);
            if path.is_dir() && !paths.contains(&path) {
                paths.push(path);
            }
        }

        std::env::join_paths(&paths)
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| current.to_string_lossy().into_owned())
    }

    if let Some(cached) = read(&EXPANDED_PATH_CACHE).as_ref() {
        return cached.clone();
    }
    let path = compute();
    *write(&EXPANDED_PATH_CACHE) = Some(path.clone());
    path
}

pub fn refresh_expanded_path() {
    write(&EXPANDED_PATH_CACHE).take();
    // PATH 变化可能让此前「命令不存在」的服务器重新可用，清空启动失败负缓存。
    if let Ok(mut failures) = LspSession::current().failures.lock() {
        failures.clear();
    }
}

fn spawn_server_candidate(
    workspace: &Path,
    language_id: &str,
    server_family: &str,
    candidate: &ResolvedLspCommandCandidate,
    initialization_options: Option<&serde_json::Value>,
) -> Result<ManagedLspServer, String> {
    let command = candidate.command.clone();
    let args = candidate.args.clone();

    let mut cmd = background_command(&command);
    cmd.args(&args)
        .current_dir(workspace)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    // 独立进程组：停止 LSP 时 kill_process_tree 才能连后代一起杀。
    // pyright 的 node worker、csharp-ls→dotnet、JDTLS 等都会派生子进程，
    // 只杀直接子进程会留下常驻孤儿占内存。
    crate::shell::process_tree::prepare_new_process_group(&mut cmd);
    if language_id == "csharp" {
        let bundle = if cfg!(windows) && candidate.tool_label == "csharp-ls"
            && candidate.tool_source != "system"
        {
            bundled_dotnet_root().map(|root| root.to_string_lossy().into_owned())
        } else {
            None
        };
        let dotnet_root = bundle.or_else(|| std::env::var("DOTNET_ROOT").ok())
            .or_else(|| std::env::var("DOTNET_INSTALL_DIR").ok())
            .or_else(|| {
                let dotnet_bin = dotnet_binary();
                let output = background_command(dotnet_bin)
                    .args(["--list-runtimes"])
                    .output()
                    .ok()?;
                let stdout = String::from_utf8_lossy(&output.stdout);
                stdout
                    .lines()
                    .filter(|line| line.starts_with("Microsoft.NETCore.App"))
                    .filter_map(|line| {
                        let parts: Vec<&str> = line.split_whitespace().collect();
                        let version = parts.get(1)?.to_string();
                        let path = line.rsplit('[').next()?.trim_end_matches(']');
                        let root = std::path::Path::new(path)
                            .parent()?
                            .parent()?
                            .to_string_lossy()
                            .to_string();
                        Some((version, root))
                    })
                    .max_by(|(va, _), (vb, _)| va.cmp(vb))
                    .map(|(_, root)| root)
            })
            .or_else(|| bundled_dotnet_root().map(|root| root.to_string_lossy().into_owned()));
        if let Some(root) = dotnet_root {
            cmd.env("DOTNET_ROOT", root);
        }
    }
    cmd.env("PATH", expanded_path());
    let child = cmd.spawn().map_err(|err| {
        format!(
            "无法启动 LSP server `{}`: {err}",
            command_display(&command, &args)
        )
    })?;
    let mut tree = ProcessTree::private(child);
    let stdin = tree.child.stdin.take();
    let stdout = tree.child.stdout.take();
    let stderr = tree.child.stderr.take();
    let child = LanguageProcess::new(tree);
    let stdin = stdin.ok_or_else(|| "无法打开 LSP stdin".to_string())?;
    let stdout = stdout.ok_or_else(|| "无法打开 LSP stdout".to_string())?;
    let stderr = stderr.ok_or_else(|| "无法打开 LSP stderr".to_string())?;
    let messages = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
    let pending_responses = requests::Pending::default();
    let stdin = input::Input::new(stdin, &child)?;
    {
        let messages = Arc::clone(&messages);
        let pending = Arc::clone(&pending_responses);
        let stdin = stdin.clone();
        let session = Arc::downgrade(&LspSession::current());
        let process = Arc::downgrade(&child);
        thread::spawn(move || {
            requests::read(stdout, &stdin, &pending, &messages);
            // Broken framing can disconnect a live analyzer. Release its
            // workers and remove only this instance, not its replacement.
            if let Some(process) = process.upgrade() {
                process.stop();
                if let Some(session) = session.upgrade() {
                    write(&session.servers)
                        .retain(|_, handle| !Arc::ptr_eq(&handle.child, &process));
                }
            }
        });
    }
    spawn_lsp_stderr_reader(stderr, Arc::clone(&stderr_tail));

    let mut server = ManagedLspServer {
        server_family: server_family.to_string(),
        command,
        args,
        tool_origin: candidate.tool_origin.clone(),
        tool_source: candidate.tool_source.clone(),
        tool_label: candidate.tool_label.clone(),
        managed_cache_path: candidate.managed_cache_path.clone(),
        child,
        stdin,
        messages,
        stderr_tail,
        open_documents: HashMap::new(),
        document_version: 0,
        diagnostics_by_uri: HashMap::new(),
        next_id: 1,
        pending_responses,
    };

    let root_uri = path_to_file_uri(&workspace.to_string_lossy());
    let mut init_params = json!({
        "processId": std::process::id(),
        "rootUri": root_uri,
        "capabilities": {
            // 注意：这里【没有】声明 general.positionEncodings，因此按 LSP 规范服务器一律使用默认的
            // UTF-16 位置编码。前端（core/src/tool/workspace/languageTools.ts 的 positionToOffset）
            // 正是按 UTF-16（JS 字符串下标）换算偏移的。若在此处加入 positionEncodings（如 utf-8/utf-32），
            // 必须同步修改前端偏移换算，否则含非 ASCII 字符的文件编辑会错位。
            "textDocument": {
                "synchronization": { "didSave": true, "didClose": true },
                "hover": { "contentFormat": ["markdown", "plaintext"] },
                "definition": { "linkSupport": true },
                "references": {},
                "documentSymbol": { "hierarchicalDocumentSymbolSupport": true },
                "completion": { "completionItem": { "snippetSupport": false } },
                "publishDiagnostics": { "relatedInformation": true }
            },
            "workspace": { "workspaceFolders": true }
        },
        "workspaceFolders": [{ "uri": root_uri, "name": "workspace" }]
    });
    if let Some(opts) = initialization_options {
        init_params["initializationOptions"] = opts.clone();
    }
    let startup_timeout = if server_family == "java" {
        JAVA_LSP_STARTUP_TIMEOUT
    } else {
        LSP_STARTUP_TIMEOUT
    };
    send_request(&mut server, "initialize", init_params, startup_timeout)?;
    send_notification(&server, "initialized", json!({}))?;
    if let Some(opts) = initialization_options {
        // workspace/didChangeConfiguration 的 params 必须是 { settings: ... } 形式，
        // 否则严格的服务器（如 rust-analyzer）会因 "missing field `settings`" 直接 panic 退出。
        let payload = json!({ "settings": opts });
        let _ = send_notification(&server, "workspace/didChangeConfiguration", payload);
    }
    push_stderr_line(
        &server.stderr_tail,
        format!(
            "connected {} via {}",
            language_id,
            command_display(&server.command, &server.args)
        ),
    );

    Ok(server)
}

fn start_server(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    language_id: &str,
) -> Result<ManagedLspServer, String> {
    let workspace = canonical_workspace(workspace_path)?;
    let Some(config) = lsp_server_config(language_id) else {
        return Err(format!("暂不支持该语言的 LSP: {language_id}"));
    };

    let mut managed_install_error = None;
    let reporter = sink.map(|s| {
        move |progress: ManagedLspProgress| {
            emit_managed_lsp_status(Some(s), workspace_path, language_id, progress)
        }
    });
    if let Err(err) = ensure_managed_language_server(
        &workspace,
        language_id,
        reporter
            .as_ref()
            .map(|value| value as &dyn Fn(ManagedLspProgress)),
    ) {
        managed_install_error = Some(err);
    }

    let init_opts = workspace_initialization_options(language_id, &workspace, &config);

    let mut failures = Vec::new();
    for candidate in resolve_lsp_command_candidates(&workspace, language_id) {
        require_active_language(language_id)?;
        match spawn_server_candidate(
            &workspace,
            language_id,
            config.family_key,
            &candidate,
            init_opts.as_ref(),
        ) {
            Ok(server) => return Ok(server),
            Err(err) => failures.push(format!("{}: {err}", resolved_command_display(&candidate))),
        }
    }

    if let Some(err) = managed_install_error {
        failures.insert(0, format!("托管安装失败: {err}"));
    }

    Err(format!(
        "无法为 `{language_id}` 启动 LSP。已尝试:\n{}",
        failures.join("\n")
    ))
}

fn server_key(workspace_path: &str, language_id: &str) -> String {
    format!(
        "{}::{}",
        workspace_path,
        lsp_server_family(language_id).unwrap_or(language_id)
    )
}

fn server_is_running(server: &mut ManagedLspServer) -> Result<bool, String> {
    if requests::disconnected(&server.pending_responses) {
        return Ok(false);
    }
    Ok(!server.child.exited()?)
}
// ── LSP 启动失败负缓存 ────────────────────────────────────────────────
// 服务器二进制缺失时（未安装、不在 PATH），旧实现会为每一个文件重新走一遍
// spawn + managed 安装检查，500 文件的项目就是 500 次无意义的尝试。
// 这里按 (workspace::family) 记住「启动失败」一小段时间，期间直接返回同一个
// 错误，让上游快速落到 fallback；TTL 到期或 PATH/托管工具变化后自然重试，
// 保证用户手动安装后能及时被识别。
const LSP_START_FAILURE_TTL: Duration = Duration::from_secs(15);

fn lsp_start_failure_hit(workspace_path: &str, language_id: &str) -> bool {
    let key = server_key(workspace_path, language_id);
    let session = LspSession::current();
    let mut failures = match session.failures.lock() {
        Ok(guard) => guard,
        Err(poisoned) => poisoned.into_inner(),
    };
    if let Some(recorded) = failures.get(&key) {
        if recorded.elapsed() < LSP_START_FAILURE_TTL {
            return true;
        }
        failures.remove(&key);
    }
    false
}

fn lsp_start_failure_record(workspace_path: &str, language_id: &str) {
    let key = server_key(workspace_path, language_id);
    if let Ok(mut failures) = LspSession::current().failures.lock() {
        failures.retain(|_, when| when.elapsed() < LSP_START_FAILURE_TTL);
        failures.insert(key, Instant::now());
    }
}

fn lsp_start_failure_clear(workspace_path: &str, language_id: &str) {
    let key = server_key(workspace_path, language_id);
    if let Ok(mut failures) = LspSession::current().failures.lock() {
        failures.remove(&key);
    }
}

fn ensure_running_server_handle(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    language_id: &str,
) -> Result<SharedLspServer, String> {
    require_active_language(language_id)?;

    // 快路径：已存在且运行中，无需创建锁。
    if let Some(server) = lookup_server_handle(workspace_path, language_id) {
        let mut guard = lock_server(&server)?;
        if server_is_running(&mut guard)? {
            drop(guard);
            return Ok(server);
        }
        drop(guard);
        discard_stale_server(workspace_path, language_id, &server);
    }

    let check_failure = || {
        if lsp_start_failure_hit(workspace_path, language_id) {
            return Err(format!("LSP server `{language_id}` 未启动，最近一次启动失败"));
        }
        Ok(())
    };
    check_failure()?;
    // 慢路径：同一 key 的创建串行化。持锁期间完成 查找→启动→插入，第二个
    // 并发请求在锁上等待，拿到锁后会在注册表里找到第一个已启动的 server。
    // （所有调用方都在 run_lsp_task 的阻塞线程上，持锁安全。）
    let key = server_key(workspace_path, language_id);
    let creation_lock = lsp_creation_lock(&key);
    let _creating = wait_for_start_slot(&creation_lock)?;
    require_active_language(language_id)?;

    if let Some(server) = lookup_server_handle(workspace_path, language_id) {
        let mut guard = lock_server(&server)?;
        if server_is_running(&mut guard)? {
            drop(guard);
            return Ok(server);
        }
        drop(guard);
        discard_stale_server(workspace_path, language_id, &server);
    }

    // Another opener may have completed a failed startup while we waited.
    check_failure()?;
    // Managed installation has already completed or failed by this point.
    // A command in PATH can also fail during initialize. Don't start it for
    // every file. Explicit start / refresh_expanded_path bypass this cache.
    let started = start_server(sink, workspace_path, language_id).inspect_err(|_| {
        if require_active_language(language_id).is_ok() && Path::new(workspace_path).is_dir() {
            lsp_start_failure_record(workspace_path, language_id);
        }
    })?;
    let server = ServerHandle::new(started);
    lsp_start_failure_clear(workspace_path, language_id);
    insert_server_handle(workspace_path, language_id, Arc::clone(&server))?;
    Ok(server)
}

pub fn stop_all_servers() {
    // Never wait for the protocol lock. A server may have stopped reading stdin.
    let session = LspSession::current();
    session.invalidate();
    crate::shared::lock(&session.fallback).clear();
    crate::shared::lock(&session.failures).clear();
    let servers = std::mem::take(&mut *write(&session.servers));
    for server in servers.into_values() {
        server.child.stop();
    }
}

pub async fn lsp_start_server(
    workspace_path: String,
    language_id: String,
) -> Result<LspServerStatus, String> {
    run_lsp_task(move || {
        let sanitized_language_id = language_id.trim().to_lowercase();
        if sanitized_language_id.is_empty() {
            return Err("language_id 不能为空".to_string());
        }
        if sanitized_language_id
            .contains(|c: char| c.is_control() || c == '`' || c == '$' || c == '|' || c == ';')
        {
            return Err(format!("language_id 包含非法字符: {language_id}"));
        }
        let sanitized_workspace = workspace_path.trim().to_string();
        if sanitized_workspace.is_empty() {
            return Err("workspace_path 不能为空".to_string());
        }
        // 显式启动 = 用户意图（可能刚安装好服务器），绕过负缓存。
        live_workspace(&sanitized_workspace, &sanitized_language_id)?;
        lsp_start_failure_clear(&sanitized_workspace, &sanitized_language_id);

        match ensure_running_server_handle(None, &sanitized_workspace, &sanitized_language_id).and_then(
            |server| {
                let server = lock_server(&server)?;
                Ok(server_status(&sanitized_language_id, &server))
            },
        ) {
            Ok(status) => Ok(status),
            Err(err) if !is_lsp_disabled_error(&err) && lsp_fallback::supports_language(&sanitized_language_id) => {
                fallback_server_status(&sanitized_language_id, &sanitized_workspace).map_err(|_| err)
            }
            Err(err) => Err(err),
        }
    }).await
}

fn is_lsp_timeout_error(err: &str) -> bool {
    let lower = err.to_ascii_lowercase();
    err.contains("超时") || lower.contains("timeout") || lower.contains("timed out")
}

pub(crate) fn lsp_query_availability_impl(
    workspace_path: &str,
    language_id: &str,
) -> Result<LspAvailabilityInfo, String> {
    let sanitized_language_id = language_id.trim().to_lowercase();
    if sanitized_language_id.is_empty() {
        return Err("language_id 不能为空".to_string());
    }
    let sanitized_workspace = workspace_path.trim();
    if sanitized_workspace.is_empty() {
        return Err("workspace_path 不能为空".to_string());
    }

    if let Some(handle) = lookup_server_handle(sanitized_workspace, &sanitized_language_id) {
        if let Ok(mut server) = lock_server(&handle) {
            if server_is_running(&mut server).unwrap_or(false) {
                let status = server_status(&sanitized_language_id, &server);
                return Ok(LspAvailabilityInfo {
                    language_id: sanitized_language_id,
                    available: true,
                    running: true,
                    tool_origin: Some(status.tool_origin.clone()),
                    tool_source: Some(status.tool_source.clone()),
                    server_status: Some(status),
                });
            }
        }
    }

    let configured = lsp_server_config(&sanitized_language_id).is_some();
    let fallback = lsp_fallback::supports_language(&sanitized_language_id);
    let mut tool_origin = None;
    let mut tool_source = None;

    if configured {
        if let Ok(workspace) = canonical_workspace(sanitized_workspace) {
            if let Some(candidate) = resolve_lsp_command_candidates(&workspace, &sanitized_language_id)
                .into_iter()
                .next()
            {
                tool_origin = Some(candidate.tool_origin);
                tool_source = Some(candidate.tool_source);
            }
        } else {
            tool_origin = Some("external".to_string());
            tool_source = Some("path".to_string());
        }
    } else if fallback {
        tool_origin = Some("builtin".to_string());
        tool_source = Some("builtin-fallback".to_string());
    }

    Ok(LspAvailabilityInfo {
        language_id: sanitized_language_id,
        available: configured || fallback,
        running: false,
        tool_origin,
        tool_source,
        server_status: None,
    })
}

pub async fn lsp_query_availability(
    workspace_path: String,
    language_id: String,
) -> Result<LspAvailabilityInfo, String> {
    run_lsp_task(move || {
        lsp_query_availability_impl(&workspace_path, &language_id)
    })
    .await
}

pub async fn lsp_request(
    workspace_path: String,
    language_id: String,
    method: String,
    params: Value,
) -> Result<LspResponse, String> {
    run_lsp_task(move || lsp_request_impl(&workspace_path, &language_id, &method, params)).await
}

fn lsp_request_impl(
    workspace_path: &str,
    language_id: &str,
    method: &str,
    mut params: Value,
) -> Result<LspResponse, String> {
    normalize_message_uri(&mut params, "/textDocument/uri");
    if !Path::new(workspace_path).is_dir() {
        live_workspace(workspace_path, language_id)?;
    }
    let server_handle = match ensure_running_server_handle(None, workspace_path, language_id) {
        Ok(h) => Some(h),
        Err(err) if is_lsp_disabled_error(&err) || LspSession::stopped() => return Err(err),
        Err(_) => None,
    };

    let request_result = if let Some(server_handle) = server_handle {
        let message = documents::request_message(
            &server_handle, method, &params, LSP_REQUEST_TIMEOUT, None,
        )?;
        requests::check_response(method, message).map(|message| LspResponse { message })
    } else {
        Err("LSP server 未启动".to_string())
    };

    match request_result {
        Ok(response) => Ok(response),
        Err(err) if lsp_fallback::supports_language(language_id) => {
            let result = lsp_fallback::request(workspace_path, language_id, method, &params)
                .ok_or(err.clone())??;
            Ok(LspResponse {
                message: json!({ "result": result }),
            })
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn lsp_stop_server_impl(
    workspace_path: &str,
    language_id: &str,
) -> Result<bool, String> {
    stop_server(workspace_path, language_id, false)
}

fn stop_server(
    workspace_path: &str,
    language_id: &str,
    only_if_idle: bool,
) -> Result<bool, String> {
    // A start may be initializing its process before it can publish a handle.
    // Serialize only this workspace/family, without holding the registry lock.
    let creation_lock = lsp_creation_lock(&server_key(workspace_path, language_id));
    let _stopping = creation_lock
        .lock()
        .map_err(|_| "LSP server 创建锁已不可用".to_string())?;
    if LspSession::stopped() {
        return Ok(false);
    }
    let fallback = lsp_fallback::stop_server_if(workspace_path, language_id, only_if_idle);
    let handle = if only_if_idle {
        // Fast lookups bypass the creation lock. Check and remove under one
        // registry write so a new editor or tool cannot acquire the old handle.
        let key = server_key(workspace_path, language_id);
        let session = LspSession::current();
        let mut servers = session.servers.write()
            .map_err(|_| "LSP server registry 已不可用".to_string())?;
        if let Some(handle) = servers.get(&key) {
            if Arc::strong_count(handle) > 1
                || !handle.state.try_lock().is_ok_and(|state| state.open_documents.is_empty())
            {
                return Ok(false);
            }
        }
        servers.remove(&key)
    } else {
        remove_server_handle(workspace_path, language_id)
    };
    let Some(handle) = handle else {
        if only_if_idle {
            return Ok(fallback.unwrap_or(false));
        }
        return fallback.ok_or_else(|| "LSP server 未启动".to_string());
    };
    // If a request holds the state lock it may itself be blocked writing
    // to stdin. Only attempt graceful shutdown when the transport is idle.
    if let Ok(mut server) = handle.state.try_lock() {
        if !server_is_running(&mut server)? {
            handle.child.stop();
            return Ok(fallback.unwrap_or(false));
        }
        if send_request(&mut server, "shutdown", json!(null), Duration::from_millis(750)).is_ok() {
            let _ = send_notification(&server, "exit", json!(null));
            thread::sleep(Duration::from_millis(50));
        }
    }
    handle.child.stop();
    Ok(true)
}

pub async fn lsp_stop_server(workspace_path: String, language_id: String) -> Result<bool, String> {
    run_lsp_task(move || lsp_stop_server_impl(&workspace_path, &language_id)).await
}

pub async fn lsp_stop_idle_server(workspace_path: String, language_id: String) -> Result<bool, String> {
    run_lsp_task(move || stop_server(&workspace_path, &language_id, true)).await
}

pub async fn lsp_set_disabled_families(families: Vec<String>) -> Result<(), String> {
    run_lsp_task(move || {
        let sanitized: HashSet<String> = families
            .into_iter()
            .map(|id| id.trim().to_lowercase())
            .filter(|id| KNOWN_LSP_FAMILIES.contains(&id.as_str()))
            .collect();
        let newly_disabled: Vec<String> = {
            let session = LspSession::current();
            let mut guard = session.disabled
                .lock()
                .map_err(|_| "LSP disabled families 锁不可用".to_string())?;
            let previous = std::mem::replace(&mut *guard, sanitized.clone());
            sanitized.difference(&previous).cloned().collect()
        };
        for family in &newly_disabled {
            stop_servers_for_family(family);
        }
        Ok(())
    })
    .await
}

pub async fn lsp_list_components() -> Result<LspInventory, String> {
    run_lsp_task(|| {
        let mut inventory = collect_lsp_inventory();
        let running = running_family_ids();
        let disabled = LspSession::current().disabled
            .lock()
            .map(|set| set.clone())
            .unwrap_or_default();
        for family in &mut inventory.families {
            family.running = running.contains(&family.family_id);
            family.enabled = !disabled.contains(&family.family_id);
        }
        Ok(inventory)
    })
    .await
}

#[cfg(test)]
mod tests;
