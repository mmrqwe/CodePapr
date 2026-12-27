#![forbid(unsafe_code)]

use serde::Serialize;
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};
mod archive;
mod commands;
mod downloads;
mod install;
mod process;
#[cfg(test)]
mod tests;
mod toolchains;
#[cfg(test)]
use crate::{download_verification::NODE_RUNTIME_VERSION, shell::process_tree::background_command};
#[cfg(test)]
use archive::extract_archive;
#[cfg(any(windows, test))]
use archive::extract_zip;
#[cfg(test)]
use commands::sourcekit_beside_swift;
use commands::{
    managed_clangd_commands, managed_csharp_commands, managed_go_commands, managed_java_commands,
    managed_markdown_commands, managed_rust_commands, managed_sql_commands, managed_swift_commands,
};
#[cfg(test)]
use downloads::{
    managed_clangd_download, managed_java_download, managed_marksman_url, managed_node_download,
    managed_sqls_download,
};
use install::{
    ensure_clangd_support, ensure_csharp_support, ensure_java_support, ensure_markdown_support,
    ensure_sql_support, ensure_swift_support,
};
#[cfg(test)]
use process::run_prepared_command_with_timeout;
use toolchains::{ensure_go_support, ensure_node_lsp_support, ensure_rust_support};

#[cfg(any(windows, test))]
#[path = "lsp_offline_packs.rs"]
mod offline_packs;

#[path = "lsp_command_path.rs"]
mod command_path;
#[path = "lsp_inventory/mod.rs"]
mod inventory;
#[path = "lsp_node.rs"]
mod node;
use command_path::{command_exists, find_in_path_or_dotnet_tools, resolve_command_path};
use inventory::find_managed_tool;
pub use inventory::{collect_lsp_inventory, LspFamilyInfo, LspInventory, LspRuntimeInfo};
use node::bundled_node_package_installed;

