//! 内置浏览器（嵌入式 WebView 引擎）。
//!
//! 用户与 Agent 共用同一个真实 WebView：Agent 的 browser 工具通过
//! Tauri 多 WebView API（`Window::add_child`）在主窗口内嵌一个子 WebView，
//! DOM 操作经 JS 注入完成，用户可在面板中直接浏览/接管。
//!
//! 与 `browser::page`（headless Chrome 引擎）通过引擎开关切换，
//! 命令签名与返回结构保持一致，上层工具契约不变。

pub(crate) mod js;
pub(crate) mod page;
pub(crate) mod screenshot;
#[cfg(all(test, windows))]
mod windows_tests;

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

use codepapr_core::shared::canonical_workspace;

const ENGINE_EMBEDDED: u8 = 0;
const ENGINE_HEADLESS: u8 = 1;

static BROWSER_ENGINE: AtomicU8 = AtomicU8::new(ENGINE_EMBEDDED);
static SOFTWARE_RENDERING: AtomicBool = AtomicBool::new(false);

pub(crate) fn software_rendering() -> bool {
    SOFTWARE_RENDERING.load(Ordering::Relaxed)
}

pub(crate) fn is_embedded_engine() -> bool {
    BROWSER_ENGINE.load(Ordering::Relaxed) == ENGINE_EMBEDDED
}

pub(crate) fn engine_label() -> &'static str {
    if is_embedded_engine() {
        "embedded"
    } else {
        "headless"
    }
}

fn set_engine_by_label(label: &str, software: Option<bool>) -> Result<(), String> {
    let value = match label.trim().to_lowercase().as_str() {
        "embedded" => ENGINE_EMBEDDED,
        "headless" => ENGINE_HEADLESS,
        other => {
            return Err(format!(
                "未知浏览器引擎: {other}（支持 embedded / headless）"
            ))
        }
    };
    if let Some(enabled) = software {
        SOFTWARE_RENDERING.store(enabled, Ordering::Relaxed);
    }
    BROWSER_ENGINE.store(value, Ordering::Relaxed);
    Ok(())
}

/// 页面最后已知状态（on_page_load / title 变化时更新）。
#[derive(Default)]
pub(crate) struct EmbeddedPageState {
    pub url: String,
    pub title: String,
}

#[derive(Clone)]
pub(crate) struct EmbeddedSession {
    pub label: String,
    pub workspace_path: String,
    pub started_at: i64,
    pub webview: tauri::Webview<tauri::Wry>,
    pub state: Arc<Mutex<EmbeddedPageState>>,
    /// navigate/reload 后等待页面加载完成的一次性信号。
    pub load_waiter: Arc<Mutex<Option<tokio::sync::oneshot::Sender<String>>>>,
    /// 同一页面一次只执行一个等待、导航或截图，关闭不排队。
    pub operation: Arc<tokio::sync::Mutex<()>>,
    pub capture: Arc<tokio::sync::Mutex<()>>,
}

static SESSIONS: OnceLock<Mutex<HashMap<String, EmbeddedSession>>> = OnceLock::new();

fn sessions() -> &'static Mutex<HashMap<String, EmbeddedSession>> {
    SESSIONS.get_or_init(|| Mutex::new(HashMap::new()))
}

pub(crate) fn workspace_key(workspace_path: &str) -> Result<String, String> {
    Ok(canonical_workspace(workspace_path)?
        .to_string_lossy()
        .to_string())
}

pub(crate) fn insert_session(session: &EmbeddedSession) {
    let old = sessions().lock().ok().and_then(|mut map| {
        map.insert(session.workspace_path.clone(), session.clone())
    });
    // WebView 回调也需要会话锁，不能持锁调用原生 close。
    if let Some(old) = old {
        old.close();
    }
}

pub(crate) fn get_session(key: &str) -> Option<EmbeddedSession> {
    sessions().lock().ok()?.get(key).cloned()
}

impl EmbeddedSession {
    pub(super) async fn lock_operation(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        let guard = self.operation.lock().await;
        self.ensure_current()?;
        Ok(guard)
    }

    pub(super) fn ensure_current(&self) -> Result<(), String> {
        if get_session(&self.workspace_path).is_some_and(|current| current.label == self.label) {
            Ok(())
        } else {
            Err("页面已关闭或已被替换".to_string())
        }
    }

    fn close(self) {
        if let Ok(mut waiter) = self.load_waiter.lock() {
            waiter.take();
        }
        let _ = self.webview.close();
    }
}

/// 旧请求超时不能关闭同一工作区后来重建的页面。
pub(crate) fn close_session(key: &str, expected_label: Option<&str>) -> bool {
    let session = {
        let Ok(mut map) = sessions().lock() else {
            return false;
        };
        if expected_label.is_some_and(|label| map.get(key).is_none_or(|s| s.label != label)) {
            return false;
        }
        map.remove(key)
    };
    if let Some(session) = session {
        session.close();
        return true;
    }
    false
}

/// 按 webview label 反查会话（on_page_load / title 回调使用）。
pub(crate) fn find_session_by_label(label: &str) -> Option<(String, EmbeddedSession)> {
    let map = sessions().lock().ok()?;
    map.iter()
        .find(|(_, session)| session.label == label)
        .map(|(key, session)| (key.clone(), session.clone()))
}

/// 关闭所有嵌入式浏览器会话（应用退出时调用）。
pub(crate) fn close_all_sessions() {
    let Ok(mut map) = sessions().lock() else {
        return;
    };
    let old = std::mem::take(&mut *map);
    drop(map);
    for session in old.into_values() {
        session.close();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn engine_switch_roundtrip() {
        assert!(!software_rendering());
        set_engine_by_label("headless", Some(true)).unwrap();
        assert!(software_rendering());
        assert!(!is_embedded_engine());
        assert_eq!(engine_label(), "headless");
        set_engine_by_label("embedded", None).unwrap();
        assert!(is_embedded_engine());
        assert_eq!(engine_label(), "embedded");
        assert!(software_rendering());
        assert!(set_engine_by_label("unknown", Some(false)).is_err());
        assert!(software_rendering());
        set_engine_by_label("embedded", Some(false)).unwrap();
        assert!(!software_rendering());
    }
}
