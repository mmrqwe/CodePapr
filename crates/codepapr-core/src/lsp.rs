#![forbid(unsafe_code)]

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use crate::shell::process_tree::background_command;
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, ChildStdin, Stdio},
    sync::{
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex, OnceLock, RwLock,
    },
    thread,
    time::{Duration, Instant},
};
use crate::events::EventSink;

use crate::lsp_fallback;
use crate::lsp_managed_tools::{
    bundled_dotnet_root, collect_lsp_inventory, dotnet_binary, ensure_managed_language_server, managed_lsp_commands,
    LspInventory, ManagedLspCommand, ManagedLspProgress,
};
use crate::shared::{child_reap_timeout, read, run_blocking_workspace_task, write};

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
    child: Child,
    stdin: Arc<Mutex<ChildStdin>>,
    messages: Arc<Mutex<VecDeque<Value>>>,
    stderr_tail: Arc<Mutex<VecDeque<String>>>,
    open_documents: HashMap<String, i32>,
    diagnostics_by_uri: HashMap<String, Value>,
    next_id: u64,
    pending_responses: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
}

impl Drop for ManagedLspServer {
    /// 兜底回收：无论走哪条路径（显式 stop、被注册表顶掉、崩溃清理），只要
    /// 结构体被丢弃就必须杀掉并回收子进程。正常 stop 流程已 kill+wait 过时，
    /// 这里重复调用只会得到被忽略的错误，不会有害；但缺了它，被并发顶掉的
    /// LSP 进程会成为永久孤儿进程。
    /// 用进程树击杀（而非只杀直接子进程），避免 pyright node worker、
    /// dotnet 子进程等变孤儿；等待必须有界，drop 绝不能无限阻塞。
    fn drop(&mut self) {
        let _ = crate::shell::process_tree::kill_process_tree(&mut self.child);
        crate::shell::process_tree::wait_for_child_exit(
            &mut self.child,
            child_reap_timeout(),
        );
    }
}

#[allow(dead_code)]
struct CollectedDiagnostics {
    current: Vec<Value>,
    workspace: Vec<Value>,
}

type SharedLspServer = Arc<Mutex<ManagedLspServer>>;

static LSP_SERVERS: OnceLock<RwLock<HashMap<String, SharedLspServer>>> = OnceLock::new();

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

static LSP_DISABLED_FAMILIES: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();

fn lsp_disabled_families() -> &'static Mutex<HashSet<String>> {
    LSP_DISABLED_FAMILIES.get_or_init(|| Mutex::new(HashSet::new()))
}

fn is_family_disabled(language_id: &str) -> bool {
    let Some(family) = lsp_server_family(language_id) else {
        return false;
    };
    lsp_disabled_families()
        .lock()
        .map(|set| set.contains(family))
        .unwrap_or(false)
}

fn is_lsp_disabled_error(err: &str) -> bool {
    err.contains(LSP_DISABLED_MARKER)
}

fn lsp_disabled_message(language_id: &str) -> String {
    format!("{LSP_DISABLED_MARKER}: `{language_id}` 已在设置中关闭")
}

fn stop_servers_for_family(family: &str) {
    let suffix = format!("::{family}");
    let keys: Vec<String> = lsp_servers()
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
    lsp_servers()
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

fn lsp_servers() -> &'static RwLock<HashMap<String, SharedLspServer>> {
    LSP_SERVERS.get_or_init(|| RwLock::new(HashMap::new()))
}

/// 每个 server key 的创建锁：并发请求同一 workspace::family 时，查找→启动→
/// 插入序列必须串行化，否则两个线程各自 spawn 一个真实 LSP 进程，后插入者
/// 顶掉先插入者，被顶掉的进程脱离注册表成为永久孤儿。
static LSP_CREATION_LOCKS: OnceLock<Mutex<HashMap<String, Arc<Mutex<()>>>>> = OnceLock::new();

fn lsp_creation_lock(key: &str) -> Arc<Mutex<()>> {
    let locks = LSP_CREATION_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    match locks.lock() {
        Ok(mut map) => map
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone(),
        Err(poisoned) => poisoned.into_inner().entry(key.to_string())
            .or_insert_with(|| Arc::new(Mutex::new(())))
            .clone(),
    }
}

fn lock_server<'a>(
    server: &'a SharedLspServer,
) -> Result<std::sync::MutexGuard<'a, ManagedLspServer>, String> {
    server
        .lock()
        .map_err(|_| "LSP server 实例锁定失败".to_string())
}

fn lookup_server_handle(workspace_path: &str, language_id: &str) -> Option<SharedLspServer> {
    lsp_servers().read().ok().and_then(|servers| {
        servers
            .get(&server_key(workspace_path, language_id))
            .cloned()
    })
}

fn remove_server_handle(workspace_path: &str, language_id: &str) -> Option<SharedLspServer> {
    lsp_servers()
        .write()
        .ok()
        .and_then(|mut servers| servers.remove(&server_key(workspace_path, language_id)))
}

fn insert_server_handle(
    workspace_path: &str,
    language_id: &str,
    server: SharedLspServer,
) -> Result<(), String> {
    let mut servers = lsp_servers()
        .write()
        .map_err(|_| "LSP server registry 已不可用".to_string())?;
    servers.insert(server_key(workspace_path, language_id), server);
    Ok(())
}

fn canonical_workspace(workspace_path: &str) -> Result<PathBuf, String> {
    let trimmed = workspace_path.trim();
    if trimmed.is_empty() {
        return Err("workspace_path 不能为空".to_string());
    }
    if trimmed.contains("..") {
        return Err("workspace_path 包含非法路径遍历".to_string());
    }
    let path = PathBuf::from(trimmed);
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
    let normalized = path.replace('\\', "/");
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
    format!("file:///{}", percent_encode_path(normalized))
}

pub(crate) fn file_uri_for(workspace: &Path, relative_path: &str) -> Result<String, String> {
    let relative = normalize_relative_path(relative_path)?;
    let target = workspace.join(relative);
    let path_str = target.to_string_lossy().replace('\\', "/");
    Ok(path_to_file_uri(&path_str))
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
            if let Some(project_config) = load_pyright_project_config(workspace) {
                if let Some(analysis) = opts.pointer_mut("/settings/python/analysis") {
                    if let Value::Object(ref mut base_analysis) = *analysis {
                        if let Value::Object(proj) = &project_config {
                            for (key, value) in proj {
                                base_analysis.insert(key.clone(), value.clone());
                            }
                        }
                    }
                }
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

fn push_lsp_message(queue: &Arc<Mutex<VecDeque<Value>>>, message: Value) {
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

fn spawn_lsp_reader(
    stdout: impl Read + Send + 'static,
    queue: Arc<Mutex<VecDeque<Value>>>,
    pending: Arc<Mutex<HashMap<u64, mpsc::Sender<Value>>>>,
    stdin: Arc<Mutex<ChildStdin>>,
) {
    thread::spawn(move || {
        let mut buffered_stdout = std::io::BufReader::new(stdout);
        while let Ok(message) = read_lsp_message(&mut buffered_stdout) {
            let has_method = message.get("method").is_some();
            if let Some(id) = message.get("id").and_then(Value::as_u64) {
                if has_method {
                    // 这是 server→client 请求（workspace/configuration、
                    // window/workDoneProgress/create、client/registerCapability 等）。
                    // 旧实现直接丢弃永不回复：违反协议，且会阻塞等待结果的
                    // 服务器（如 rust-analyzer 等 workspace/configuration）。
                    let response = build_server_request_response(&message);
                    if let Ok(mut writer) = stdin.lock() {
                        let _ = write_lsp_message(&mut writer, &response);
                    }
                    continue;
                }
                if let Ok(mut map) = pending.lock() {
                    if let Some(tx) = map.remove(&id) {
                        let _ = tx.send(message);
                    }
                }
            } else {
                push_lsp_message(&queue, message);
            }
        }
    });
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
        let mut reader = BufReader::new(stderr);
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(0) => break,
                Ok(_) => push_stderr_line(&queue, line.clone()),
                Err(_) => break,
            }
        }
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

fn write_lsp_message(writer: &mut ChildStdin, message: &Value) -> Result<(), String> {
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
    Ok(LspServerStatus {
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
    })
}

fn force_stop_server_process(server: &mut ManagedLspServer) {
    // 进程树击杀：只杀直接子进程会让 LSP 派生的工作进程
    // （pyright node worker、csharp-ls→dotnet、JDTLS 等）变孤儿。
    let _ = crate::shell::process_tree::kill_process_tree(&mut server.child);
    crate::shell::process_tree::wait_for_child_exit(&mut server.child, child_reap_timeout());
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

fn send_request(
    server: &mut ManagedLspServer,
    method: &str,
    params: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let id = server.next_id;
    server.next_id += 1;
    let message = json!({
        "jsonrpc": "2.0",
        "id": id,
        "method": method,
        "params": params,
    });

    let (tx, rx) = mpsc::channel();

    server
        .pending_responses
        .lock()
        .map_err(|_| "LSP pending 表已不可用".to_string())?
        .insert(id, tx);

    {
        let mut stdin = server
            .stdin
            .lock()
            .map_err(|_| "LSP stdin 已不可用".to_string())?;
        write_lsp_message(&mut stdin, &message)?;
    }

    let response = match rx.recv_timeout(timeout) {
        Ok(response) => response,
        Err(RecvTimeoutError::Timeout) => {
            let _ = server
                .pending_responses
                .lock()
                .map_err(|_| "LSP pending 表已不可用".to_string())?
                .remove(&id);
            if let Some(exit_status) = server
                .child
                .try_wait()
                .map_err(|err| format!("检查 LSP 进程状态失败: {err}"))?
            {
                return Err(format!(
                    "LSP 进程已退出 ({exit_status})，请求失败: {method}{}",
                    format_stderr_tail(&server.stderr_tail)
                ));
            }
            return Err(format!("等待 LSP 响应超时: {method}"));
        }
        Err(RecvTimeoutError::Disconnected) => {
            let _ = server
                .pending_responses
                .lock()
                .map_err(|_| "LSP pending 表已不可用".to_string())?
                .remove(&id);
            return Err(format!(
                "LSP reader 已断开，请求失败: {method}{}",
                format_stderr_tail(&server.stderr_tail)
            ));
        }
    };

    let _ = server
        .pending_responses
        .lock()
        .map_err(|_| "LSP pending 表已不可用".to_string())?
        .remove(&id);

    if let Some(description) = describe_lsp_error(&response) {
        return Err(format!("LSP 请求失败: {method}: {description}"));
    }
    Ok(response)
}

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
            diag["severity"] =
                Value::Number(serde_json::Number::from(new_severity));
        }
    }
    params
}