#[derive(Clone)]
pub struct ManagedLspCommand {
    pub command: String,
    pub args: Vec<String>,
    pub tool_origin: String,
    pub tool_source: String,
    pub tool_label: String,
    pub managed_cache_path: Option<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ManagedLspProgress {
    pub phase: String,
    pub tool_label: String,
    pub detail: String,
    pub cache_path: Option<String>,
}

#[derive(Clone, Copy)]
enum ArchiveKind {
    TarGz,
    TarXz,
    Zip,
}

const CSHARP_ANALYZER_PROJECT: &str =
    "tools/CodePapr.CSharp.Analyzer/CodePapr.CSharp.Analyzer.csproj";
const CLANGD_VERSION: &str = "22.1.6";
// 钉死到 milestone 版本：快照 URL 浮动且无法锁定哈希。
// 该 URL 同时存在于 src/download_verification.rs 的锁定清单中，升级时两处同步。
const JDTLS_DOWNLOAD_URL: &str =
    "https://download.eclipse.org/jdtls/milestones/1.54.0/jdt-language-server-1.54.0-202511261751.tar.gz";
const JAVA_RUNTIME_VERSION: &str = "21";
// 钉死版本 + 锁定哈希（见 src/download_verification.rs），禁止使用 latest 浮动 URL。
const SQLS_VERSION: &str = "0.2.48";
const MARKSMAN_VERSION: &str = "2026-02-08";
const MANAGED_DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(300);
const MANAGED_COMMAND_TIMEOUT: Duration = Duration::from_secs(300);
const MAX_MANAGED_DOWNLOAD_BYTES: usize = 300_000_000;
// 解压防护上限：远超现有工具实际体积（clangd 解压后约 600MB 为最大者）。
const MAX_EXTRACTED_TOTAL_BYTES: u64 = 2_000_000_000;
const MAX_EXTRACTED_ENTRIES: usize = 100_000;

struct ManagedNodeRuntime {
    command: PathBuf,
    npm_cli: Option<PathBuf>,
}

pub fn managed_lsp_commands(workspace: &Path, language_id: &str) -> Vec<ManagedLspCommand> {
    if let Some(spec) = node::server(language_id) {
        return spec.commands();
    }
    match language_id {
        "csharp" => managed_csharp_commands(),
        "java" => managed_java_commands(workspace),
        "c" | "cpp" => managed_clangd_commands(),
        "rust" => managed_rust_commands(workspace),
        "go" => managed_go_commands(),
        "swift" => managed_swift_commands(),
        "sql" => managed_sql_commands(),
        "markdown" => managed_markdown_commands(),
        _ => Vec::new(),
    }
}

/// 全局安装互斥锁：所有 ensure_* 安装流程都写共享目录
/// （~/.codepapr/lsp-tools/node-packages、dotnet 全局工具存储、GOPATH/bin 等）。
/// lsp.rs 的创建锁按 workspace::family 隔离，不同 family 的 LSP（如 html 与 css）
/// 并发触发时，两个 npm install 会同时在同一 package.json/node_modules 上执行，
/// npm 并发写同一目录极易造成 node_modules 损坏/安装失败。
/// 安装低频且只在首次触发，全局串行是最简单正确的方案。
static MANAGED_INSTALL_LOCK: Mutex<()> = Mutex::new(());

pub fn ensure_managed_language_server(
    workspace: &Path,
    language_id: &str,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    #[cfg(windows)]
    prepare_offline_language_server(workspace, language_id, reporter)?;
    if !managed_install_enabled() {
        return Ok(());
    }

    if language_id != "csharp" && !managed_lsp_commands(workspace, language_id).is_empty() {
        return Ok(());
    }

    let _install_guard = MANAGED_INSTALL_LOCK
        .lock()
        .map_err(|_| "获取托管安装锁失败".to_string())?;

    // 双重检查：等锁期间另一线程可能刚完成同一工具的安装。
    if language_id != "csharp" && !managed_lsp_commands(workspace, language_id).is_empty() {
        return Ok(());
    }

    if language_id == "csharp" {
        return ensure_csharp_support(workspace, reporter);
    }

    if let Some(spec) = node::server(language_id) {
        if spec.package == "typescript-language-server" {
            return ensure_node_lsp_support(
                spec.launch_label,
                &[spec.package, "typescript"],
                reporter,
            );
        }
        return ensure_node_lsp_support(spec.launch_label, &[spec.package], reporter);
    }
    match language_id {
        "java" => ensure_java_support(reporter),
        "c" | "cpp" => ensure_clangd_support(reporter),
        "rust" => ensure_rust_support(workspace, reporter),
        "go" => ensure_go_support(reporter),
        "swift" => ensure_swift_support(reporter),
        "sql" => ensure_sql_support(reporter),
        "markdown" => ensure_markdown_support(reporter),
        _ => Ok(()),
    }
}

#[cfg(windows)]
fn prepare_offline_language_server(
    workspace: &Path,
    language_id: &str,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let pack = match language_id {
        id if node::server(id).is_some() => "node-packages",
        "csharp" if find_in_path_or_dotnet_tools("csharp-ls").is_none() => "csharp-ls",
        "java" => "java",
        "c" | "cpp" => "clangd",
        "rust" => "rust-analyzer",
        "go" => "gopls",
        "sql" => "sqls",
        "markdown" => "marksman",
        _ => return Ok(()),
    };
    if language_id == "csharp" {
        prepare_offline_tool("csharp-ls", reporter)?;
        if find_managed_tool(&["csharp-ls", "csharp-ls.exe"]).is_some() {
            prepare_offline_tool("dotnet-sdk", reporter)?;
        }
        return Ok(());
    }
    if !managed_lsp_commands(workspace, language_id).is_empty() {
        return Ok(());
    }
    prepare_offline_tool(pack, reporter)
}

#[cfg(windows)]
fn prepare_offline_tool(
    pack: &str,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    if offline_packs::is_cached(pack) {
        return Ok(());
    }
    if let Some((archive, _)) = offline_packs::packed_tool(pack) {
        emit_progress(reporter, "extracting", pack, String::new(), Some(&archive));
    }
    if let Some(root) = offline_packs::prepare(pack)? {
        emit_progress(
            reporter,
            "ready",
            pack,
            String::new(),
            Some(&root.join(pack)),
        );
    }
    Ok(())
}

fn managed_tool_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();

