use std::{
    collections::HashMap,
    fs,
    sync::{Mutex, OnceLock},
};

use serde::Serialize;
use tauri::{
    http::{header::HeaderValue, Request, Response, StatusCode},
    UriSchemeContext,
};

use crate::papr_runtime;
use codepapr_core::shell::process_tree::background_command;

static APP_WORKSPACES: OnceLock<Mutex<HashMap<String, String>>> = OnceLock::new();
/// 运行时实际监听端口（占用时可能与 manifest 声明不同）。协议注入 __PAPR_BACKEND_URL 读这里。
static APP_BACKEND_PORTS: OnceLock<Mutex<HashMap<String, u16>>> = OnceLock::new();

fn app_workspaces() -> &'static Mutex<HashMap<String, String>> {
    APP_WORKSPACES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn app_backend_ports() -> &'static Mutex<HashMap<String, u16>> {
    APP_BACKEND_PORTS.get_or_init(|| Mutex::new(HashMap::new()))
}

fn runtime_backend_port(app_id: &str, fallback: Option<u16>) -> Option<u16> {
    app_backend_ports()
        .lock()
        .ok()
        .and_then(|m| m.get(app_id).copied())
        .or(fallback)
}

#[cfg(test)]
pub(crate) fn registered_backend_port(app_id: &str) -> Option<u16> {
    runtime_backend_port(app_id, None)
}

/// Build a plain HTTP response with the given status and body. Status codes
/// are static constants, so response construction cannot fail.
///
/// D-2：刻意不发 `Access-Control-Allow-Origin`——每个 app 独立 origin 的设计
/// 目的就是 app 间隔离，`*` 会让 app A 的 JS fetch 读取 app B 的源码/manifest。
/// 同源 iframe 加载自身资源不需要 ACAO；后端跨源走 http://127.0.0.1:port。
fn resp(status: StatusCode, body: impl Into<Vec<u8>>) -> Response<Vec<u8>> {
    Response::builder()
        .status(status)
        .body(body.into())
        .expect("static status code and header values cannot fail")
}

/// app_id 会被拼进文件服务路径（.CodePapr/apps/<app_id>/...)：拒绝一切
/// 路径形态的 id（"..", 分隔符等），防止注册出能服务 .CodePapr 内部文件
/// （如 project.sqlite）的「应用」。运行时读路径（scan/serve/mtime）保持此
/// 宽校验，存量非规范目录仍可被恢复与卸载。
pub(crate) fn is_valid_app_id(app_id: &str) -> bool {
    !app_id.is_empty()
        && app_id.len() <= 128
        && app_id != "."
        && app_id != ".."
        && !app_id.contains("..")
        && !app_id.contains('/')
        && !app_id.contains('\\')
}

/// D-1：新建路径（market 安装 / 首次注册）用 kebab-case 严格校验，与 TS
/// agent 侧 app_render/app_publish 的 /^[a-z0-9][a-z0-9-]{0,62}$/ 对齐。
/// appId 会成为 URL host——大写会被浏览器引擎小写化（装完即 404），空格/点
/// 生成畸形 origin。
pub(crate) fn is_valid_app_id_strict(app_id: &str) -> bool {
    let bytes = app_id.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || *c == b'-')
}

/// 存量豁免：目录（含 manifest.json）已在盘上时允许继续注册，避免收紧
/// 判掉老用户已装的非规范 id。
fn legacy_app_dir_exists(workspace_path: &str, app_id: &str) -> bool {
    codepapr_core::db::resolve_app_dir(workspace_path, app_id)
        .map(|dir| dir.join("manifest.json").is_file())
        .unwrap_or(false)
}

const NPM_PENDING: &str = ".codepapr-npm-pending";
const NPM_MARKER_CONTENT: &[u8] = b"CodePapr npm install v1\n";

/// 数据库及未完成的依赖安装标志均为私有状态。
pub(crate) fn is_unservable_app_file(file_path: &str) -> bool {
    let lower = file_path.to_ascii_lowercase();
    lower.ends_with(".sqlite")
        || lower.ends_with(".sqlite-wal")
        || lower.ends_with(".sqlite-shm")
        || lower.rsplit(['/', '\\']).next().is_some_and(|name| name.starts_with(NPM_PENDING))
}

fn global_apps_dir() -> Result<std::path::PathBuf, String> {
    codepapr_core::db::global_apps_dir()
}