fn collect_publish_diagnostics(
    server: &mut ManagedLspServer,
    uri: &str,
    wait: Duration,
) -> Result<CollectedDiagnostics, String> {
    let started = Instant::now();
    let mut saw_current_diagnostics = false;
    loop {
        let mut drained = Vec::new();
        {
            let mut messages = server
                .messages
                .lock()
                .map_err(|_| "LSP 消息队列已不可用".to_string())?;
            let mut index = 0;
            while index < messages.len() {
                let is_match = messages.get(index).and_then(|message| {
                    if message.get("method").and_then(Value::as_str)
                        != Some("textDocument/publishDiagnostics")
                    {
                        return None;
                    }
                    let params = message.get("params")?;
                    let message_uri = params.get("uri")?.as_str()?;
                    Some((message_uri.to_string(), params.clone()))
                });
                if let Some((message_uri, params)) = is_match {
                    messages.remove(index);
                    drained.push((message_uri, params));
                    continue;
                }
                index += 1;
            }
        }

        for (message_uri, params) in drained {
            if message_uri == uri {
                saw_current_diagnostics = true;
            }
            let params = if server.server_family == "python" {
                downgrade_pyright_diagnostics(params)
            } else {
                params
            };
            server.diagnostics_by_uri.insert(message_uri, params);
        }

        if saw_current_diagnostics || started.elapsed() >= wait {
            let current = server
                .diagnostics_by_uri
                .get(uri)
                .cloned()
                .map(|params| vec![params])
                .unwrap_or_default();
            let workspace = server.diagnostics_by_uri.values().cloned().collect();
            return Ok(CollectedDiagnostics { current, workspace });
        }

        if let Some(exit_status) = server
            .child
            .try_wait()
            .map_err(|err| format!("检查 LSP 进程状态失败: {err}"))?
        {
            return Err(format!(
                "LSP 进程已退出 ({exit_status})，未能返回诊断{}",
                format_stderr_tail(&server.stderr_tail)
            ));
        }
        thread::sleep(Duration::from_millis(25));
    }
}

fn send_notification(server: &ManagedLspServer, method: &str, params: Value) -> Result<(), String> {
    let message = json!({
        "jsonrpc": "2.0",
        "method": method,
        "params": params,
    });
    let mut stdin = server
        .stdin
        .lock()
        .map_err(|_| "LSP stdin 已不可用".to_string())?;
    write_lsp_message(&mut stdin, &message)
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
    if let Ok(mut failures) = lsp_start_failures().lock() {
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
    let mut child = cmd.spawn().map_err(|err| {
        format!(
            "无法启动 LSP server `{}`: {err}",
            command_display(&command, &args)
        )
    })?;

    let stdin = child
        .stdin
        .take()
        .ok_or_else(|| "无法打开 LSP stdin".to_string())?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| "无法打开 LSP stdout".to_string())?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| "无法打开 LSP stderr".to_string())?;
    let messages = Arc::new(Mutex::new(VecDeque::new()));
    let stderr_tail = Arc::new(Mutex::new(VecDeque::new()));
    let pending_responses = Arc::new(Mutex::new(HashMap::new()));
    let stdin = Arc::new(Mutex::new(stdin));
    spawn_lsp_reader(
        stdout,
        Arc::clone(&messages),
        Arc::clone(&pending_responses),
        Arc::clone(&stdin),
    );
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
        diagnostics_by_uri: HashMap::new(),
        next_id: 1,
        pending_responses,
    };

    let workspace_path_str = workspace.to_string_lossy().replace('\\', "/");
    let root_uri = path_to_file_uri(&workspace_path_str);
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
    Ok(server
        .child
        .try_wait()
        .map_err(|err| format!("检查 LSP 状态失败: {err}"))?
        .is_none())
}

// ── LSP 启动失败负缓存 ────────────────────────────────────────────────
// 服务器二进制缺失时（未安装、不在 PATH），旧实现会为每一个文件重新走一遍
// spawn + managed 安装检查，500 文件的项目就是 500 次无意义的尝试。
// 这里按 (workspace::family) 记住「启动失败」一小段时间，期间直接返回同一个
// 错误，让上游快速落到 fallback；TTL 到期或 PATH/托管工具变化后自然重试，
// 保证用户手动安装后能及时被识别。
const LSP_START_FAILURE_TTL: Duration = Duration::from_secs(15);

static LSP_START_FAILURES: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();

fn lsp_start_failures() -> &'static Mutex<HashMap<String, Instant>> {
    LSP_START_FAILURES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn lsp_start_failure_hit(workspace_path: &str, language_id: &str) -> bool {
    let key = server_key(workspace_path, language_id);
    let mut failures = match lsp_start_failures().lock() {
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
    if let Ok(mut failures) = lsp_start_failures().lock() {
        failures.insert(key, Instant::now());
    }
}

fn lsp_start_failure_clear(workspace_path: &str, language_id: &str) {
    let key = server_key(workspace_path, language_id);
    if let Ok(mut failures) = lsp_start_failures().lock() {
        failures.remove(&key);
    }
}

/// 只有「托管安装完全不可用/无需安装」的失败才值得缓存：语言不在托管列表
/// （managed_lsp_commands 为空）意味着本次调用内没有安装动作可做，短时间内
/// 重试必然得到同样的失败。托管语言（如 clangd/JDTLS/csharp 大体积下载中）
/// 不缓存，否则会打断安装流程。
fn lsp_start_failure_cacheable(workspace: &Path, language_id: &str) -> bool {
    managed_lsp_commands(workspace, language_id).is_empty()
}

fn ensure_running_server_handle(
    sink: Option<&dyn EventSink>,
    workspace_path: &str,
    language_id: &str,
) -> Result<SharedLspServer, String> {
    if is_family_disabled(language_id) {
        return Err(lsp_disabled_message(language_id));
    }

    // 快路径：已存在且运行中，无需创建锁。
    if let Some(server) = lookup_server_handle(workspace_path, language_id) {
        let mut guard = lock_server(&server)?;
        if server_is_running(&mut guard)? {
            drop(guard);
            return Ok(server);
        }
        drop(guard);
        let _ = remove_server_handle(workspace_path, language_id);
    }

    if lsp_start_failure_hit(workspace_path, language_id) {
        return Err(format!(
            "LSP server `{language_id}` 最近一次启动失败（负缓存），跳过重试"
        ));
    }

    // 慢路径：同一 key 的创建串行化。持锁期间完成 查找→启动→插入，第二个
    // 并发请求在锁上等待，拿到锁后会在注册表里找到第一个已启动的 server。
    // （所有调用方都在 run_blocking_workspace_task 的阻塞线程上，持锁安全。）
    let key = server_key(workspace_path, language_id);
    let creation_lock = lsp_creation_lock(&key);
    let _creating = creation_lock
        .lock()
        .map_err(|_| "LSP server 创建锁已不可用".to_string())?;

    if let Some(server) = lookup_server_handle(workspace_path, language_id) {
        let mut guard = lock_server(&server)?;
        if server_is_running(&mut guard)? {
            drop(guard);
            return Ok(server);
        }
        drop(guard);
        let _ = remove_server_handle(workspace_path, language_id);
    }

    let started = (|| {
        let workspace = canonical_workspace(workspace_path)?;
        start_server(sink, workspace_path, language_id).map_err(|err| {
            if lsp_start_failure_cacheable(&workspace, language_id) {
                lsp_start_failure_record(workspace_path, language_id);
            }
            err
        })
    })();
    let server = Arc::new(Mutex::new(started?));
    lsp_start_failure_clear(workspace_path, language_id);
    insert_server_handle(workspace_path, language_id, Arc::clone(&server))?;
    Ok(server)
}

pub fn stop_all_servers() {
    if let Ok(mut servers) = lsp_servers().write() {
        for (_, server) in servers.drain() {
            if let Ok(mut server) = server.lock() {
                force_stop_server_process(&mut server);
            }
        }
    }
}

pub async fn lsp_start_server(
    workspace_path: String,
    language_id: String,
) -> Result<LspServerStatus, String> {
    run_blocking_workspace_task(move || {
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
    run_blocking_workspace_task(move || {
        lsp_query_availability_impl(&workspace_path, &language_id)
    })
    .await
}

pub fn lsp_open_document_with_sink(
    sink: Option<&dyn EventSink>,
    workspace_path: String,
    language_id: String,
    relative_path: String,
    content: String,
    version: i32,
    diag_wait_ms: Option<u64>,
) -> Result<LspResponse, String> {
    let workspace = canonical_workspace(&workspace_path)?;
    let uri = file_uri_for(&workspace, &relative_path)?;
    match ensure_running_server_handle(sink, &workspace_path, &language_id).and_then(|server| {
        let mut server = lock_server(&server)?;
        let already_open = server.open_documents.get(&uri).copied();
        if let Some(previous_version) = already_open {
            let next_version = version.max(previous_version + 1);
            send_notification(
                &server,
                "textDocument/didChange",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "version": next_version,
                    },
                    "contentChanges": [{ "text": content }]
                }),
            )?;
            server.open_documents.insert(uri.clone(), next_version);
        } else {
            send_notification(
                &server,
                "textDocument/didOpen",
                json!({
                    "textDocument": {
                        "uri": uri,
                        "languageId": language_id,
                        "version": version,
                        "text": content,
                    }
                }),
            )?;
            server.open_documents.insert(uri.clone(), version);
        }
        if already_open.is_none() {
            // Duration::ZERO 等价于"看一眼当前已到的消息就返回"，诊断通常是异步、
            // 有延迟发布的，首次打开文档时几乎总是拿到空诊断。给一个短暂的真实等待窗口。
            // 批量预热等场景可传 diag_wait_ms=Some(0) 跳过逐文件等待，改在末尾统一收集诊断，
            // 避免 N 个文件累计 N×300ms 的阻塞。None 时沿用默认 300ms。
            let wait = Duration::from_millis(diag_wait_ms.unwrap_or(300));
            let _ = collect_publish_diagnostics(&mut server, &uri, wait);
        }
        let current = server
            .diagnostics_by_uri
            .get(&uri)
            .cloned()
            .map(|p| vec![p])
            .unwrap_or_default();
        let workspace: Vec<_> = server.diagnostics_by_uri.values().cloned().collect();
        Ok(LspResponse {
            message: json!({
                "opened": true,
                "diagnostics": current,
                "workspaceDiagnostics": workspace,
                "server": server_status(&language_id, &server),
            }),
        })
    }) {
        Ok(response) => Ok(response),
        Err(err) if !is_lsp_disabled_error(&err) && lsp_fallback::supports_language(&language_id) => {
            let snapshot =
                lsp_fallback::open_document(&workspace_path, &language_id, &uri, &content, version)
                    .ok_or_else(|| err.clone())?;
            Ok(LspResponse {
                message: json!({
                    "opened": true,
                    "diagnostics": [],
                    "workspaceDiagnostics": [],
                    "server": {
                        "languageId": language_id,
                        "serverFamily": snapshot.server_family,
                        "running": true,
                        "command": snapshot.command,
                        "toolOrigin": "builtin",
                        "toolSource": "builtin-fallback",
                        "toolLabel": "CodePapr builtin symbols",
                        "managedCachePath": Value::Null,
                        "pid": Value::Null,
                        "openDocuments": snapshot.open_documents,
                        "stderrTail": snapshot.stderr_tail,
                    },
                }),
            })
        }
        Err(err) => Err(err),
    }
}

