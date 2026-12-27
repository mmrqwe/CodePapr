//! 内置浏览器 Tauri 命令集。
//!
//! 命令签名与返回结构对齐 `browser::page`（headless Chrome 引擎），
//! 由 `browser::page` 各命令按引擎开关分发到此处。

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::webview::{DownloadEvent, PageLoadEvent, WebviewBuilder};
use tauri::{AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, WebviewUrl};

use crate::browser::page::{
    browser_action_timeout, default_browser_screenshot_path, parse_browser_dom_content_type,
    parse_browser_screenshot_format, parse_browser_selector_kind, write_browser_binary_file,
    MAX_BROWSER_DOM_BYTES,
};
use crate::browser::types::{
    BrowserPageActionResult, BrowserPageCloseResult, BrowserPageDomResult,
    BrowserPageScreenshotResult, BrowserPageSessionResult,
};
use crate::embedded_browser::{
    close_session, find_session_by_label, get_session, insert_session, js, screenshot,
    workspace_key, EmbeddedPageState, EmbeddedSession,
};
use codepapr_core::shared::{parse_browser_url, unix_millis};

const DEFAULT_WEBVIEW_WIDTH: f64 = 1280.0;
const DEFAULT_WEBVIEW_HEIGHT: f64 = 900.0;
const LOAD_WAIT_TIMEOUT: Duration = Duration::from_secs(20);
const EVAL_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// 允许一次跨进程往返取回页面超时错误。
const WAIT_GRACE: Duration = Duration::from_secs(3);

const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

static LABEL_COUNTER: AtomicU64 = AtomicU64::new(1);
static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);
// 仅保护「查询 → 创建 → 登记」，不持锁等待网络或页面回调。
static CREATE_SESSION: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn next_label() -> String {
    format!(
        "embedded-browser-{}",
        LABEL_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn next_token() -> String {
    format!(
        "tok-{}-{}",
        unix_millis().unwrap_or(0),
        TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed)
    )
}

fn state_snapshot(session: &EmbeddedSession) -> (String, String) {
    let state = session
        .state
        .lock()
        .map(|guard| (guard.url.clone(), guard.title.clone()));
    state.unwrap_or_default()
}

fn session_result(session: &EmbeddedSession) -> Result<BrowserPageSessionResult, String> {
    let (url, title) = state_snapshot(session);
    Ok(BrowserPageSessionResult {
        url,
        title,
        workspace_path: session.workspace_path.clone(),
        started_at: session.started_at,
        active: true,
        navigation_warning: None,
    })
}

/// 只读查询内置浏览页会话状态（对齐 headless 的 get_browser_page_state）。
pub(crate) fn embedded_browser_session_state(
    workspace_path: String,
) -> Result<Option<BrowserPageSessionResult>, String> {
    let key = workspace_key(&workspace_path)?;
    match get_session(&key) {
        Some(session) => Ok(Some(session_result(&session)?)),
        None => Ok(None),
    }
}

/// 执行同步 JS 并取回 JSON 结果。
async fn eval_json(
    webview: &tauri::Webview<tauri::Wry>,
    script: &str,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    // eval_with_callback 要求 Fn 闭包（可能多次调用），用 Mutex<Option> 保证只发送一次。
    let tx_slot = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let tx_clone = std::sync::Arc::clone(&tx_slot);
    let script_owned = script.to_string();
    webview
        .eval_with_callback(script_owned, move |result| {
            if let Some(tx) = tx_clone.lock().ok().and_then(|mut guard| guard.take()) {
                let _ = tx.send(result);
            }
        })
        .map_err(|err| format!("JS 执行失败: {err}"))?;

    let raw = tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| format!("JS 执行超时（{} 秒）", timeout.as_secs()))?
        .map_err(|_| "JS 执行通道已关闭".to_string())?;

    serde_json::from_str(&raw).map_err(|err| format!("JS 结果解析失败: {err} | raw: {raw}"))
}