    if let Some(src_tauri) = src_tauri_dir() {
        roots.push(src_tauri.join("generated").join("lsp-tools"));
    }
    if let Some(repo) = repo_root() {
        roots.push(repo.join("generated").join("lsp-tools"));
    }
    roots.push(manifest_dir().join("generated").join("lsp-tools"));

    if let Some(app_data_root) = app_data_root() {
        roots.push(app_data_root.join("lsp-tools"));
        #[cfg(windows)]
        roots.extend(offline_packs::cached_roots(
            &app_data_root.join("lsp-tools").join("offline"),
        ));
    }

    if let Ok(current_exe) = env::current_exe() {
        if let Some(executable_dir) = current_exe.parent() {
            roots.push(executable_dir.join("lsp-tools"));
            roots.push(executable_dir.join("resources").join("lsp-tools"));
            roots.push(
                executable_dir
                    .join("_up_")
                    .join("generated")
                    .join("lsp-tools"),
            );
            roots.push(
                executable_dir
                    .join("..")
                    .join("Resources")
                    .join("lsp-tools"),
            );
            roots.push(
                executable_dir
                    .join("..")
                    .join("Resources")
                    .join("_up_")
                    .join("generated")
                    .join("lsp-tools"),
            );
            roots.push(
                executable_dir
                    .join("..")
                    .join("resources")
                    .join("lsp-tools"),
            );
            roots.push(
                executable_dir
                    .join("..")
                    .join("resources")
                    .join("_up_")
                    .join("generated")
                    .join("lsp-tools"),
            );
        }
    }

    dedupe_paths(roots)
}

fn managed_root_source(root: &Path) -> &'static str {
    if let Some(app_data_root) = app_data_root() {
        let managed_cache_root = app_data_root.join("lsp-tools");
        if root.starts_with(&managed_cache_root) {
            return "managed-cache";
        }
    }

    "bundled-resource"
}

fn manifest_dir() -> &'static Path {
    static MANIFEST_DIR: OnceLock<PathBuf> = OnceLock::new();
    MANIFEST_DIR
        .get_or_init(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")))
        .as_path()
}

fn repo_root() -> Option<PathBuf> {
    let mut dir = manifest_dir().to_path_buf();
    loop {
        if dir.join("Cargo.toml").is_file()
            && dir.join("crates").is_dir()
            && dir.join("packages").is_dir()
        {
            return Some(dir);
        }
        if !dir.pop() {
            return None;
        }
    }
}

pub(crate) fn src_tauri_dir() -> Option<PathBuf> {
    Some(
        repo_root()?
            .join("packages")
            .join("@codepapr")
            .join("ui")
            .join("src-tauri"),
    )
}

fn csharp_analyzer_project_path() -> Option<PathBuf> {
    let project = src_tauri_dir()?.join(CSHARP_ANALYZER_PROJECT);
    project.is_file().then_some(project)
}

fn bundled_node_package_root(install_root: &Path) -> PathBuf {
    install_root.join("node-packages")
}

fn app_data_root() -> Option<PathBuf> {
    if let Some(home) = env::var_os("HOME") {
        if !home.is_empty() {
            return Some(PathBuf::from(home).join(".codepapr"));
        }
    }

    if let Some(profile) = env::var_os("USERPROFILE") {
        if !profile.is_empty() {
            return Some(PathBuf::from(profile).join(".codepapr"));
        }
    }

    None
}

fn managed_install_root() -> Result<PathBuf, String> {
    let app_data = app_data_root().ok_or_else(|| "无法确定托管 LSP 安装目录".to_string())?;
    let root = app_data.join("lsp-tools");
    fs::create_dir_all(&root).map_err(|err| format!("创建托管 LSP 目录失败: {err}"))?;
    Ok(root)
}

fn managed_install_enabled() -> bool {
    if cfg!(test) && !env_flag_enabled("CODEPAPR_ENABLE_MANAGED_LSP_DOWNLOAD_IN_TESTS") {
        return false;
    }

    env::var("CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD")
        .map(|value| {
            let normalized = value.trim().to_ascii_lowercase();
            normalized != "1" && normalized != "true" && normalized != "yes" && normalized != "on"
        })
        .unwrap_or(true)
}