pub async fn lsp_open_document(
    workspace_path: String,
    language_id: String,
    relative_path: String,
    content: String,
    version: i32,
    diag_wait_ms: Option<u64>,
) -> Result<LspResponse, String> {
    run_blocking_workspace_task(move || {
        lsp_open_document_with_sink(
            None,
            workspace_path,
            language_id,
            relative_path,
            content,
            version,
            diag_wait_ms,
        )
    })
    .await
}

pub(crate) fn lsp_close_document_impl(
    workspace_path: &str,
    language_id: &str,
    relative_path: &str,
) -> Result<bool, String> {
    let workspace = canonical_workspace(workspace_path)?;
    let uri = file_uri_for(&workspace, relative_path)?;
    match lookup_server_handle(workspace_path, language_id)
        .ok_or_else(|| "LSP server 未启动".to_string())
        .and_then(|server| {
            let mut server = lock_server(&server)?;
            if server
                .child
                .try_wait()
                .map_err(|err| format!("检查 LSP 状态失败: {err}"))?
                .is_some()
            {
                let _ = remove_server_handle(workspace_path, language_id);
                return Ok(false);
            }

            if !server.open_documents.contains_key(&uri) {
                return Ok(false);
            }

            send_notification(
                &server,
                "textDocument/didClose",
                json!({
                    "textDocument": { "uri": uri }
                }),
            )?;
            server.open_documents.remove(&uri);
            server.diagnostics_by_uri.remove(&uri);
            Ok(true)
        }) {
        Ok(result) => Ok(result),
        Err(err) if lsp_fallback::supports_language(language_id) => {
            lsp_fallback::close_document(workspace_path, language_id, &uri).ok_or(err)
        }
        Err(err) => Err(err),
    }
}

pub async fn lsp_close_document(
    workspace_path: String,
    language_id: String,
    relative_path: String,
) -> Result<bool, String> {
    run_blocking_workspace_task(move || {
        lsp_close_document_impl(&workspace_path, &language_id, &relative_path)
    })
    .await
}

pub async fn lsp_request(
    workspace_path: String,
    language_id: String,
    method: String,
    params: Value,
) -> Result<LspResponse, String> {
    run_blocking_workspace_task(move || {
        lsp_request_impl(&workspace_path, &language_id, &method, &params)
    }).await
}

pub(crate) fn lsp_request_impl(
    workspace_path: &str,
    language_id: &str,
    method: &str,
    params: &Value,
) -> Result<LspResponse, String> {
    lsp_request_timed(
        workspace_path,
        language_id,
        method,
        params,
        LSP_REQUEST_TIMEOUT,
    )
}

fn lsp_request_timed(
    workspace_path: &str,
    language_id: &str,
    method: &str,
    params: &Value,
    timeout: Duration,
) -> Result<LspResponse, String> {
    let server_handle = match ensure_running_server_handle(None, workspace_path, language_id) {
        Ok(h) => Some(h),
        Err(err) if is_lsp_disabled_error(&err) => return Err(err),
        Err(_) => None,
    };

    let request_result = if let Some(server_handle) = server_handle {
        let (rx, pending, request_id) = {
            let mut server = lock_server(&server_handle)?;
            let id = server.next_id;
            server.next_id += 1;
            let message = json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": method,
                "params": params,
            });

            let (tx, rx) = mpsc::channel();
            server
                .pending_responses
                .lock()
                .map_err(|_| "LSP pending 表已不可用".to_string())?
                .insert(id, tx);

            {
                let mut stdin = server
                    .stdin
                    .lock()
                    .map_err(|_| "LSP stdin 已不可用".to_string())?;
                write_lsp_message(&mut stdin, &message)?;
            }

            (rx, Arc::clone(&server.pending_responses), id)
        };

        let response = match rx.recv_timeout(timeout) {
            Ok(response) => {
                let _ = pending
                    .lock()
                    .map(|mut p| p.remove(&request_id));
                response
            }
            Err(RecvTimeoutError::Disconnected) => {
                return Err(format!(
                    "LSP server 已断开，请求失败: {method}"
                ));
            }
            Err(RecvTimeoutError::Timeout) => {
                let _ = pending
                    .lock()
                    .map(|mut p| p.remove(&request_id));
                return Err(format!("等待 LSP 响应超时: {method}"));
            }
        };

        if let Some(description) = describe_lsp_error(&response) {
            Err(format!("LSP 请求失败: {method}: {description}"))
        } else {
            Ok(LspResponse { message: response })
        }
    } else {
        Err("LSP server 未启动".to_string())
    };

    match request_result {
        Ok(response) => Ok(response),
        Err(err) if lsp_fallback::supports_language(language_id) => {
            let result = lsp_fallback::request(workspace_path, language_id, method, params)
                .ok_or(err.clone())??;
            Ok(LspResponse {
                message: json!({ "result": result }),
            })
        }
        Err(err) => Err(err),
    }
}

pub(crate) fn lsp_get_diagnostics_impl(
    workspace_path: &str,
    language_id: &str,
    relative_path: Option<&str>,
) -> Result<LspDiagnosticsResponse, String> {
    match ensure_running_server_handle(None, workspace_path, language_id).and_then(|server| {
        let mut server = lock_server(&server)?;
        // 指定目标文件时，等待该文件的诊断刷新到位（命中即短路返回，硬上限防止卡死）；
        // 未指定时沿用短窗口拉取已有缓存。
        let (wait_uri, wait) = match relative_path {
            Some(path) if !path.trim().is_empty() => {
                let workspace = canonical_workspace(workspace_path)?;
                let uri = file_uri_for(&workspace, path)?;
                (uri, Duration::from_millis(2000))
            }
            _ => (String::new(), Duration::from_millis(300)),
        };
        let _ = collect_publish_diagnostics(&mut server, &wait_uri, wait);
        Ok(server.diagnostics_by_uri.clone())
    }) {
        Ok(diagnostics) => Ok(LspDiagnosticsResponse { diagnostics }),
        Err(_err) if !is_lsp_disabled_error(&_err) && lsp_fallback::supports_language(language_id) => Ok(LspDiagnosticsResponse {
            diagnostics: HashMap::new(),
        }),
        Err(err) => Err(err),
    }
}

pub async fn lsp_get_diagnostics(
    workspace_path: String,
    language_id: String,
    relative_path: Option<String>,
) -> Result<LspDiagnosticsResponse, String> {
    run_blocking_workspace_task(move || {
        lsp_get_diagnostics_impl(&workspace_path, &language_id, relative_path.as_deref())
    })
    .await
}