#[tauri::command]
pub fn register_app_workspace(
    app_id: String,
    workspace_path: String,
    manifest_json: Option<String>,
) -> Result<(), String> {
    if !is_valid_app_id(&app_id) {
        return Err(format!("invalid app id: {app_id}"));
    }
    // D-1：新 id 一律 kebab-case；盘上已有 manifest 的存量非规范 id 豁免
    // （restoreWorkspaceApps 冷启动恢复不能被打挂）。
    if !is_valid_app_id_strict(&app_id) && !legacy_app_dir_exists(&workspace_path, &app_id) {
        return Err(format!(
            "appId '{app_id}' 不合法：新应用 id 必须是 kebab-case（小写字母/数字/连字符，\
             以字母或数字开头，最长 63 字符）"
        ));
    }
    // 注册时同步刷新 manifest 缓存：否则新建/修改后的 app 要等到下一次
    // scan_workspace_apps 才有缓存，期间协议层 CSP fail-open、papr.db/fs
    // 全部报 "manifest not loaded"。
    let manifest = if let Some(json) = &manifest_json {
        let manifest: papr_runtime::manifest::PaprManifest =
            serde_json::from_str(json).map_err(|err| format!("解析 manifest 失败: {err}"))?;
        if manifest.spec != "papr/0.1" {
            return Err(format!("不支持的 manifest spec '{}'", manifest.spec));
        }
        Some(manifest)
    } else {
        // Older clients register only the ID after a scan.
        codepapr_core::db::resolve_app_dir(&workspace_path, &app_id)
            .ok()
            .filter(|dir| dir.join("manifest.json").is_file())
            .map(|dir| papr_runtime::manifest::read_app_manifest(&dir).map(|(manifest, _)| manifest))
            .transpose()?
    };
    let mut map = app_workspaces().lock().unwrap_or_else(|e| e.into_inner());
    if map.get(&app_id).is_some_and(|previous| previous != &workspace_path) {
        unregister_app_backend_port(app_id.clone());
    }
    if let Some(manifest) = manifest {
        papr_runtime::manifest::store_manifest(&app_id, manifest);
    } else {
        papr_runtime::manifest::clear_manifest(&app_id);
    }
    map.insert(app_id.clone(), workspace_path.clone());
    papr_runtime::app_context::register(&app_id, &workspace_path);
    Ok(())
}

#[tauri::command]
pub fn unregister_app_workspace(app_id: String) {
    apply_installation_change(&app_id, None, None);
}

// Installation runs off the main thread. A workspace switch may have
// registered the same app ID for another project while the disk work ran.
pub(crate) fn apply_installation_change(
    app_id: &str,
    expected_workspace: Option<&str>,
    manifest: Option<papr_runtime::manifest::PaprManifest>,
) {
    let mut map = app_workspaces().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(expected) = expected_workspace {
        if map.get(app_id).map(String::as_str) != Some(expected) {
            return;
        }
    }
    unregister_app_backend_port(app_id.to_owned());
    if let Some(manifest) = manifest {
        papr_runtime::manifest::store_manifest(app_id, manifest);
        // A new local install may have replaced the global copy in this same workspace.
        if let Some(workspace) = map.get(app_id) {
            papr_runtime::app_context::register(app_id, workspace);
        }
    } else {
        map.remove(app_id);
        papr_runtime::app_context::unregister(app_id);
        papr_runtime::manifest::clear_manifest(app_id);
    }
}

#[tauri::command]
pub fn register_app_backend_port(app_id: String, port: u16) {
    if !is_valid_app_id(&app_id) {
        return;
    }
    if let Ok(mut map) = app_backend_ports().lock() {
        map.insert(app_id, port);
    }
}

#[tauri::command]
pub fn unregister_app_backend_port(app_id: String) {
    if let Ok(mut map) = app_backend_ports().lock() {
        map.remove(&app_id);
    }
}

/// 先试声明端口与附近的 32 个端口，再由操作系统分配。
#[tauri::command]
pub fn allocate_app_port(preferred: u16) -> Result<u16, String> {
    let preferred = preferred.max(1024);
    (preferred..=preferred.saturating_add(32))
        .chain(std::iter::repeat_n(0, 8))
        .find_map(bindable_port)
        .ok_or_else(|| "没有可用的本地端口".to_string())
}

/// 应用目录里静态前端源码的最新 mtime（毫秒）。
/// 覆盖拆开的 css/js（不再只盯 index.html / app.css / app.js）。
/// AppModal 和插件 overlay 用来在磁盘被改写后自动 reload。
#[tauri::command]
pub fn app_frontend_mtime(workspace_path: String, app_id: String) -> Result<u64, String> {
    if !is_valid_app_id(&app_id) {
        return Err("invalid app id".to_string());
    }
    // 走 resolve_app_dir：global 应用（~/.codepapr/apps/<id>）也要能算出 mtime，
    // 否则热重载轮询对 global 应用恒为 0、永不触发。
    let app_dir = match codepapr_core::db::resolve_app_dir(&workspace_path, &app_id) {
        Ok(dir) => dir,
        Err(_) => return Ok(0),
    };
    let mut latest: u64 = 0;
    collect_frontend_mtime(&app_dir, &mut latest);
    Ok(latest)
}