fn env_flag_enabled(name: &str) -> bool {
    env::var(name)
        .map(|value| {
            let normalized = value.trim().to_ascii_lowercase();
            matches!(normalized.as_str(), "1" | "true" | "yes" | "on")
        })
        .unwrap_or(false)
}

fn emit_progress(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
    phase: &str,
    tool_label: &str,
    detail: String,
    cache_path: Option<&Path>,
) {
    let Some(reporter) = reporter else {
        return;
    };

    reporter(ManagedLspProgress {
        phase: phase.to_string(),
        tool_label: tool_label.to_string(),
        detail,
        cache_path: cache_path.map(|path| path.to_string_lossy().to_string()),
    });
}

fn managed_java_executable(java_root: &Path) -> Option<PathBuf> {
    let candidates = [
        java_root
            .join("jre")
            .join("bin")
            .join(executable_name("java")),
        java_root
            .join("jre")
            .join("Contents")
            .join("Home")
            .join("bin")
            .join(executable_name("java")),
        java_root.join("bin").join(executable_name("java")),
    ];
    candidates.into_iter().find(|path| path.is_file())
}

pub(crate) fn find_managed_node_command() -> Option<PathBuf> {
    managed_node_runtime_from_roots(&managed_tool_roots()).map(|runtime| runtime.command)
}

fn managed_node_runtime_from_roots(roots: &[PathBuf]) -> Option<ManagedNodeRuntime> {
    roots
        .iter()
        .find_map(|root| managed_node_runtime_in_root(root))
}

fn managed_node_runtime_in_root(root: &Path) -> Option<ManagedNodeRuntime> {
    let runtime_root = root.join("node-runtime");
    let command = [
        runtime_root.join("bin").join(executable_name("node")),
        runtime_root.join(executable_name("node")),
    ]
    .into_iter()
    .find(|path| path.is_file())?;

    let npm_cli = [
        runtime_root
            .join("lib")
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js"),
        runtime_root
            .join("node_modules")
            .join("npm")
            .join("bin")
            .join("npm-cli.js"),
    ]
    .into_iter()
    .find(|path| path.is_file());

    Some(ManagedNodeRuntime { command, npm_cli })
}

fn find_jdtls_launcher(jdtls_root: &Path) -> Option<PathBuf> {
    let plugins_dir = jdtls_root.join("plugins");
    let entries = fs::read_dir(plugins_dir).ok()?;
    entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .find(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .map(|name| {
                    name.starts_with("org.eclipse.equinox.launcher_") && name.ends_with(".jar")
                })
                .unwrap_or(false)
        })
}

fn jdtls_configuration_dir(jdtls_root: &Path) -> Option<PathBuf> {
    let config_name = jdtls_configuration_name(env::consts::OS, env::consts::ARCH)?;
    let path = jdtls_root.join(config_name);
    path.is_dir().then_some(path)
}

fn jdtls_configuration_name(os: &str, arch: &str) -> Option<&'static str> {
    match (os, arch) {
        ("macos", "aarch64") => Some("config_mac_arm"),
        ("macos", _) => Some("config_mac"),
        ("windows", _) => Some("config_win"),
        ("linux", _) => Some("config_linux"),
        _ => None,
    }
}

fn workspace_hash(workspace: &Path) -> String {
    // FNV-1a：算法固定，跨 Rust 版本稳定。DefaultHasher 的输出无稳定性保证，
    // 工具链升级后 JDTLS -data 目录名会漂移，强制整个工作区重新索引。
    const FNV_OFFSET: u64 = 0xcbf29ce484222325;
    const FNV_PRIME: u64 = 0x100000001b3;
    let mut hash = FNV_OFFSET;
    for byte in workspace.to_string_lossy().as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(FNV_PRIME);
    }
    format!("{:016x}", hash)
}

fn monotonic_nanos() -> u128 {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed) as u128
}

fn ensure_executable(_path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;

        let metadata =
            fs::metadata(_path).map_err(|err| format!("读取可执行文件权限失败: {err}"))?;
        let mode = metadata.permissions().mode();
        if mode & 0o111 == 0 {
            fs::set_permissions(_path, fs::Permissions::from_mode(mode | 0o755))
                .map_err(|err| format!("设置可执行权限失败: {err}"))?;
        }
    }

    Ok(())
}