fn extract_error(value: &serde_json::Value) -> String {
    value
        .get("error")
        .and_then(|item| item.as_str())
        .map(|message| message.to_string())
        .unwrap_or_else(|| format!("JS 执行失败: {value}"))
}

/// 首次执行或后续轮询都可能直接完成操作。只在目标还没出现时轮询，绝不重发操作。
async fn run_wait_action(
    webview: &tauri::Webview<tauri::Wry>,
    phase1_script: &str,
    token: &str,
    timeout: Duration,
) -> Result<serde_json::Value, String> {
    let poll_script = js::poll_script(token);
    let deadline = Instant::now() + timeout + WAIT_GRACE;
    let mut script = phase1_script;
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err("等待页面操作完成超时".to_string());
        }
        let mut reply = eval_json(webview, script, remaining.min(EVAL_TIMEOUT)).await?;
        match reply["done"].as_bool() {
            Some(false) => {
                script = &poll_script;
                tokio::time::sleep(POLL_INTERVAL).await;
            }
            Some(true) => {
                let result = reply["result"].take();
                if result["ok"] != true {
                    return Err(extract_error(&result));
                }
                return Ok(result);
            }
            None => return Err(extract_error(&reply)),
        }
    }
}

/// 注册加载等待信号；在触发导航前调用以避免竞态。
fn arm_load_waiter(session: &EmbeddedSession) -> tokio::sync::oneshot::Receiver<String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    if let Ok(mut guard) = session.load_waiter.lock() {
        *guard = Some(tx);
    }
    rx
}

async fn wait_for_load(
    rx: tokio::sync::oneshot::Receiver<String>,
    timeout: Duration,
) -> Result<String, String> {
    tokio::time::timeout(timeout, rx)
        .await
        .map_err(|_| format!("内置浏览器加载超时（{} 秒）", timeout.as_secs()))?
        .map_err(|_| "页面已关闭或导航已被替换".to_string())
}

async fn finish_navigation(
    session: &EmbeddedSession,
    rx: tokio::sync::oneshot::Receiver<String>,
    timeout: Duration,
) -> Result<BrowserPageSessionResult, String> {
    if let Err(error) = wait_for_load(rx, timeout).await {
        // 仅超时的接收端会留下已断开的发送端。被后续导航替换时不能误关新页面。
        let timed_out = session.load_waiter.lock().is_ok_and(|waiter| {
            waiter.as_ref().is_some_and(|tx| tx.is_closed())
        });
        if timed_out {
            close_session(&session.workspace_path, Some(&session.label));
        }
        return Err(error);
    }
    session.ensure_current()?;
    session_result(session)
}

async fn perform_action(
    session: &EmbeddedSession,
    script: &str,
    token: &str,
    timeout: Duration,
    wait_for_navigation: Option<bool>,
) -> Result<(String, String, Option<String>), String> {
    let _operation = session.lock_operation().await?;
    let waiter = wait_for_navigation
        .unwrap_or(false)
        .then(|| arm_load_waiter(session));
    let result = run_wait_action(&session.webview, script, token, timeout).await?;
    let warning = if let Some(rx) = waiter {
        match wait_for_load(rx, timeout).await {
            Ok(url) => {
                // 点击时 JS 仍处在旧文档。导航完成后使用新文档的状态。
                session.ensure_current()?;
                return Ok((url, state_snapshot(session).1, None));
            }
            Err(error) => Some(error),
        }
    } else {
        None
    };
    session.ensure_current()?;
    let (url, title) = state_from_result(&result).unwrap_or_else(|| state_snapshot(session));
    Ok((url, title, warning))
}

fn parse_url(raw: &str) -> Result<url::Url, String> {
    let parsed = parse_browser_url(raw)?;
    url::Url::parse(&parsed).map_err(|err| format!("URL 解析失败: {err}"))
}