fn collect_frontend_mtime(dir: &std::path::Path, latest: &mut u64) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name_str = entry.file_name().to_string_lossy().into_owned();
        if skip_app_export_entry(&name_str) || is_unservable_app_file(&name_str) {
            continue;
        }
        let path = entry.path();
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if meta.is_dir() {
            collect_frontend_mtime(&path, latest);
            continue;
        }
        if let Ok(modified) = meta.modified() {
            if let Ok(dur) = modified.duration_since(std::time::UNIX_EPOCH) {
                *latest = (*latest).max(dur.as_millis() as u64);
            }
        }
    }
}

fn app_dir_path(workspace_path: &str, app_id: &str) -> Result<std::path::PathBuf, String> {
    if !is_valid_app_id(app_id) {
        return Err("invalid app id".to_string());
    }
    // 与协议/存储同一解析（workspace manifest 优先 → global → 回退 workspace），
    // 快照/导出/依赖安装不再对 global 应用错位成 <ws>/.CodePapr/apps/<id>。
    codepapr_core::db::resolve_app_dir(workspace_path, app_id)
}

fn skip_app_export_entry(name: &str) -> bool {
    let lower = name.to_ascii_lowercase();
    lower == "node_modules"
        || lower.starts_with(NPM_PENDING)
        || lower == ".versions"
        || lower == "data"
        || lower == "db.sqlite"
        || lower.starts_with("db.sqlite-")
}

/// 有 package.json 且尚未安装依赖时，在 app 目录跑 `npm install`。
/// `allow_network`（缺省 true 保持兼容）来自 app 生效档的 network 轴：
/// 声明离线（network:false）的 app 依赖未装时直接报错，而不是静默联网拉包。
#[tauri::command]
pub async fn install_app_npm_deps(
    workspace_path: String,
    app_id: String,
    allow_network: Option<bool>,
    cancel_token: Option<String>,
) -> Result<String, String> {
    codepapr_core::shell::background::run_cancellable_command_task(cancel_token, move |flag| {
        install_app_npm_deps_impl(workspace_path, app_id, allow_network, Some(flag))
    })
    .await
}