pub(crate) fn lsp_stop_server_impl(
    workspace_path: &str,
    language_id: &str,
) -> Result<bool, String> {
    match remove_server_handle(workspace_path, language_id)
        .ok_or_else(|| "LSP server 未启动".to_string())
        .and_then(|server| {
            let mut server = lock_server(&server)?;
            if server
                .child
                .try_wait()
                .map_err(|err| format!("检查 LSP 状态失败: {err}"))?
                .is_some()
            {
                return Ok(false);
            }
            let _ = send_request(&mut server, "shutdown", json!(null), LSP_STARTUP_TIMEOUT);
            let _ = send_notification(&server, "exit", json!(null));
            thread::sleep(Duration::from_millis(50));
            if server
                .child
                .try_wait()
                .map_err(|err| format!("检查 LSP 状态失败: {err}"))?
                .is_none()
            {
                force_stop_server_process(&mut server);
                return Ok(true);
            }
            let _ = server.child.wait();
            Ok(true)
        }) {
        Ok(result) => Ok(result),
        Err(err) if lsp_fallback::supports_language(language_id) => {
            lsp_fallback::stop_server(workspace_path, language_id).ok_or(err)
        }
        Err(err) => Err(err),
    }
}

pub async fn lsp_stop_server(workspace_path: String, language_id: String) -> Result<bool, String> {
    run_blocking_workspace_task(move || lsp_stop_server_impl(&workspace_path, &language_id)).await
}