fn emit_state_changed(app: &AppHandle, session: &EmbeddedSession) {
    let (url, title) = state_snapshot(session);
    let _ = app.emit(
        "embedded-browser://state-changed",
        json!({
            "workspacePath": session.workspace_path,
            "url": url,
            "title": title,
        }),
    );
}

// ──── 会话生命周期 ────

async fn open_or_navigate(
    app: AppHandle,
    workspace_path: String,
    url: String,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageSessionResult, String> {
    let key = workspace_key(&workspace_path)?;
    let target = parse_url(&url)?;
    let timeout = navigation_timeout(timeout_seconds);
    let creating = CREATE_SESSION.lock().await;

    if let Some(session) = get_session(&key) {
        drop(creating);
        let _operation = session.lock_operation().await?;
        let rx = arm_load_waiter(&session);
        session
            .webview
            .navigate(target)
            .map_err(|err| format!("内置浏览器跳转失败: {err}"))?;
        return finish_navigation(&session, rx, timeout).await;
    }

    let window = app
        .get_window("main")
        .ok_or_else(|| "主窗口不存在，无法创建内置浏览器".to_string())?;

    let label = next_label();
    let state = std::sync::Arc::new(std::sync::Mutex::new(EmbeddedPageState {
        url: target.to_string(),
        title: String::new(),
    }));
    // add_child 返回前，本地页面可能已经触发 Finished。
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let load_waiter = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

    let page_load_state = std::sync::Arc::clone(&state);
    let page_load_waiter = std::sync::Arc::clone(&load_waiter);
    let title_state = std::sync::Arc::clone(&state);
    let new_window_label = label.clone();
    let new_window_app = app.clone();
    let download_workspace = key.clone();

    let builder = WebviewBuilder::new(&label, WebviewUrl::External(target.clone()))
        .focused(false)
        .user_agent(CHROME_USER_AGENT)
        .initialization_script(js::HELPER_INIT_SCRIPT)
        .zoom_hotkeys_enabled(true)
        .on_navigation(|nav_url| matches!(nav_url.scheme(), "http" | "https"))
        .on_page_load(move |webview, payload| {
            if !matches!(payload.event(), PageLoadEvent::Finished) {
                return;
            }
            let finished_url = payload.url().to_string();
            if let Some((_, session)) = find_session_by_label(webview.label()) {
                if let Ok(mut guard) = session.state.lock() {
                    guard.url = finished_url.clone();
                }
                if let Ok(mut waiter) = session.load_waiter.lock() {
                    if let Some(tx) = waiter.take() {
                        let _ = tx.send(finished_url);
                    }
                }
                emit_state_changed(webview.app_handle(), &session);
            } else {
                // 会话尚未登记（首次加载）：直接更新共享状态。
                if let Ok(mut guard) = page_load_state.lock() {
                    guard.url = finished_url.clone();
                }
                if let Ok(mut waiter) = page_load_waiter.lock() {
                    if let Some(tx) = waiter.take() {
                        let _ = tx.send(finished_url);
                    }
                }
            }
        })
        .on_document_title_changed(move |webview, title| {
            if let Some((_, session)) = find_session_by_label(webview.label()) {
                if let Ok(mut guard) = session.state.lock() {
                    guard.title = title;
                }
                emit_state_changed(webview.app_handle(), &session);
            } else if let Ok(mut guard) = title_state.lock() {
                guard.title = title;
            }
        })
        .on_new_window(move |new_url, _features| {
            if matches!(new_url.scheme(), "http" | "https") {
                if let Some(webview) = new_window_app.get_webview(&new_window_label) {
                    let _ = webview.navigate(new_url);
                }
            }
            tauri::webview::NewWindowResponse::Deny
        })
        .on_download(move |_webview, event| {
            if let DownloadEvent::Requested {
                url: download_url,
                destination,
            } = event
            {
                if let Ok(workspace) = codepapr_core::shared::canonical_workspace(&download_workspace) {
                    let file_name = download_url
                        .path_segments()
                        .and_then(|mut segments| segments.next_back())
                        .filter(|name| !name.is_empty())
                        .unwrap_or("download");
                    let sanitized: String = file_name
                        .chars()
                        .map(|ch| {
                            if ch.is_alphanumeric() || matches!(ch, '.' | '-' | '_') {
                                ch
                            } else {
                                '_'
                            }
                        })
                        .collect();
                    let sanitized = if sanitized.is_empty() || sanitized.chars().all(|c| c == '.') {
                        // 纯点文件名("..")会逃逸出 downloads 目录,拒绝并回退。
                        "download".to_string()
                    } else {
                        sanitized
                    };
                    let dir = workspace.join(".CodePapr").join("downloads");
                    let _ = std::fs::create_dir_all(&dir);
                    *destination = dir.join(sanitized);
                }
            }
            true
        });

    // WebView2 按数据目录复用浏览器进程。两种模式分别隔离，避免与
    // 主窗口或尚未退出的旧进程共用启动参数。默认由 Chromium 判断 GPU 兼容性。
    #[cfg(windows)]
    let builder = {
        let root = app
            .path()
            .app_local_data_dir()
            .map_err(|err| format!("获取内置浏览器目录失败: {err}"))?;
        #[cfg(test)]
        let root = std::env::var_os("CODEPAPR_TEST_HOME")
            .map(std::path::PathBuf::from)
            .unwrap_or(root);
        if super::software_rendering() {
            builder
                .data_directory(root.join("embedded-browser-software"))
                .additional_browser_args("--disable-gpu")
        } else {
            builder.data_directory(root.join("embedded-browser"))
        }
    };

    let webview = window
        .add_child(
            builder,
            LogicalPosition::new(0.0, 0.0),
            LogicalSize::new(DEFAULT_WEBVIEW_WIDTH, DEFAULT_WEBVIEW_HEIGHT),
        )
        .map_err(|err| format!("创建内置浏览器失败: {err}"))?;

    // 默认隐藏：面板打开时由前端 show + set_bounds。
    let _ = webview.hide();

    let session = EmbeddedSession {
        label,
        workspace_path: key,
        started_at: unix_millis()?,
        webview,
        state,
        load_waiter,
        operation: Default::default(),
        capture: Default::default(),
    };
    let _operation = session.operation.lock().await;
    insert_session(&session);
    drop(creating);
    let result = finish_navigation(&session, rx, timeout).await?;
    emit_state_changed(&app, &session);
    Ok(result)
}

fn navigation_timeout(seconds: Option<u64>) -> Duration {
    browser_action_timeout(seconds.or(Some(LOAD_WAIT_TIMEOUT.as_secs())))
}

fn require_session(workspace_path: &str) -> Result<(String, EmbeddedSession), String> {
    let key = workspace_key(workspace_path)?;
    let session = get_session(&key)
        .ok_or_else(|| "当前工作区没有活动中的内置浏览会话，请先打开页面。".to_string())?;
    Ok((key, session))
}

// ──── Tauri 命令 ────

#[tauri::command]
pub(crate) async fn embedded_browser_open(
    app: AppHandle,
    workspace_path: String,
    url: String,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageSessionResult, String> {
    open_or_navigate(app, workspace_path, url, timeout_seconds).await
}

#[tauri::command]
pub(crate) async fn embedded_browser_navigate(
    app: AppHandle,
    workspace_path: String,
    url: String,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageSessionResult, String> {
    open_or_navigate(app, workspace_path, url, timeout_seconds).await
}

#[tauri::command]
pub(crate) async fn embedded_browser_reload(
    _app: AppHandle,
    workspace_path: String,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageSessionResult, String> {
    let (_, session) = require_session(&workspace_path)?;
    let _operation = session.lock_operation().await?;
    let rx = arm_load_waiter(&session);
    session
        .webview
        .eval("location.reload()")
        .map_err(|err| format!("内置浏览器刷新失败: {err}"))?;
    finish_navigation(&session, rx, navigation_timeout(timeout_seconds)).await
}

#[tauri::command]
pub(crate) async fn embedded_browser_history(
    _app: AppHandle,
    workspace_path: String,
    direction: String,
) -> Result<BrowserPageSessionResult, String> {
    let (_, session) = require_session(&workspace_path)?;
    let _operation = session.lock_operation().await?;
    let rx = arm_load_waiter(&session);
    let script = match direction.as_str() {
        "forward" => js::HISTORY_FORWARD_SCRIPT,
        _ => js::HISTORY_BACK_SCRIPT,
    };
    session
        .webview
        .eval(script)
        .map_err(|err| format!("内置浏览器历史导航失败: {err}"))?;
    wait_for_load(rx, LOAD_WAIT_TIMEOUT).await?;
    session_result(&session)
}

#[tauri::command]
pub(crate) async fn embedded_browser_click(
    _app: AppHandle,
    workspace_path: String,
    selector: String,
    selector_type: Option<String>,
    wait_for_navigation: Option<bool>,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageActionResult, String> {
    let (_, session) = require_session(&workspace_path)?;
    let selector_kind = parse_browser_selector_kind(selector_type.as_deref())?;
    let timeout = browser_action_timeout(timeout_seconds);
    let token = next_token();
    let script = js::click_script(
        &token,
        &selector,
        selector_kind.label(),
        timeout.as_millis() as u64,
    );

    let (url, title, navigation_warning) =
        perform_action(&session, &script, &token, timeout, wait_for_navigation).await?;
    Ok(BrowserPageActionResult {
        action: "click".to_string(),
        url,
        title,
        selector: Some(selector),
        selector_type: Some(selector_kind.label().to_string()),
        navigation_warning,
    })
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub(crate) async fn embedded_browser_input(
    _app: AppHandle,
    workspace_path: String,
    selector: String,
    text: String,
    selector_type: Option<String>,
    clear: Option<bool>,
    submit: Option<bool>,
    wait_for_navigation: Option<bool>,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageActionResult, String> {
    let (_, session) = require_session(&workspace_path)?;
    let selector_kind = parse_browser_selector_kind(selector_type.as_deref())?;
    let timeout = browser_action_timeout(timeout_seconds);
    let token = next_token();
    let script = js::input_script(
        &token,
        &selector,
        selector_kind.label(),
        &text,
        clear.unwrap_or(true),
        submit.unwrap_or(false),
        timeout.as_millis() as u64,
    );

    let (url, title, navigation_warning) =
        perform_action(&session, &script, &token, timeout, wait_for_navigation).await?;
    Ok(BrowserPageActionResult {
        action: "input".to_string(),
        url,
        title,
        selector: Some(selector),
        selector_type: Some(selector_kind.label().to_string()),
        navigation_warning,
    })
}

#[tauri::command]
pub(crate) async fn embedded_browser_read_dom(
    _app: AppHandle,
    workspace_path: String,
    selector: Option<String>,
    selector_type: Option<String>,
    content_type: Option<String>,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageDomResult, String> {
    let (_, session) = require_session(&workspace_path)?;
    let _operation = session.lock_operation().await?;
    let selector_kind = parse_browser_selector_kind(selector_type.as_deref())?;
    let dom_content_type = parse_browser_dom_content_type(content_type.as_deref())?;
    let timeout = browser_action_timeout(timeout_seconds);
    let token = next_token();
    let script = js::read_dom_script(
        &token,
        selector.as_deref(),
        selector_kind.label(),
        dom_content_type.label(),
        timeout.as_millis() as u64,
    );

    let result = run_wait_action(&session.webview, &script, &token, timeout).await?;
    session.ensure_current()?;

    let content = result
        .get("content")
        .and_then(|item| item.as_str())
        .unwrap_or_default()
        .to_string();
    let (content, truncated) = truncate_dom(content);
    let (url, title) = state_from_result(&result).unwrap_or_else(|| state_snapshot(&session));

    Ok(BrowserPageDomResult {
        url,
        title,
        selector: selector.clone(),
        selector_type: selector.as_ref().map(|_| selector_kind.label().to_string()),
        content_type: dom_content_type.label().to_string(),
        content,
        truncated,
    })
}

#[tauri::command]
pub(crate) async fn embedded_browser_screenshot(
    _app: AppHandle,
    workspace_path: String,
    relative_path: Option<String>,
    selector: Option<String>,
    selector_type: Option<String>,
    format: Option<String>,
    timeout_seconds: Option<u64>,
) -> Result<BrowserPageScreenshotResult, String> {
    let (key, session) = require_session(&workspace_path)?;
    let _capture = session
        .capture
        .try_lock()
        .map_err(|_| "内置浏览器正在截图")?;
    let _operation = session.lock_operation().await?;
    let screenshot_format = parse_browser_screenshot_format(format.as_deref())?;
    let selector_kind = parse_browser_selector_kind(selector_type.as_deref())?;
    let timeout = browser_action_timeout(timeout_seconds);

    let mut capturing = false;
    let bytes = tokio::time::timeout(timeout, async {
        // 元素截图保留内置浏览器语义：滚动到视口中央，然后捕获可见视口。
        if let Some(sel) = selector.as_ref() {
            let scroll_script = js::scroll_into_view_script(sel, selector_kind.label());
            let scrolled = eval_json(&session.webview, &scroll_script, timeout.min(EVAL_TIMEOUT)).await?;
            if scrolled.get("ok").and_then(|item| item.as_bool()) != Some(true) {
                return Err(extract_error(&scrolled));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        capturing = true;
        screenshot::capture_webview_screenshot(session.webview.clone(), screenshot_format).await
    })
    .await
    .map_err(|_| {
        // CapturePreview 没有取消接口，超时后销毁该实例，防止反复堆积原生请求。
        if capturing {
            close_session(&key, Some(&session.label));
            "内置浏览器截图超时，请重新打开页面".to_string()
        } else {
            "内置浏览器截图前定位元素超时".to_string()
        }
    })??;

    session.ensure_current()?;
    let workspace = codepapr_core::shared::canonical_workspace(&key)?;
    let path = write_browser_binary_file(
        &workspace,
        relative_path,
        default_browser_screenshot_path(screenshot_format)?,
        &bytes,
    )?;
    let (url, title) = state_snapshot(&session);

    Ok(BrowserPageScreenshotResult {
        url,
        title,
        path,
        bytes: bytes.len(),
        format: screenshot_format.label().to_string(),
        selector_type: selector.as_ref().map(|_| selector_kind.label().to_string()),
        selector,
    })
}

#[tauri::command]
pub(crate) async fn embedded_browser_close(
    _app: AppHandle,
    workspace_path: String,
) -> Result<BrowserPageCloseResult, String> {
    let key = workspace_key(&workspace_path)?;
    let closed = close_session(&key, None);
    Ok(BrowserPageCloseResult {
        workspace_path: key,
        closed,
    })
}

#[tauri::command]
pub(crate) async fn embedded_browser_get_state(
    _app: AppHandle,
    workspace_path: String,
) -> Result<serde_json::Value, String> {
    let key = workspace_key(&workspace_path)?;
    let Some(session) = get_session(&key) else {
        return Ok(json!({ "active": false }));
    };
    // 优先读页面实时状态（SPA 路由变化不触发 page load 事件），失败回退缓存状态。
    let mut url_title = state_snapshot(&session);
    if let Ok(live) = eval_json(&session.webview, js::STATE_SCRIPT, Duration::from_secs(3)).await {
        if let Some((url, title)) = state_from_result(&live) {
            url_title = (url, title);
        }
    }
    Ok(json!({
        "active": true,
        "url": url_title.0,
        "title": url_title.1,
        "workspacePath": session.workspace_path,
        "startedAt": session.started_at,
    }))
}

#[tauri::command]
pub(crate) async fn embedded_browser_set_bounds(
    _app: AppHandle,
    workspace_path: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<(), String> {
    let (_, session) = require_session(&workspace_path)?;
    if width <= 0.0 || height <= 0.0 {
        return Err("内置浏览器面板尺寸必须为正数".to_string());
    }
    session
        .webview
        .set_bounds(tauri::Rect {
            position: LogicalPosition::new(x, y).into(),
            size: LogicalSize::new(width, height).into(),
        })
        .map_err(|err| format!("调整内置浏览器位置失败: {err}"))
}

#[tauri::command]
pub(crate) async fn embedded_browser_show(
    _app: AppHandle,
    workspace_path: String,
) -> Result<(), String> {
    let (_, session) = require_session(&workspace_path)?;
    session
        .webview
        .show()
        .map_err(|err| format!("显示内置浏览器失败: {err}"))
}

#[tauri::command]
pub(crate) async fn embedded_browser_hide(
    _app: AppHandle,
    workspace_path: String,
) -> Result<(), String> {
    let (_, session) = require_session(&workspace_path)?;
    session
        .webview
        .hide()
        .map_err(|err| format!("隐藏内置浏览器失败: {err}"))
}

// ──── 引擎开关 ────

#[tauri::command]
pub(crate) fn set_browser_engine(
    engine: String,
    software_rendering: Option<bool>,
) -> Result<(), String> {
    super::set_engine_by_label(&engine, software_rendering)
}

#[tauri::command]
pub(crate) fn get_browser_engine() -> Result<String, String> {
    Ok(crate::embedded_browser::engine_label().to_string())
}

// ──── 辅助 ────

fn state_from_result(result: &serde_json::Value) -> Option<(String, String)> {
    let url = result.get("url").and_then(|item| item.as_str())?;
    let title = result
        .get("title")
        .and_then(|item| item.as_str())
        .unwrap_or(url);
    Some((url.to_string(), title.to_string()))
}

fn truncate_dom(content: String) -> (String, bool) {
    if content.len() <= MAX_BROWSER_DOM_BYTES {
        return (content, false);
    }
    let mut end = MAX_BROWSER_DOM_BYTES;
    while !content.is_char_boundary(end) {
        end -= 1;
    }
    (content[..end].to_string(), true)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::sync::oneshot;

    #[tokio::test]
    async fn early_completion_is_preserved() {
        let (tx, rx) = oneshot::channel();
        tx.send("loaded".to_string()).unwrap();
        assert_eq!(wait_for_load(rx, LOAD_WAIT_TIMEOUT).await.unwrap(), "loaded");
    }

    #[tokio::test]
    async fn cancelled_and_stalled_loads_are_not_successes() {
        let (tx, rx) = oneshot::channel();
        drop(tx);
        assert!(wait_for_load(rx, LOAD_WAIT_TIMEOUT).await.unwrap_err().contains("关闭"));
        let (tx, rx) = oneshot::channel();
        assert!(wait_for_load(rx, Duration::ZERO).await.unwrap_err().contains("超时"));
        assert!(tx.is_closed());
    }

    #[test]
    fn navigation_uses_the_requested_timeout_with_limits() {
        assert_eq!(navigation_timeout(None), LOAD_WAIT_TIMEOUT);
        assert_eq!(navigation_timeout(Some(2)), Duration::from_secs(2));
        assert_eq!(navigation_timeout(Some(u64::MAX)), Duration::from_secs(120));
    }
}