fn install_app_npm_deps_impl(
    workspace_path: String,
    app_id: String,
    allow_network: Option<bool>,
    cancel_flag: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<String, String> {
    use codepapr_core::shared::expanded_path;
    use codepapr_core::shell::sandbox::{sandboxed_command, SandboxAccess};
    use std::time::Duration;

    let allow_network = allow_network.unwrap_or(true);
    let data = crate::app_market_install::AppData::for_id(&app_id);
    let _job = data.try_package_operation()?;
    let app_dir = app_dir_path(&workspace_path, &app_id)?;
    if !app_dir.join("package.json").is_file() {
        return Ok("skipped: no package.json".to_string());
    }
    if app_dir.join("node_modules").is_dir() && !npm_install_pending(&app_dir)? {
        return Ok("skipped: node_modules exists".to_string());
    }
    if !allow_network {
        return Err(
            "该应用声明离线（network: false）且尚未安装依赖：请在应用权限设置中放开网络后重试"
                .to_string(),
        );
    }

    // 沙箱根：workspace 应用用工作区；global 应用（~/.codepapr/apps/<id>）在
    // 工作区之外，非 macOS 的 sandboxed_command 要求 cwd 位于沙箱根内，
    // 因此退化为以 app 目录自身为根（npm install 的写权限本就只应在 app 目录，
    // 也不能取 apps 父目录——那会放行所有其它 global 应用目录）。
    let workspace = match codepapr_core::shared::canonical_workspace(&workspace_path) {
        Ok(ws) if app_dir.starts_with(&ws) => ws,
        _ => app_dir.clone(),
    };
    let workspace = std::fs::canonicalize(&workspace).unwrap_or(workspace);
    let access = SandboxAccess {
        network: allow_network,
        workspace_write: false,
        allow_bind: true,
        allow_codepapr_apps: false,
    };
    let args = vec!["install".to_string(), "--no-fund".to_string(), "--no-audit".to_string()];
    let path = expanded_path();
    let mut cmd = sandboxed_command(&npm_program(&path), &args, &workspace, Some(access), &app_dir)?;
    cmd.env("PATH", path).current_dir(&app_dir);
    install_dependencies(&app_dir, || {
        run_npm_install(cmd, Duration::from_secs(120), cancel_flag)
    })
}

fn npm_install_pending(app_dir: &std::path::Path) -> Result<bool, String> {
    let path = app_dir.join(NPM_PENDING);
    let info = match path.symlink_metadata() {
        Ok(info) => info,
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(format!("无法读取依赖安装状态: {err}")),
    };
    if info.is_file()
        && info.len() == NPM_MARKER_CONTENT.len() as u64
        && fs::read(path).is_ok_and(|bytes| bytes == NPM_MARKER_CONTENT)
    {
        Ok(true)
    } else {
        Err(format!("依赖安装状态与已有文件 {NPM_PENDING} 冲突，已保留原文件"))
    }
}

// npm 在成功前就创建 node_modules。仅记录由本程序发起且尚未完成的安装，
// 既不删除残留目录，也不影响用户预先安装好的离线依赖。
fn install_dependencies(
    app_dir: &std::path::Path,
    install: impl FnOnce() -> Result<String, String>,
) -> Result<String, String> {
    use std::io::Write;
    let path = app_dir.join(NPM_PENDING);
    if !npm_install_pending(app_dir)? {
        let mut marker = tempfile::Builder::new()
            .prefix(NPM_PENDING)
            .tempfile_in(app_dir)
            .map_err(|err| format!("无法暂存依赖安装状态: {err}"))?;
        marker
            .write_all(NPM_MARKER_CONTENT)
            .and_then(|_| marker.as_file().sync_all())
            .map_err(|err| format!("无法写入依赖安装状态: {err}"))?;
        marker.persist_noclobber(&path)
            .map_err(|err| format!("无法保存依赖安装状态: {err}"))?;
    }
    let output = install()?;
    if npm_install_pending(app_dir)? {
        fs::remove_file(path).map_err(|err| format!("无法清除依赖安装状态: {err}"))?;
    }
    Ok(output)
}

fn npm_program(path: &str) -> String {
    // Windows 的 Command::new("npm") 不会自动补 .cmd。按 PATH 顺序找实际启动器。
    if cfg!(windows) {
        for dir in std::env::split_paths(path).filter(|p| p.is_absolute()) {
            for name in ["npm.exe", "npm.cmd", "npm.bat"] {
                let file = dir.join(name);
                if file.is_file() {
                    return file.to_string_lossy().into_owned();
                }
            }
        }
    }
    "npm".to_string()
}

fn run_npm_install(
    cmd: std::process::Command,
    timeout: std::time::Duration,
    cancel_flag: Option<std::sync::Arc<std::sync::atomic::AtomicBool>>,
) -> Result<String, String> {
    let (code, out, err, timed_out) =
        codepapr_core::shell::background::run_captured_command(cmd, timeout, cancel_flag)
            .map_err(|err| format!("npm install 失败: {err}"))?;
    if timed_out {
        return Err(format!("npm install 超时（{}s）", timeout.as_secs()));
    }
    match code {
        Some(0) => Ok(out),
        Some(code) => Err(format!("npm install 失败（退出码 {code}）\n{out}\n{err}")),
        None => Err(format!("npm install 失败（进程异常退出）\n{out}\n{err}")),
    }
}

#[path = "app_runtime/package.rs"]
mod package;

#[tauri::command]
pub async fn papr_snapshot_app(workspace_path: String, app_id: String) -> Result<Option<String>, String> {
    codepapr_core::shared::run_blocking_workspace_task(move || {
        package::snapshot(&workspace_path, &app_id)
    }).await
}

#[tauri::command]
pub async fn papr_export_app(
    workspace_path: String,
    app_id: String,
    dest_zip: String,
) -> Result<(), String> {
    codepapr_core::shared::run_blocking_workspace_task(move || {
        package::export(&workspace_path, &app_id, std::path::Path::new(&dest_zip))
    }).await
}

#[tauri::command]
pub fn check_port_available(port: u16) -> Result<bool, String> {
    // IPv4/IPv6 都探测：node 可能监听 :: 双栈，也可能只监听其一。
    let occupied = port_has_listener(("127.0.0.1", port)) || port_has_listener(("::1", port));
    Ok(!occupied)
}

#[cfg(test)]
#[path = "app_runtime/install_npm_deps_tests.rs"]
mod install_npm_deps_tests;

#[cfg(test)]
#[path = "app_runtime/package_tests.rs"]
mod package_tests;