pub async fn lsp_set_disabled_families(families: Vec<String>) -> Result<(), String> {
    run_blocking_workspace_task(move || {
        let sanitized: HashSet<String> = families
            .into_iter()
            .map(|id| id.trim().to_lowercase())
            .filter(|id| KNOWN_LSP_FAMILIES.contains(&id.as_str()))
            .collect();
        let newly_disabled: Vec<String> = {
            let mut guard = lsp_disabled_families()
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
    run_blocking_workspace_task(|| {
        let mut inventory = collect_lsp_inventory();
        let running = running_family_ids();
        let disabled = lsp_disabled_families()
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

// ── 批量命令（ProjectGraph 加载加速） ─────────────────────────────────
// 旧流程每个文件都走「didOpen → 请求 → didClose」三次 IPC 往返，500 文件就是
// 1500 次，且服务器每次 didOpen 都要重新解析文件。批量命令把整批文件的文档
// 生命周期合并成一次调用：批量 open → 批量请求（请求期间不持锁，天然流水线）
// → 批量 close。LSP 请求内容与单文件路径完全一致，返回结果不缩水。

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchSymbolInput {
    pub path: String,
    pub language_id: String,
    pub content: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LspBatchSymbolOutput {
    pub path: String,
    pub result: Value,
    pub error: Option<String>,
}

pub async fn lsp_batch_symbols(
    workspace_path: String,
    files: Vec<LspBatchSymbolInput>,
) -> Result<Vec<LspBatchSymbolOutput>, String> {
    run_blocking_workspace_task(move || lsp_batch_symbols_impl(&workspace_path, &files)).await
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
    let workspace = canonical_workspace(workspace_path)?;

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
        for file in group.iter().copied() {
            if remaining_until(deadline, item_timeout).is_none() {
                break;
            }
            let _ = lsp_open_document_with_sink(
                None,
                workspace_path.to_string(),
                file.language_id.clone(),
                file.path.clone(),
                file.content.clone(),
                1,
                Some(0),
            );
        }
        for file in group.iter().copied() {
            let Some(timeout) = remaining_until(deadline, item_timeout) else {
                outputs.push(LspBatchSymbolOutput {
                    path: file.path.clone(),
                    result: Value::Null,
                    error: Some("LSP 批处理超过时限，已降级".to_string()),
                });
                continue;
            };
            if circuit_open {
                outputs.push(LspBatchSymbolOutput {
                    path: file.path.clone(),
                    result: Value::Null,
                    error: Some("LSP 连续超时，已熔断降级".to_string()),
                });
                continue;
            }
            let uri = match file_uri_for(&workspace, &file.path) {
                Ok(uri) => uri,
                Err(err) => {
                    outputs.push(LspBatchSymbolOutput {
                        path: file.path.clone(),
                        result: Value::Null,
                        error: Some(err),
                    });
                    continue;
                }
            };
            match lsp_request_timed(
                workspace_path,
                &file.language_id,
                "textDocument/documentSymbol",
                &json!({ "textDocument": { "uri": uri } }),
                timeout,
            ) {
                Ok(response) => {
                    consecutive_timeouts = 0;
                    outputs.push(LspBatchSymbolOutput {
                        path: file.path.clone(),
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
                        result: Value::Null,
                        error: Some(err),
                    });
                }
            }
        }
        for file in group.iter().copied() {
            let _ = lsp_close_document_impl(workspace_path, &file.language_id, &file.path);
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
    pub references: Vec<LspBatchEnrichReference>,
    pub inheritance: Vec<LspBatchEnrichInheritance>,
}

// 与前端 createLspProjectGraphEnhancer 的解析逻辑逐字对齐（JS 的 \w 是
// ASCII 集，故关闭 unicode 模式保证行为一致）：
//   hover.contents.match(/\bextends\s+(\w+)/i)
//   hover.contents.match(/\bimplements\s+([\w,\s]+)/i)
// 若改动此处，必须同步改 workspaceToolUtils.ts。
static LSP_EXTENDS_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
static LSP_IMPLEMENTS_PATTERN: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();

fn lsp_extends_pattern() -> &'static regex::Regex {
    LSP_EXTENDS_PATTERN.get_or_init(|| {
        regex::Regex::new(r"(?i-u)\bextends\s+(\w+)").expect("valid static extends regex")
    })
}

fn lsp_implements_pattern() -> &'static regex::Regex {
    LSP_IMPLEMENTS_PATTERN.get_or_init(|| {
        regex::Regex::new(r"(?i-u)\bimplements\s+([\w,\s]+)").expect("valid static implements regex")
    })
}

pub async fn lsp_batch_enrich(
    workspace_path: String,
    files: Vec<LspBatchEnrichFile>,
) -> Result<Vec<LspBatchEnrichFileOutput>, String> {
    run_blocking_workspace_task(move || lsp_batch_enrich_impl(&workspace_path, &files)).await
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
    let workspace = canonical_workspace(workspace_path)?;
    let mut outputs = Vec::with_capacity(files.len());
    let mut consecutive_timeouts = 0usize;
    let mut circuit_open = false;

    for file in files {
        let Some(_) = remaining_until(deadline, item_timeout) else {
            outputs.push(LspBatchEnrichFileOutput {
                path: file.path.clone(),
                references: Vec::new(),
                inheritance: Vec::new(),
            });
            continue;
        };
        if circuit_open {
            outputs.push(LspBatchEnrichFileOutput {
                path: file.path.clone(),
                references: Vec::new(),
                inheritance: Vec::new(),
            });
            continue;
        }

        let uri = match file_uri_for(&workspace, &file.path) {
            Ok(uri) => uri,
            Err(_) => continue,
        };
        let _ = lsp_open_document_with_sink(
            None,
            workspace_path.to_string(),
            file.language_id.clone(),
            file.path.clone(),
            file.content.clone(),
            1,
            Some(0),
        );

        let mut references: Vec<LspBatchEnrichReference> = Vec::new();
        let mut inheritance: Vec<LspBatchEnrichInheritance> = Vec::new();
        for sym in &file.symbols {
            let Some(timeout) = remaining_until(deadline, item_timeout) else {
                circuit_open = true;
                break;
            };
            // 与旧实现一致：单个请求失败静默跳过（符号提取不到引用/继承不
            // 影响其余符号与整体图构建）。
            match lsp_request_timed(
                workspace_path,
                &file.language_id,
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
                match lsp_request_timed(
                    workspace_path,
                    &file.language_id,
                    "textDocument/hover",
                    &json!({
                        "textDocument": { "uri": uri },
                        "position": { "line": sym.line, "character": sym.character },
                    }),
                    timeout,
                ) {
                    Ok(response) => {
                        consecutive_timeouts = 0;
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

        let _ = lsp_close_document_impl(workspace_path, &file.language_id, &file.path);

        outputs.push(LspBatchEnrichFileOutput {
            path: file.path.clone(),
            references,
            inheritance,
        });
    }

    Ok(outputs)
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_running_server_handle, file_uri_for, lock_server, lsp_batch_enrich_impl,
        lsp_batch_enrich_with_limits, lsp_batch_symbols_impl, lsp_batch_symbols_with_limits,
        lsp_close_document_impl, lsp_open_document_with_sink, lsp_query_availability_impl,
        lsp_request, lsp_server_config, lsp_stop_server_impl, normalize_relative_path, path_to_file_uri,
        remaining_until, resolve_lsp_command_candidates, resolved_command_display, send_request, server_key,
        LspBatchEnrichFile, LspBatchEnrichSymbol, LspBatchSymbolInput, LSP_REQUEST_TIMEOUT,
    };
    use serde_json::{json, Value};
    use std::{
        env, fs,
        path::{Path, PathBuf},
        process,
        sync::{Mutex, OnceLock},
        thread,
        time::{Duration, Instant, SystemTime, UNIX_EPOCH},
    };

    static LSP_SMOKE_MUTEX: OnceLock<Mutex<()>> = OnceLock::new();

    #[test]
    fn parses_macos_path_helper_shell_assignment() {
        let output = "PATH=\"/usr/bin:/bin:/Library/Application Support/Tools/bin\"; export PATH;\nMANPATH=\"/usr/share/man:\"; export MANPATH;\n";
        assert_eq!(
            super::macos_path_helper_value(output),
            Some("/usr/bin:/bin:/Library/Application Support/Tools/bin")
        );
        assert_eq!(super::macos_path_helper_value("PATH=\"/unterminated"), None);
    }

    fn lsp_smoke_lock() -> std::sync::MutexGuard<'static, ()> {
        LSP_SMOKE_MUTEX
            .get_or_init(|| Mutex::new(()))
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn make_temp_workspace(prefix: &str) -> PathBuf {
        let unique_suffix = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system time before unix epoch")
            .as_nanos();
        let workspace = env::temp_dir().join(format!(
            "codepapr-{prefix}-{}-{unique_suffix}",
            process::id()
        ));
        fs::create_dir_all(&workspace).expect("create temp workspace");
        workspace
    }

    fn write_workspace_file(workspace: &Path, relative_path: &str, content: &str) {
        let target = workspace.join(relative_path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).expect("create parent directory");
        }
        fs::write(target, content).expect("write workspace file");
    }

    fn write_lsp_frame(stdin: &mut impl std::io::Write, body: &str) {
        let frame = format!("Content-Length: {}\r\n\r\n{}", body.len(), body);
        stdin.write_all(frame.as_bytes()).expect("write frame");
        stdin.flush().expect("flush frame");
    }

    fn value_contains_text(value: &Value, needle: &str) -> bool {
        match value {
            Value::String(text) => text.contains(needle),
            Value::Array(items) => items.iter().any(|item| value_contains_text(item, needle)),
            Value::Object(map) => map.values().any(|item| value_contains_text(item, needle)),
            _ => false,
        }
    }

    fn value_has_line(value: &Value, expected_line: u64) -> bool {
        match value {
            Value::Object(map) => {
                if map.get("line").and_then(Value::as_u64) == Some(expected_line) {
                    return true;
                }
                map.values().any(|item| value_has_line(item, expected_line))
            }
            Value::Array(items) => items.iter().any(|item| value_has_line(item, expected_line)),
            _ => false,
        }
    }

    fn value_has_uri_fragment(value: &Value, fragment: &str) -> bool {
        match value {
            Value::String(text) => text.contains(fragment),
            Value::Object(map) => map
                .values()
                .any(|item| value_has_uri_fragment(item, fragment)),
            Value::Array(items) => items
                .iter()
                .any(|item| value_has_uri_fragment(item, fragment)),
            _ => false,
        }
    }

    fn request_until<F>(
        workspace_path: &str,
        language_id: &str,
        method: &str,
        params: Value,
        description: &str,
        predicate: F,
    ) -> Result<Value, String>
    where
        F: Fn(&Value) -> bool,
    {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut last_result: Option<Value> = None;
        let mut last_error = String::new();
        let rt = tokio::runtime::Runtime::new().expect("failed to create tokio runtime");

        loop {
            match rt.block_on(lsp_request(
                workspace_path.to_string(),
                language_id.to_string(),
                method.to_string(),
                params.clone(),
            )) {
                Ok(response) => {
                    let result = response
                        .message
                        .get("result")
                        .cloned()
                        .unwrap_or(Value::Null);
                    if predicate(&result) {
                        return Ok(result);
                    }
                    last_result = Some(result);
                    last_error.clear();
                }
                Err(err) => {
                    last_error = err;
                }
            }

            if Instant::now() >= deadline {
                let last_result_text = last_result
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "null".to_string());
                return Err(format!(
                    "timed out waiting for {language_id} {description}. last result: {last_result_text}. last error: {last_error}"
                ));
            }
            thread::sleep(Duration::from_millis(200));
        }
    }

    fn request_server_until<F>(
        workspace_path: &str,
        language_id: &str,
        method: &str,
        params: Value,
        description: &str,
        predicate: F,
    ) -> Value
    where
        F: Fn(&Value) -> bool,
    {
        let deadline = Instant::now() + Duration::from_secs(20);
        let mut last_result: Option<Value> = None;
        let mut last_error = String::new();

        loop {
            match ensure_running_server_handle(None, workspace_path, language_id).and_then(
                |server| {
                    let mut server = lock_server(&server)?;
                    send_request(&mut server, method, params.clone(), LSP_REQUEST_TIMEOUT)
                },
            ) {
                Ok(response) => {
                    let result = response.get("result").cloned().unwrap_or(Value::Null);
                    if predicate(&result) {
                        return result;
                    }
                    last_result = Some(result);
                    last_error.clear();
                }
                Err(err) => {
                    last_error = err;
                }
            }

            if Instant::now() >= deadline {
                let last_result_text = last_result
                    .map(|value| value.to_string())
                    .unwrap_or_else(|| "null".to_string());
                panic!("timed out waiting for {language_id} direct {description}. last result: {last_result_text}. last error: {last_error}");
            }
            thread::sleep(Duration::from_millis(200));
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn run_lsp_smoke_case(
        workspace: &Path,
        language_id: &str,
        relative_path: &str,
        content: &str,
        hover_position: (u64, u64),
        hover_needle: &str,
        definition_position: (u64, u64),
        expected_definition_line: u64,
        expected_symbols: &[&str],
    ) {
        let workspace_path = workspace.to_string_lossy().into_owned();
        let open_result = match lsp_open_document_with_sink(
            None,
            workspace_path.clone(),
            language_id.to_string(),
            relative_path.to_string(),
            content.to_string(),
            1,
            None,
        ) {
            Ok(result) => result,
            Err(err) => {
                eprintln!("skipping {language_id} LSP smoke (language server not available): {err}");
                return;
            }
        };

        assert_eq!(
            open_result.message.get("opened").and_then(Value::as_bool),
            Some(true),
            "{language_id} smoke should open the document"
        );

        let canonical_workspace = workspace.canonicalize().expect("canonical workspace path");
        let uri = file_uri_for(&canonical_workspace, relative_path).expect("file uri");
        let hover = match request_until(
            &workspace_path,
            language_id,
            "textDocument/hover",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": hover_position.0, "character": hover_position.1 },
            }),
            "hover",
            |result| !result.is_null() && value_contains_text(result, hover_needle),
        ) {
            Ok(value) => value,
            Err(err) => {
                eprintln!("skipping {language_id} LSP smoke: {err}");
                let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
                let _ = lsp_stop_server_impl(&workspace_path, language_id);
                return;
            }
        };
        assert!(
            value_contains_text(&hover, hover_needle),
            "{language_id} hover should mention `{hover_needle}`, got {hover}"
        );

        let definition = match request_until(
            &workspace_path,
            language_id,
            "textDocument/definition",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": definition_position.0, "character": definition_position.1 },
            }),
            "definition",
            |result| value_has_line(result, expected_definition_line),
        ) {
            Ok(value) => value,
            Err(err) => {
                eprintln!("skipping {language_id} LSP smoke: {err}");
                let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
                let _ = lsp_stop_server_impl(&workspace_path, language_id);
                return;
            }
        };
        assert!(
            value_has_line(&definition, expected_definition_line),
            "{language_id} definition should point to line {expected_definition_line}, got {definition}"
        );

        let symbols = match request_until(
            &workspace_path,
            language_id,
            "textDocument/documentSymbol",
            json!({
                "textDocument": { "uri": uri }
            }),
            "documentSymbol",
            |result| matches!(result, Value::Array(items) if !items.is_empty()),
        ) {
            Ok(value) => value,
            Err(err) => {
                eprintln!("skipping {language_id} LSP smoke: {err}");
                let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
                let _ = lsp_stop_server_impl(&workspace_path, language_id);
                return;
            }
        };
        for expected_symbol in expected_symbols {
            assert!(
                value_contains_text(&symbols, expected_symbol),
                "{language_id} outline should contain `{expected_symbol}`, got {symbols}"
            );
        }

        let _ = lsp_close_document_impl(&workspace_path, language_id, relative_path);
        let _ = lsp_stop_server_impl(&workspace_path, language_id);
    }

    #[test]
    fn rejects_escaping_relative_paths() {
        assert!(normalize_relative_path("../x.ts").is_err());
        assert!(normalize_relative_path("/x.ts").is_err());
    }

    #[test]
    fn file_uri_uses_unc_authority_and_keeps_drive_triple_slash() {
        assert_eq!(
            path_to_file_uri("//fileserver/share/proj/src/a.ts"),
            "file://fileserver/share/proj/src/a.ts"
        );
        assert_eq!(
            path_to_file_uri("//?/UNC/fileserver/share/proj/src/a.ts"),
            "file://fileserver/share/proj/src/a.ts"
        );
        assert_eq!(path_to_file_uri("C:/proj/src/a.ts"), "file:///C:/proj/src/a.ts");
        assert_eq!(path_to_file_uri("/tmp/proj/src/a.ts"), "file:///tmp/proj/src/a.ts");
        assert_eq!(
            file_uri_for(Path::new("//fileserver/share/proj"), "src/a.ts").expect("unc uri"),
            "file://fileserver/share/proj/src/a.ts"
        );
    }

    #[test]
    fn builds_family_scoped_server_keys() {
        assert_eq!(server_key("/tmp/ws", "typescript"), "/tmp/ws::typescript");
        assert_eq!(
            server_key("/tmp/ws", "javascriptreact"),
            "/tmp/ws::typescript"
        );
        assert_eq!(server_key("/tmp/ws", "scss"), "/tmp/ws::css");
    }

    #[test]
    fn lsp_start_failure_cache_records_and_expires() {
        use super::{lsp_start_failure_clear, lsp_start_failure_hit, lsp_start_failure_record};

        lsp_start_failure_clear("/tmp/ws", "typescript");
        assert!(!lsp_start_failure_hit("/tmp/ws", "typescript"));
        lsp_start_failure_record("/tmp/ws", "typescript");
        assert!(lsp_start_failure_hit("/tmp/ws", "typescript"));
        lsp_start_failure_clear("/tmp/ws", "typescript");
        assert!(!lsp_start_failure_hit("/tmp/ws", "typescript"));
    }

    #[test]
    fn lsp_batch_symbols_returns_per_file_document_symbols() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("batch-symbols");
        write_workspace_file(
            &workspace,
            "src/alpha.ts",
            "export class Alpha { greet(): string { return 'hi'; } }\n",
        );
        write_workspace_file(
            &workspace,
            "src/beta.ts",
            "import { Alpha } from './alpha';\nconst a = new Alpha();\n",
        );

        let workspace_str = workspace.to_string_lossy().to_string();
        let files = vec![
            LspBatchSymbolInput {
                path: "src/alpha.ts".to_string(),
                language_id: "typescript".to_string(),
                content: "export class Alpha { greet(): string { return 'hi'; } }\n".to_string(),
            },
            LspBatchSymbolInput {
                path: "src/beta.ts".to_string(),
                language_id: "typescript".to_string(),
                content: "import { Alpha } from './alpha';\nconst a = new Alpha();\n".to_string(),
            },
        ];

        let outputs = lsp_batch_symbols_impl(&workspace_str, &files).expect("batch symbols failed");
        assert_eq!(outputs.len(), 2);
        if outputs.iter().all(|output| {
            output
                .error
                .as_deref()
                .is_some_and(|err| err.contains("未启动") || err.contains("无法为"))
        }) {
            eprintln!("skipping batch symbols: typescript LSP not available");
            let _ = fs::remove_dir_all(workspace);
            return;
        }
        // alpha.ts 的类声明必然出现在 documentSymbol 里（真实 tsserver 与
        // 内建实现一致）；beta.ts 只有 const 声明，tsserver 不把 import 列为
        // 符号，因此只断言其结果为合法数组。
        let alpha = outputs
            .iter()
            .find(|output| output.path == "src/alpha.ts")
            .expect("missing alpha output");
        assert!(
            value_contains_text(&alpha.result, "Alpha"),
            "expected documentSymbol to contain Alpha, got: {}",
            alpha.result
        );
        let beta = outputs
            .iter()
            .find(|output| output.path == "src/beta.ts")
            .expect("missing beta output");
        assert!(
            beta.result.is_array(),
            "expected array documentSymbol for beta.ts, got: {}",
            beta.result
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_batch_enrich_returns_structured_results() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("batch-enrich");
        let source = "class Base {}\nclass Child extends Base {}\nconst c = new Child();\n";
        write_workspace_file(&workspace, "src/model.ts", source);

        let workspace_str = workspace.to_string_lossy().to_string();
        let files = vec![LspBatchEnrichFile {
            path: "src/model.ts".to_string(),
            language_id: "typescript".to_string(),
            content: source.to_string(),
            symbols: vec![
                LspBatchEnrichSymbol {
                    name: "Child".to_string(),
                    line: 1,
                    character: 6,
                    kind: "class".to_string(),
                },
                LspBatchEnrichSymbol {
                    name: "greet".to_string(),
                    line: 2,
                    character: 0,
                    kind: "method".to_string(),
                },
            ],
        }];

        let outputs = lsp_batch_enrich_impl(&workspace_str, &files).expect("batch enrich failed");
        assert_eq!(outputs.len(), 1);
        assert_eq!(outputs[0].path, "src/model.ts");
        // 结构完整性断言：无论真实服务器是否可用，返回结构都必须一致。
        for reference in &outputs[0].references {
            assert!(!reference.uri.is_empty());
            assert!(!reference.from_symbol.is_empty());
        }
        // 类符号（Child）的 hover 里应能解析出 extends Base（真实服务器）；fallback
        // 环境可能为空，但不允许出现非法 kind。
        for inh in &outputs[0].inheritance {
            assert!(inh.kind == "extends" || inh.kind == "implements");
        }

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn resolves_supported_multilanguage_lsp_configs() {
        assert_eq!(
            lsp_server_config("typescript").map(|config| config.family_key),
            Some("typescript")
        );
        assert_eq!(
            lsp_server_config("html").map(|config| config.family_key),
            Some("html")
        );
        assert_eq!(
            lsp_server_config("scss").map(|config| config.family_key),
            Some("css")
        );
        assert_eq!(
            lsp_server_config("jsonc").map(|config| config.family_key),
            Some("json")
        );
        assert_eq!(
            lsp_server_config("yaml").map(|config| config.family_key),
            Some("yaml")
        );
        assert_eq!(
            lsp_server_config("python").map(|config| config.family_key),
            Some("python")
        );
        assert_eq!(
            lsp_server_config("csharp").map(|config| config.family_key),
            Some("csharp")
        );
        assert_eq!(
            lsp_server_config("java").map(|config| config.family_key),
            Some("java")
        );
        assert_eq!(
            lsp_server_config("cpp").map(|config| config.family_key),
            Some("cpp")
        );
        assert_eq!(
            lsp_server_config("c").map(|config| config.family_key),
            Some("cpp")
        );
        assert_eq!(
            lsp_server_config("shellscript").map(|config| config.family_key),
            Some("shellscript")
        );
        assert_eq!(
            lsp_server_config("rust").map(|config| config.family_key),
            Some("rust")
        );
        assert_eq!(
            lsp_server_config("go").map(|config| config.family_key),
            Some("go")
        );
        assert_eq!(
            lsp_server_config("markdown").map(|config| config.family_key),
            Some("markdown")
        );
    }

    #[test]
    fn csharp_prefers_managed_analyzer_candidate() {
        let candidates = resolve_lsp_command_candidates(Path::new("/tmp"), "csharp");
        assert!(!candidates.is_empty());
        let first = &candidates[0];
        // 首选要么是自管的 Roslyn sidecar（CodePapr.CSharp.Analyzer / dotnet），
        // 要么是系统 PATH / dotnet tools 里的 csharp-ls——后者在 managed_csharp_commands
        // 中显式优先，因此都视为合法的 managed 候选。
        let command_lower = first.command.to_lowercase();
        assert!(
            first.command.contains("CodePapr.CSharp.Analyzer")
                || first.command == "dotnet"
                || command_lower.contains("csharp-ls"),
            "expected managed C# analyzer to be first candidate, got {}",
            resolved_command_display(first)
        );
    }

    #[test]
    #[ignore = "requires a runnable clangd (bundled, managed, or on PATH)"]
    fn lsp_smoke_cpp_hover_definition_outline() {
        let _guard = lsp_smoke_lock();
        let workspace = crate::test_helpers::TestWorkspace::new("cpp lsp smoke");
        let workspace_path = workspace.workspace_arg();
        let source = "int add(int left, int right) { return left + right; }\n\nint main() {\n    return add(1, 2);\n}\n";
        let compile_commands = json!([{
            "directory": workspace_path,
            "arguments": ["clang++", "-std=c++20", "-c", "main.cpp"],
            "file": "main.cpp",
        }]);
        write_workspace_file(&workspace.path, "main.cpp", source);
        write_workspace_file(&workspace.path, "compile_commands.json", &compile_commands.to_string());
        let runtime = tokio::runtime::Runtime::new().expect("start C++ fixture runtime");
        let result = (|| -> Result<(), String> {
            let opened = lsp_open_document_with_sink(None, workspace_path.clone(), "cpp".into(),
                "main.cpp".into(), source.into(), 1, None)?;
            let server = &opened.message["server"];
            if opened.message["opened"] != true || server["pid"].as_u64().is_none() {
                return Err(format!("A real clangd process is required, got {server}"));
            }
            let uri = file_uri_for(&workspace.path.canonicalize().map_err(|err| err.to_string())?, "main.cpp")?;
            let request = |method: &str, params: Value| -> Result<Value, String> {
                let reply = runtime.block_on(lsp_request(workspace_path.clone(), "cpp".into(), method.into(), params))?.message;
                if reply["jsonrpc"] != "2.0" || reply["id"].as_u64().is_none() {
                    return Err(format!("{method} did not return a clangd protocol response: {reply}"));
                }
                Ok(reply["result"].clone())
            };
            let at_call = json!({"textDocument":{"uri":uri}, "position":{"line":3,"character":12}});
            let hover = request("textDocument/hover", at_call.clone())?;
            if !value_contains_text(&hover, "add") {
                return Err(format!("clangd hover did not resolve add: {hover}"));
            }
            let definition = request("textDocument/definition", at_call)?;
            if !definition.as_array().is_some_and(|locations| locations.iter().any(|location| {
                location["uri"] == uri && location["range"]["start"] == json!({"line":0,"character":4})
            })) {
                return Err(format!("clangd definition missed the add declaration: {definition}"));
            }
            let symbols = request("textDocument/documentSymbol", json!({"textDocument":{"uri":uri}}))?;
            if !["add", "main"].iter().all(|name| value_contains_text(&symbols, name)) {
                return Err(format!("clangd outline missed add or main: {symbols}"));
            }
            Ok(())
        })();
        let _ = lsp_close_document_impl(&workspace_path, "cpp", "main.cpp");
        let _ = lsp_stop_server_impl(&workspace_path, "cpp");
        result.expect("native C++ hover, definition and outline must resolve");
    }

    #[test]
    fn lsp_smoke_typescript_hover_definition_outline() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("typescript-lsp-smoke");
        let source = "export function add(left: number, right: number): number {\n    return left + right;\n}\n\nconst value = add(1, 2);\nconsole.log(value);\n";
        let tsconfig =
            "{\"compilerOptions\":{\"target\":\"ES2022\",\"module\":\"ESNext\",\"strict\":true}}";
        write_workspace_file(&workspace, "tsconfig.json", tsconfig);
        write_workspace_file(&workspace, "src/main.ts", source);

        run_lsp_smoke_case(
            &workspace,
            "typescript",
            "src/main.ts",
            source,
            (4, 15),
            "add",
            (4, 15),
            0,
            &["add", "value"],
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_smoke_python_hover_definition_outline() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("python-lsp-smoke");
        let source = "def add(left: int, right: int) -> int:\n    return left + right\n\nresult = add(1, 2)\n";
        write_workspace_file(&workspace, "main.py", source);

        run_lsp_smoke_case(
            &workspace,
            "python",
            "main.py",
            source,
            (3, 10),
            "add",
            (3, 10),
            0,
            &["add", "result"],
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_smoke_rust_hover_definition_outline() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("rust-lsp-smoke");
        let manifest =
            "[package]\nname = \"codepapr_rust_smoke\"\nversion = \"0.1.0\"\nedition = \"2021\"\n";
        let source = "fn add(left: i32, right: i32) -> i32 {\n    left + right\n}\n\nfn main() {\n    let value = add(1, 2);\n    println!(\"{value}\");\n}\n";
        write_workspace_file(&workspace, "Cargo.toml", manifest);
        write_workspace_file(&workspace, "src/main.rs", source);

        run_lsp_smoke_case(
            &workspace,
            "rust",
            "src/main.rs",
            source,
            (5, 16),
            "add",
            (5, 16),
            0,
            &["add", "main"],
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_smoke_csharp_hover_definition_outline() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("csharp-lsp-smoke");
        let source = "using System;\n\ninternal static class Program\n{\n    private static int Add(int left, int right) => left + right;\n\n    private static void Main()\n    {\n        Console.WriteLine(Add(1, 2));\n    }\n}\n";
        let project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n";
        write_workspace_file(&workspace, "CodePaprSmoke.csproj", project);
        write_workspace_file(&workspace, "Program.cs", source);

        let open_result = match lsp_open_document_with_sink(
            None,
            workspace.to_string_lossy().into_owned(),
            "csharp".to_string(),
            "Program.cs".to_string(),
            source.to_string(),
            1,
            None,
        ) {
            Ok(result) => result,
            Err(err) => {
                eprintln!("skipping csharp LSP smoke (language server not available): {err}");
                let _ = fs::remove_dir_all(&workspace);
                return;
            }
        };

        let server_command = open_result
            .message
            .get("server")
            .and_then(|server| server.get("command"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        assert!(
            server_command.contains("CodePapr.CSharp.Analyzer")
                || server_command.contains("dotnet"),
            "expected Roslyn analyzer sidecar, got {server_command}"
        );

        let workspace_path = workspace.to_string_lossy().into_owned();
        let _ = lsp_close_document_impl(&workspace_path, "csharp", "Program.cs");
        let _ = lsp_stop_server_impl(&workspace_path, "csharp");

        run_lsp_smoke_case(
            &workspace,
            "csharp",
            "Program.cs",
            source,
            (8, 26),
            "Add",
            (8, 26),
            4,
            &["Program", "Add", "Main"],
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_smoke_csharp_cross_file_definition() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("csharp-cross-file-smoke");
        let project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n";
        let program = "using System;\n\ninternal static class Program\n{\n    private static void Main()\n    {\n        Console.WriteLine(Calculator.Add(1, 2));\n    }\n}\n";
        let calculator = "internal static class Calculator\n{\n    public static int Add(int left, int right) => left + right;\n}\n";
        write_workspace_file(&workspace, "CodePaprSmoke.csproj", project);
        write_workspace_file(&workspace, "Program.cs", program);
        write_workspace_file(&workspace, "Calculator.cs", calculator);

        let workspace_path = workspace.to_string_lossy().into_owned();
        let open_result = match lsp_open_document_with_sink(
            None,
            workspace_path.clone(),
            "csharp".to_string(),
            "Program.cs".to_string(),
            program.to_string(),
            1,
            None,
        ) {
            Ok(result) => result,
            Err(err) => {
                eprintln!("skipping csharp cross-file LSP smoke (language server not available): {err}");
                let _ = fs::remove_dir_all(&workspace);
                return;
            }
        };
        assert_eq!(
            open_result.message.get("opened").and_then(Value::as_bool),
            Some(true)
        );
        let server_command = open_result
            .message
            .get("server")
            .and_then(|server| server.get("command"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            server_command.contains("CodePapr.CSharp.Analyzer")
                || server_command.contains("dotnet"),
            "expected Roslyn analyzer sidecar for cross-file smoke, got {server_command}"
        );

        let canonical_workspace = workspace.canonicalize().expect("canonical workspace path");
        let uri = file_uri_for(&canonical_workspace, "Program.cs").expect("file uri");
        let definition = request_server_until(
            &workspace_path,
            "csharp",
            "textDocument/definition",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": 6_u64, "character": 37_u64 },
            }),
            "cross-file definition",
            |result| matches!(result, Value::Array(items) if !items.is_empty()),
        );
        assert!(
            value_has_line(&definition, 2),
            "expected cross-file definition line, got {definition}"
        );
        assert!(
            value_has_uri_fragment(&definition, "Calculator.cs"),
            "expected cross-file definition to point at Calculator.cs, got {definition}"
        );

        let _ = lsp_close_document_impl(&workspace_path, "csharp", "Program.cs");
        let _ = lsp_stop_server_impl(&workspace_path, "csharp");
        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_smoke_csharp_project_reference_definition() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("csharp-project-ref-smoke");
        let app_project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <OutputType>Exe</OutputType>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n  <ItemGroup>\n    <ProjectReference Include=\"../Library/Library.csproj\" />\n  </ItemGroup>\n</Project>\n";
        let library_project = "<Project Sdk=\"Microsoft.NET.Sdk\">\n  <PropertyGroup>\n    <TargetFramework>net8.0</TargetFramework>\n    <ImplicitUsings>enable</ImplicitUsings>\n    <Nullable>enable</Nullable>\n  </PropertyGroup>\n</Project>\n";
        let program = "using System;\nusing Library;\n\ninternal static class Program\n{\n    private static void Main()\n    {\n        Console.WriteLine(MathHelpers.Add(1, 2));\n    }\n}\n";
        let helper = "namespace Library;\n\npublic static class MathHelpers\n{\n    public static int Add(int left, int right) => left + right;\n}\n";
        write_workspace_file(&workspace, "App/App.csproj", app_project);
        write_workspace_file(&workspace, "App/Program.cs", program);
        write_workspace_file(&workspace, "Library/Library.csproj", library_project);
        write_workspace_file(&workspace, "Library/MathHelpers.cs", helper);

        let workspace_path = workspace.to_string_lossy().into_owned();
        let open_result = match lsp_open_document_with_sink(
            None,
            workspace_path.clone(),
            "csharp".to_string(),
            "App/Program.cs".to_string(),
            program.to_string(),
            1,
            None,
        ) {
            Ok(result) => result,
            Err(err) => {
                eprintln!("skipping csharp project-ref LSP smoke (language server not available): {err}");
                let _ = fs::remove_dir_all(&workspace);
                return;
            }
        };
        assert_eq!(
            open_result.message.get("opened").and_then(Value::as_bool),
            Some(true)
        );
        let server_command = open_result
            .message
            .get("server")
            .and_then(|server| server.get("command"))
            .and_then(Value::as_str)
            .unwrap_or_default();
        assert!(
            server_command.contains("CodePapr.CSharp.Analyzer")
                || server_command.contains("dotnet"),
            "expected Roslyn analyzer sidecar for project-ref smoke, got {server_command}"
        );

        let canonical_workspace = workspace.canonicalize().expect("canonical workspace path");
        let uri = file_uri_for(&canonical_workspace, "App/Program.cs").expect("file uri");
        let definition = request_server_until(
            &workspace_path,
            "csharp",
            "textDocument/definition",
            json!({
                "textDocument": { "uri": uri },
                "position": { "line": 7_u64, "character": 38_u64 },
            }),
            "project reference definition",
            |result| matches!(result, Value::Array(items) if !items.is_empty()),
        );
        assert!(
            value_has_line(&definition, 4),
            "expected project reference definition line, got {definition}"
        );
        assert!(
            value_has_uri_fragment(&definition, "Library/MathHelpers.cs"),
            "expected project reference definition to point at Library/MathHelpers.cs, got {definition}"
        );

        let _ = lsp_close_document_impl(&workspace_path, "csharp", "App/Program.cs");
        let _ = lsp_stop_server_impl(&workspace_path, "csharp");
        let _ = fs::remove_dir_all(workspace);
    }

    /// 回归：畸形协议输入绝不能杀死 C# 分析器进程（稳定性 DoS）。
    /// 缺 params、空 contentChanges、非法 JSON、类型错误的字段都必须降级为
    /// JSON-RPC error / 日志并继续服务；超大 Content-Length 必须被协议层拒绝
    /// （受控退出），而不是按声明长度分配内存。
    #[test]
    fn csharp_analyzer_survives_malformed_protocol_input() {
        use std::io::{Read, Write};
        use std::process::{Command, Stdio};
        use std::sync::mpsc;

        let tool_dir = crate::lsp_managed_tools::src_tauri_dir()
            .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
            .join("tools/CodePapr.CSharp.Analyzer");
        let built_binary = tool_dir
            .join("bin")
            .join("Debug")
            .join("net8.0")
            .join("CodePapr.CSharp.Analyzer");
        let built_dll = tool_dir
            .join("bin")
            .join("Debug")
            .join("net8.0")
            .join("CodePapr.CSharp.Analyzer.dll");

        let launch = if built_binary.is_file() {
            Some((built_binary.to_string_lossy().into_owned(), Vec::new()))
        } else if built_dll.is_file() {
            Some((
                crate::lsp_managed_tools::dotnet_binary().to_string(),
                vec![built_dll.to_string_lossy().into_owned()],
            ))
        } else {
            None
        };
        let Some((program, args)) = launch else {
            eprintln!("跳过：C# 分析器未构建（dotnet build tools/CodePapr.CSharp.Analyzer）");
            return;
        };

        let mut child = Command::new(&program)
            .args(&args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn csharp analyzer");

        let mut stdin = child.stdin.take().expect("analyzer stdin");
        let stdout = child.stdout.take().expect("analyzer stdout");

        // 读线程：把 stdout 上的 LSP 帧解析成 JSON 逐个送出
        let (frames_tx, frames_rx) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = std::io::BufReader::new(stdout);
            loop {
                let mut header = Vec::new();
                let mut byte = [0u8; 1];
                loop {
                    match reader.read(&mut byte) {
                        Ok(0) => return,
                        Ok(_) => {
                            header.push(byte[0]);
                            if header.ends_with(b"\r\n\r\n") {
                                break;
                            }
                        }
                        Err(_) => return,
                    }
                }
                let header_text = String::from_utf8_lossy(&header);
                let Some(length) = header_text.lines().find_map(|line| {
                    line.trim()
                        .to_lowercase()
                        .strip_prefix("content-length:")
                        .and_then(|value| value.trim().parse::<usize>().ok())
                }) else {
                    return;
                };
                let mut body = vec![0u8; length];
                if reader.read_exact(&mut body).is_err() {
                    return;
                }
                let Ok(value) = serde_json::from_slice::<Value>(&body) else {
                    return;
                };
                if frames_tx.send(value).is_err() {
                    return;
                }
            }
        });

        write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#);
        // 已知方法但缺 params：必须回错误而不是崩溃
        write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":2,"method":"textDocument/hover"}"#);
        // contentChanges 为空数组
        write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":3,"method":"textDocument/didChange","params":{"textDocument":{"uri":"file:///t/a.cs"},"contentChanges":[]}}"#);
        // 非法 JSON 消息体（body 已完整读出、流仍同步，不得影响后续消息）
        stdin
            .write_all(b"Content-Length: 17\r\n\r\n{not valid json!!")
            .expect("write malformed frame");
        stdin.flush().expect("flush malformed frame");
        // 畸形输入之后的合法 didOpen 仍必须被正常处理
        write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{"textDocument":{"uri":"file:///t/a.cs","text":"class C {}"}}}"#);
        // position 字段类型错误
        write_lsp_frame(&mut stdin, r#"{"jsonrpc":"2.0","id":4,"method":"textDocument/hover","params":{"textDocument":{"uri":"file:///t/a.cs"},"position":{"line":"x","character":0}}}"#);

        let mut responses: Vec<Value> = Vec::new();
        // 期望：id=1 result、id=2 error、id=3 error、publishDiagnostics、id=4 error
        for _ in 0..5 {
            let value = frames_rx
                .recv_timeout(Duration::from_secs(20))
                .expect("分析器停止响应（进程可能已被畸形输入杀死）");
            responses.push(value);
        }

        let by_id = |id: i64| {
            responses
                .iter()
                .find(|response| response.get("id").and_then(Value::as_i64) == Some(id))
        };
        assert!(
            by_id(1).and_then(|response| response.get("result")).is_some(),
            "initialize 应成功: {responses:?}"
        );
        for id in [2, 3, 4] {
            let error = by_id(id)
                .and_then(|response| response.get("error"))
                .unwrap_or_else(|| panic!("请求 {id} 应返回 JSON-RPC error: {responses:?}"));
            assert_eq!(
                error.get("code").and_then(Value::as_i64),
                Some(-32602),
                "请求 {id} 应为 Invalid params: {responses:?}"
            );
        }
        assert!(
            responses.iter().any(|response| response
                .get("method")
                .and_then(Value::as_str)
                == Some("textDocument/publishDiagnostics")),
            "畸形输入之后的合法 didOpen 仍应产生诊断: {responses:?}"
        );

        // 超大 Content-Length（9MB > 8MB 上限）：拒绝并受控退出，绝不按声明分配
        stdin
            .write_all(b"Content-Length: 9437184\r\n\r\n")
            .expect("write oversized header");
        stdin.flush().expect("flush oversized header");

        let deadline = Instant::now() + Duration::from_secs(10);
        let exit_status = loop {
            match child.try_wait().expect("wait analyzer") {
                Some(status) => break status,
                None => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        panic!("分析器在超大 Content-Length 后未受控退出");
                    }
                    thread::sleep(Duration::from_millis(100));
                }
            }
        };
        assert!(
            exit_status.success(),
            "拒绝超大帧后应干净退出: {exit_status:?}"
        );
    }

    #[test]
    fn lsp_smoke_java_hover_definition_outline() {
        let _guard = lsp_smoke_lock();

        let workspace = make_temp_workspace("java-lsp-smoke");
        let source = "package com.example;\n\npublic class Main {\n    private static int add(int left, int right) {\n        return left + right;\n    }\n\n    public static void main(String[] args) {\n        System.out.println(add(1, 2));\n    }\n}\n";
        let pom = "<project xmlns=\"http://maven.apache.org/POM/4.0.0\" xmlns:xsi=\"http://www.w3.org/2001/XMLSchema-instance\" xsi:schemaLocation=\"http://maven.apache.org/POM/4.0.0 https://maven.apache.org/xsd/maven-4.0.0.xsd\">\n  <modelVersion>4.0.0</modelVersion>\n  <groupId>com.example</groupId>\n  <artifactId>codepapr-smoke</artifactId>\n  <version>1.0.0</version>\n  <properties>\n    <maven.compiler.source>17</maven.compiler.source>\n    <maven.compiler.target>17</maven.compiler.target>\n  </properties>\n</project>\n";
        write_workspace_file(&workspace, "pom.xml", pom);
        write_workspace_file(&workspace, "src/main/java/com/example/Main.java", source);

        run_lsp_smoke_case(
            &workspace,
            "java",
            "src/main/java/com/example/Main.java",
            source,
            (8, 27),
            "add",
            (8, 27),
            3,
            &["Main", "add", "main"],
        );

        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_query_availability_rejects_empty_workspace() {
        let err = lsp_query_availability_impl("", "typescript").expect_err("empty workspace");
        assert!(err.contains("workspace_path 不能为空"));
    }

    #[test]
    fn lsp_query_availability_reports_configured_language_without_running_server() {
        let info = lsp_query_availability_impl("/tmp/codepapr-missing-workspace", "typescript")
            .expect("query availability");
        assert_eq!(info.language_id, "typescript");
        assert!(info.available, "typescript is a configured LSP language");
        assert!(!info.running);
        assert!(info.server_status.is_none());
        assert!(info.tool_source.is_some());
    }

    #[test]
    fn disabled_family_does_not_start_a_server() {
        let _guard = lsp_smoke_lock();
        {
            let mut disabled = super::lsp_disabled_families()
                .lock()
                .expect("disabled families lock");
            disabled.clear();
            disabled.insert("typescript".to_string());
        }

        let err = match ensure_running_server_handle(None, "/tmp/codepapr-disabled-lsp", "typescript") {
            Ok(_) => panic!("disabled family must not start"),
            Err(err) => err,
        };
        assert!(
            err.contains("CODEPAPR_LSP_DISABLED"),
            "unexpected error: {err}"
        );

        super::lsp_disabled_families()
            .lock()
            .expect("disabled families lock")
            .clear();
    }

    #[test]
    fn lsp_batch_symbols_skips_remaining_files_when_deadline_elapsed() {
        let workspace = make_temp_workspace("lsp-batch-deadline");
        write_workspace_file(&workspace, "a.ts", "export const a = 1;\n");
        write_workspace_file(&workspace, "b.ts", "export const b = 2;\n");
        let workspace_path = workspace.to_string_lossy().into_owned();
        let files = vec![
            LspBatchSymbolInput {
                path: "a.ts".to_string(),
                language_id: "typescript".to_string(),
                content: "export const a = 1;\n".to_string(),
            },
            LspBatchSymbolInput {
                path: "b.ts".to_string(),
                language_id: "typescript".to_string(),
                content: "export const b = 2;\n".to_string(),
            },
        ];
        let started = Instant::now();
        let outputs = lsp_batch_symbols_with_limits(
            &workspace_path,
            &files,
            Instant::now(),
            Duration::from_millis(1),
        )
        .expect("batch symbols with expired deadline");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "expired deadline should not wait on LSP: {elapsed:?}"
        );
        assert_eq!(outputs.len(), 2);
        assert!(outputs.iter().all(|output| {
            output
                .error
                .as_deref()
                .is_some_and(|err| err.contains("时限"))
        }));
        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn lsp_batch_enrich_skips_when_deadline_elapsed() {
        let workspace = make_temp_workspace("lsp-batch-enrich-deadline");
        write_workspace_file(&workspace, "a.ts", "export class A {}\n");
        let workspace_path = workspace.to_string_lossy().into_owned();
        let files = vec![LspBatchEnrichFile {
            path: "a.ts".to_string(),
            language_id: "typescript".to_string(),
            content: "export class A {}\n".to_string(),
            symbols: vec![LspBatchEnrichSymbol {
                name: "A".to_string(),
                line: 0,
                character: 13,
                kind: "class".to_string(),
            }],
        }];
        let started = Instant::now();
        let outputs = lsp_batch_enrich_with_limits(
            &workspace_path,
            &files,
            Instant::now(),
            Duration::from_millis(1),
        )
        .expect("batch enrich with expired deadline");
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_secs(2),
            "expired enrich deadline should return immediately: {elapsed:?}"
        );
        assert_eq!(outputs.len(), 1);
        assert!(outputs[0].references.is_empty());
        let _ = fs::remove_dir_all(workspace);
    }

    #[test]
    fn remaining_until_caps_item_timeout_to_deadline() {
        let timeout = remaining_until(
            Instant::now() + Duration::from_millis(40),
            Duration::from_secs(8),
        )
        .expect("deadline in the future");
        assert!(timeout <= Duration::from_millis(80));
        assert!(timeout <= Duration::from_secs(8));
    }

    #[test]
    fn remaining_until_none_when_deadline_passed() {
        let past = Instant::now();
        std::thread::sleep(Duration::from_millis(2));
        assert!(remaining_until(past, Duration::from_secs(8)).is_none());
    }
}