fn resolve_node_command(managed_roots: &[PathBuf]) -> Option<String> {
    managed_node_runtime_from_roots(managed_roots)
        .map(|runtime| runtime.command.to_string_lossy().to_string())
        .or_else(|| command_exists("node").then(|| "node".to_string()))
}

fn resolve_node_command_for_root(root: &Path, managed_roots: &[PathBuf]) -> Option<String> {
    managed_node_runtime_in_root(root)
        .map(|runtime| runtime.command.to_string_lossy().to_string())
        .or_else(|| resolve_node_command(managed_roots))
}

fn executable_name(base: &str) -> String {
    if cfg!(windows) {
        format!("{base}.exe")
    } else {
        base.to_string()
    }
}

pub fn dotnet_binary() -> &'static str {
    static DOTNET: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    DOTNET.get_or_init(|| {
        let name = if cfg!(windows) {
            "dotnet.exe"
        } else {
            "dotnet"
        };

        resolve_command_path(name)
            .map(|p| p.to_string_lossy().to_string())
            .or_else(|| {
                let home = env::var("HOME").or_else(|_| env::var("USERPROFILE")).ok()?;
                let home_dotnet = PathBuf::from(&home).join(".dotnet").join(name);
                home_dotnet
                    .is_file()
                    .then(|| home_dotnet.to_string_lossy().to_string())
            })
            .or_else(|| {
                let dotnet_root = env::var("DOTNET_ROOT").ok()?;
                let bin = PathBuf::from(&dotnet_root).join(name);
                bin.is_file().then(|| bin.to_string_lossy().to_string())
            })
            .or_else(|| {
                #[cfg(target_os = "macos")]
                {
                    [
                        "/opt/homebrew/bin/dotnet",
                        "/usr/local/bin/dotnet",
                        "/usr/local/share/dotnet/dotnet",
                    ]
                    .iter()
                    .find(|p| Path::new(p).is_file())
                    .map(|s| s.to_string())
                }
                #[cfg(target_os = "windows")]
                {
                    [r"C:\Program Files\dotnet\dotnet.exe"]
                        .iter()
                        .find(|p| Path::new(p).is_file())
                        .map(|s| s.to_string())
                }
                #[cfg(target_os = "linux")]
                {
                    [
                        "/usr/share/dotnet/dotnet",
                        "/usr/local/share/dotnet/dotnet",
                        "/usr/lib/dotnet/dotnet",
                    ]
                    .iter()
                    .find(|p| Path::new(p).is_file())
                    .map(|s| s.to_string())
                }
                #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
                {
                    None
                }
            })
            .or_else(|| {
                #[cfg(windows)]
                if bundled_dotnet_root().is_none() {
                    if let Err(error) = offline_packs::prepare("dotnet-sdk") {
                        eprintln!("[CodePapr] {error}");
                    }
                }
                bundled_dotnet_root().map(|root| root.join(name).to_string_lossy().into_owned())
            })
            .unwrap_or_else(|| name.to_string())
    })
}

pub(crate) fn bundled_dotnet_root() -> Option<PathBuf> {
    managed_tool_roots()
        .into_iter()
        .map(|root| root.join("dotnet-sdk"))
        .find(|root| root.join(executable_name("dotnet")).is_file())
}

fn dedupe(commands: Vec<ManagedLspCommand>) -> Vec<ManagedLspCommand> {
    let mut seen = std::collections::HashSet::new();
    let mut deduped = Vec::new();
    for command in commands {
        let key = format!("{}::{}", command.command, command.args.join("\u{1f}"));
        if seen.insert(key) {
            deduped.push(command);
        }
    }
    deduped
}

fn dedupe_paths(paths: Vec<PathBuf>) -> Vec<PathBuf> {
    let mut seen = std::collections::HashSet::new();
    let mut deduped = Vec::new();
    for path in paths {
        let key = path.to_string_lossy().to_string();
        if seen.insert(key) {
            deduped.push(path);
        }
    }
    deduped
}
