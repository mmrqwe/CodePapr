use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex, MutexGuard,
};
use std::time::{Duration, Instant};

use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde::{Deserialize, Serialize};
use tauri::{State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[cfg(target_os = "macos")]
#[path = "macos_accessibility.rs"]
mod accessibility;
#[cfg(windows)]
#[path = "windows_accessibility.rs"]
mod accessibility;
#[cfg(not(any(windows, target_os = "macos")))]
mod accessibility {
    use super::{AccessibleControl, ActionPermit, ControlAction, DesktopWindow};
    pub(super) fn inspect(_: &DesktopWindow) -> Result<Vec<AccessibleControl>, String> {
        Err("Window controls are unavailable on this platform".into())
    }
    pub(super) fn apply(
        _: &DesktopWindow,
        _: &AccessibleControl,
        _: ControlAction,
        _: &ActionPermit,
    ) -> Result<(), String> {
        Err("Window controls are unavailable on this platform".into())
    }
}

#[cfg(target_os = "macos")]
#[path = "macos.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
#[cfg(not(any(windows, target_os = "macos")))]
mod platform {
    use super::{ActionPermit, CapturedWindow, DesktopInput, DesktopWindow};
    pub(super) fn list_windows() -> Result<Vec<DesktopWindow>, String> {
        Err("Computer use is supported on Windows and macOS".into())
    }
    pub(super) fn capture(_: &DesktopWindow) -> Result<CapturedWindow, String> {
        Err("Computer use is unavailable".into())
    }
    pub(super) fn apply(
        _: &DesktopWindow,
        _: &DesktopInput,
        _: &ActionPermit,
    ) -> Result<(), String> {
        Err("Computer use is unavailable".into())
    }
}

const LEASE_DURATION: Duration = Duration::from_secs(10 * 60);
const OBSERVATION_DURATION: Duration = Duration::from_secs(90);
const MAX_PNG_BYTES: usize = 8 * 1024 * 1024;
const MAX_DIMENSION: u32 = 8_192;
const MAX_CONTROLS: usize = 96;

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopWindow {
    id: String,
    title: String,
    app: String,
    #[serde(skip)]
    pid: u32,
    #[serde(skip)]
    x: i32,
    #[serde(skip)]
    y: i32,
    #[serde(skip)]
    width: u32,
    #[serde(skip)]
    height: u32,
}

impl DesktopWindow {
    fn same_window(&self, other: &Self) -> bool {
        self.id == other.id && self.pid == other.pid && self.app == other.app
    }

    fn same_surface(&self, other: &Self) -> bool {
        self.same_named_window(other)
            && (self.x, self.y, self.width, self.height)
                == (other.x, other.y, other.width, other.height)
    }

    fn same_named_window(&self, other: &Self) -> bool {
        self.same_window(other) && self.title == other.title
    }
}

pub(super) struct CapturedWindow {
    png: Vec<u8>,
    width: u32,
    height: u32,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum DesktopInput {
    Click { x: i32, y: i32 },
    Scroll { x: i32, y: i32, lines: i32 },
    Type { text: String },
    Key { key: String },
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ControlAction {
    Press,
    Focus,
}

struct AccessibleControl {
    token: String,
    name: String,
    role: String,
    focused: bool,
    actions: Vec<ControlAction>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopControlRef {
    id: usize,
    name: String,
    role: String,
    focused: bool,
    actions: Vec<ControlAction>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopInspection {
    observation_id: String,
    title: String,
    app: String,
    controls: Vec<DesktopControlRef>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopGrant {
    lease_id: String,
    title: String,
    app: String,
    // The UI displays a local timer and the native lease independently enforces it.
    duration_ms: u64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopObservation {
    observation_id: String,
    title: String,
    app: String,
    width: u32,
    height: u32,
    image_base64: String,
}

struct Snapshot {
    id: String,
    window: DesktopWindow,
    view: SnapshotView,
    expires: Instant,
}

enum SnapshotView {
    Screen { width: u32, height: u32 },
    Controls(Vec<AccessibleControl>),
}

struct Lease {
    id: String,
    window: DesktopWindow,
    snapshot: Option<Snapshot>,
    capturing: Option<String>,
    expires: Instant,
    revoked: Arc<AtomicBool>,
}

struct PendingGrant {
    id: String,
    window: Option<DesktopWindow>,
    expires: Instant,
    confirming: bool,
}

#[derive(Default)]
struct DesktopSession {
    pending: Option<PendingGrant>,
    lease: Option<Lease>,
}

impl DesktopSession {
    fn reserve_grant(&mut self, id: String) {
        self.pending = Some(PendingGrant {
            id,
            window: None,
            expires: Instant::now() + LEASE_DURATION,
            confirming: false,
        });
    }

    fn revoke(&mut self, id: &str) {
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| pending.id == id)
        {
            self.pending = None;
        }
        if self.lease.as_ref().is_some_and(|lease| lease.id == id) {
            self.clear_lease();
        }
    }

    fn clear_lease(&mut self) {
        if let Some(lease) = self.lease.take() {
            lease.revoked.store(true, Ordering::SeqCst);
        }
    }

    fn pending_grant(&mut self, id: &str) -> Result<&mut PendingGrant, String> {
        self.pending
            .as_mut()
            .filter(|pending| pending.id == id && pending.expires > Instant::now())
            .ok_or_else(|| "This window approval is no longer active".into())
    }

    fn finish_grant(&mut self, id: String, target: DesktopWindow) -> Result<DesktopGrant, String> {
        let pending = self.pending_grant(&id)?;
        let confirmed = pending.confirming
            && pending
                .window
                .as_ref()
                .is_some_and(|window| window.same_named_window(&target));
        self.pending = None;
        if !confirmed {
            return Err("The window changed during approval. Select it again.".into());
        }
        self.clear_lease();
        let grant = DesktopGrant {
            lease_id: id.clone(),
            title: target.title.clone(),
            app: target.app.clone(),
            duration_ms: LEASE_DURATION.as_millis() as u64,
        };
        self.lease = Some(Lease {
            id,
            window: target,
            snapshot: None,
            capturing: None,
            expires: Instant::now() + LEASE_DURATION,
            revoked: Arc::new(AtomicBool::new(false)),
        });
        Ok(grant)
    }
}

#[derive(Clone)]
pub(super) struct ActionPermit {
    revoked: Arc<AtomicBool>,
    expires: Instant,
}

impl ActionPermit {
    pub(super) fn ensure_active(&self) -> Result<(), String> {
        if Instant::now() >= self.expires || self.revoked.load(Ordering::SeqCst) {
            return Err("Computer use authorization or observation is no longer active".into());
        }
        Ok(())
    }
}

#[derive(Default)]
struct DesktopUseInner {
    session: Mutex<DesktopSession>,
    // Serialize observations and native input without delaying revocation behind a platform call.
    action: Mutex<()>,
}

impl DesktopUseInner {
    fn lock_action(&self) -> Result<MutexGuard<'_, ()>, String> {
        self.action
            .try_lock()
            .map_err(|_| "Another computer action is running".into())
    }
}

#[derive(Default)]
pub struct DesktopUseState(Arc<DesktopUseInner>);

fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err("Computer use is available only from the main window".into())
    }
}

fn random_id() -> String {
    hex::encode(rand::random::<[u8; 16]>())
}

fn eligible(window: &DesktopWindow) -> bool {
    if window.pid == std::process::id() || window.width < 32 || window.height < 32 {
        return false;
    }
    let app = window.app.to_ascii_lowercase();
    let title = window.title.to_ascii_lowercase();
    if matches!(
        app.trim(),
        "terminal" | "终端" | "終端" | "passwords" | "密码" | "密碼"
    ) {
        return false;
    }
    ![
        "codepapr",
        "cmd.exe",
        "powershell",
        "pwsh",
        "windowsterminal",
        "windows terminal",
        "conhost.exe",
        "opencode",
        "terminal.app",
        "com.apple.terminal",
        "iterm",
        "keychain",
        "com.apple.passwords",
        "1password",
        "bitwarden",
        "keepass",
        "credentialuibroker",
        "securityhealth",
    ]
    .iter()
    .any(|name| app.contains(name))
        && ![
            "windows security",
            "user account control",
            "credential prompt",
            "control panel",
            "windows powershell",
            "command prompt",
            "windows terminal",
            "钥匙串",
            "命令提示符",
            "用户账户控制",
            "windows 安全",
        ]
        .iter()
        .any(|label| title.contains(label))
}

fn current_target(target: &DesktopWindow) -> Result<DesktopWindow, String> {
    platform::list_windows()?
        .into_iter()
        .find(|window| window.same_window(target) && eligible(window))
        .ok_or_else(|| "The approved window is closed, minimized, or unavailable".into())
}

fn active_lease<'a>(lease: &'a mut Option<Lease>, id: &str) -> Result<&'a mut Lease, String> {
    lease
        .as_mut()
        .filter(|lease| lease.id == id && lease.expires > Instant::now())
        .ok_or_else(|| "Select and allow a window in CodePapr to start computer use".into())
}

#[tauri::command]
pub async fn desktop_list(window: WebviewWindow) -> Result<Vec<DesktopWindow>, String> {
    ensure_main_window(&window)?;
    Ok(platform::list_windows()?
        .into_iter()
        .filter(eligible)
        .take(80)
        .collect())
}

#[tauri::command]
pub async fn desktop_begin_grant(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    window_id: String,
) -> Result<String, String> {
    ensure_main_window(&window)?;
    let id = random_id();
    state
        .0
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?
        .reserve_grant(id.clone());
    let target = platform::list_windows().and_then(|windows| {
        windows
            .into_iter()
            .find(|target| target.id == window_id && eligible(target))
            .ok_or_else(|| "That window is unavailable. Refresh the window list.".into())
    });
    let mut session = state
        .0
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?;
    match target {
        Ok(target) => {
            session.pending_grant(&id)?.window = Some(target);
            Ok(id)
        }
        Err(error) => {
            session.revoke(&id);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn desktop_grant(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    request_id: String,
    lang: Option<String>,
) -> Result<Option<DesktopGrant>, String> {
    ensure_main_window(&window)?;
    let target = {
        let mut session = state
            .0
            .session
            .lock()
            .map_err(|_| "Computer use is unavailable")?;
        let pending = session.pending_grant(&request_id)?;
        if pending.confirming {
            return Err("This window approval is already open".into());
        }
        let target = pending
            .window
            .clone()
            .ok_or("This window approval is still being prepared")?;
        pending.confirming = true;
        target
    };
    let (title, message) = match lang.as_deref() {
        Some("en") => (
            "Allow computer use",
            format!("Allow the Agent to view and control this window for up to 10 minutes? Window screenshots or control labels can be sent to the selected model.\n\n{}\n{}", target.title, target.app),
        ),
        Some("zh-TW") => (
            "允許電腦操作",
            format!("允許 Agent 在 10 分鐘內查看並操作這個視窗？視窗截圖或控制項名稱可能會傳給所選的模型。\n\n{}\n{}", target.title, target.app),
        ),
        _ => (
            "允许电脑操作",
            format!("允许 Agent 在 10 分钟内查看并操作这个窗口？窗口截图或控件名称可能会发送给选用的模型。\n\n{}\n{}", target.title, target.app),
        ),
    };
    let (sender, receiver) = tokio::sync::oneshot::channel();
    window
        .dialog()
        .message(message)
        .parent(&window)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancel)
        .show(move |approved| {
            let _ = sender.send(approved);
        });
    if !receiver.await.unwrap_or(false) {
        state
            .0
            .session
            .lock()
            .map_err(|_| "Computer use is unavailable")?
            .revoke(&request_id);
        return Ok(None);
    }
    let current = current_target(&target);
    let mut session = state
        .0
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?;
    match current {
        Ok(target) => session.finish_grant(request_id, target).map(Some),
        Err(error) => {
            session.revoke(&request_id);
            Err(error)
        }
    }
}

#[tauri::command]
pub async fn desktop_revoke(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    lease_id: String,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    state
        .0
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?
        .revoke(&lease_id);
    Ok(())
}

#[tauri::command]
pub async fn desktop_observe(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    lease_id: String,
) -> Result<DesktopObservation, String> {
    ensure_main_window(&window)?;
    let observation_id = random_id();
    let approved = begin_observation(&state, &lease_id, &observation_id)?;
    let (target, image) = tauri::async_runtime::spawn_blocking(move || {
        let target = current_target(&approved)?;
        let image = platform::capture(&target)?;
        if !current_target(&target)?.same_surface(&target) {
            return Err("The window changed during capture. Observe it again.".to_string());
        }
        Ok((target, image))
    })
    .await
    .map_err(|_| "Could not capture the approved window")??;
    if image.width == 0
        || image.height == 0
        || image.width > MAX_DIMENSION
        || image.height > MAX_DIMENSION
        || image.png.len() > MAX_PNG_BYTES
        || !image.png.starts_with(b"\x89PNG\r\n\x1a\n")
    {
        return Err("The approved window could not be captured as a bounded PNG".into());
    }
    finish_observation(
        &state,
        &lease_id,
        &observation_id,
        &target,
        SnapshotView::Screen {
            width: image.width,
            height: image.height,
        },
    )?;
    Ok(DesktopObservation {
        observation_id,
        title: target.title,
        app: target.app,
        width: image.width,
        height: image.height,
        image_base64: STANDARD.encode(image.png),
    })
}

fn begin_observation(
    state: &DesktopUseState,
    lease_id: &str,
    observation_id: &str,
) -> Result<DesktopWindow, String> {
    let _action = state.0.lock_action()?;
    let mut session = state
        .0
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?;
    let lease = active_lease(&mut session.lease, lease_id)?;
    lease.snapshot = None;
    lease.capturing = Some(observation_id.to_owned());
    Ok(lease.window.clone())
}

fn finish_observation(
    state: &DesktopUseState,
    lease_id: &str,
    observation_id: &str,
    target: &DesktopWindow,
    view: SnapshotView,
) -> Result<(), String> {
    let _action = state.0.lock_action()?;
    let mut session = state
        .0
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?;
    let lease = active_lease(&mut session.lease, lease_id)?;
    if lease.capturing.as_deref() != Some(observation_id) {
        return Err("A more recent observation replaced this result".into());
    }
    lease.capturing = None;
    lease.snapshot = Some(Snapshot {
        id: observation_id.to_owned(),
        window: target.clone(),
        view,
        expires: Instant::now() + OBSERVATION_DURATION,
    });
    Ok(())
}

#[tauri::command]
pub async fn desktop_inspect(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    lease_id: String,
) -> Result<DesktopInspection, String> {
    ensure_main_window(&window)?;
    let observation_id = random_id();
    let approved = begin_observation(&state, &lease_id, &observation_id)?;
    let (target, controls) = tauri::async_runtime::spawn_blocking(move || {
        let target = current_target(&approved)?;
        let mut controls = accessibility::inspect(&target)?;
        controls.truncate(MAX_CONTROLS);
        if !current_target(&target)?.same_surface(&target) {
            return Err("The window changed during inspection. Inspect it again.".to_string());
        }
        Ok((target, controls))
    })
    .await
    .map_err(|_| "Could not inspect the approved window")??;
    let public = visible_controls(&controls);
    finish_observation(
        &state,
        &lease_id,
        &observation_id,
        &target,
        SnapshotView::Controls(controls),
    )?;
    Ok(DesktopInspection {
        observation_id,
        title: target.title,
        app: target.app,
        controls: public,
    })
}

fn visible_controls(controls: &[AccessibleControl]) -> Vec<DesktopControlRef> {
    controls
        .iter()
        .enumerate()
        .map(|(index, control)| DesktopControlRef {
            id: index + 1,
            name: control
                .name
                .chars()
                .map(|ch| if ch.is_control() { ' ' } else { ch })
                .take(160)
                .collect(),
            role: control
                .role
                .chars()
                .filter(|ch| !ch.is_control())
                .take(64)
                .collect(),
            focused: control.focused,
            actions: control.actions.clone(),
        })
        .collect()
}

#[tauri::command]
pub async fn desktop_control(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    lease_id: String,
    observation_id: String,
    control_id: usize,
    action: ControlAction,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let state = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _action = state.lock_action()?;
        let (snapshot, permit) = begin_action(&state, &lease_id, &observation_id)?;
        let control = checked_control(&snapshot, control_id, action)?;
        let actual = checked_surface(&snapshot)?;
        permit.ensure_active()?;
        accessibility::apply(&actual, control, action, &permit)
    })
    .await
    .map_err(|_| "Could not operate the approved control")?
}

fn checked_control(
    snapshot: &Snapshot,
    control_id: usize,
    action: ControlAction,
) -> Result<&AccessibleControl, String> {
    let SnapshotView::Controls(controls) = &snapshot.view else {
        return Err("Inspect the approved window before operating a control".into());
    };
    control_id
        .checked_sub(1)
        .and_then(|index| controls.get(index))
        .filter(|control| control.actions.contains(&action))
        .ok_or_else(|| "The control or action was not available in the latest inspection".into())
}

#[tauri::command]
pub async fn desktop_act(
    window: WebviewWindow,
    state: State<'_, DesktopUseState>,
    lease_id: String,
    observation_id: String,
    input: DesktopInput,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    let state = Arc::clone(&state.0);
    tauri::async_runtime::spawn_blocking(move || {
        let _action = state.lock_action()?;
        let (snapshot, permit) = begin_action(&state, &lease_id, &observation_id)?;
        let actual = checked_surface(&snapshot)?;
        let input = checked_input(input, &snapshot)?;
        if let SnapshotView::Controls(controls) = &snapshot.view {
            match &input {
                DesktopInput::Type { .. } => {
                    let focused = focused_text_field(controls)
                        .ok_or("Inspect the focused editable field before typing")?;
                    let current = accessibility::inspect(&actual)?;
                    if !focused_text_field(&current)
                        .is_some_and(|control| control.token == focused.token)
                    {
                        return Err("The editable focus changed. Inspect the window again.".into());
                    }
                }
                DesktopInput::Key { .. } => {
                    accessibility::inspect(&actual)?;
                }
                _ => {}
            }
        }
        permit.ensure_active()?;
        platform::apply(&actual, &input, &permit)
    })
    .await
    .map_err(|_| "Could not send input to the approved window")?
}

fn focused_text_field(controls: &[AccessibleControl]) -> Option<&AccessibleControl> {
    controls.iter().find(|control| {
        control.focused
            && control.actions.contains(&ControlAction::Focus)
            && matches!(
                control.role.as_str(),
                "text field" | "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox"
            )
    })
}

fn checked_surface(snapshot: &Snapshot) -> Result<DesktopWindow, String> {
    let actual = current_target(&snapshot.window)?;
    if actual.same_surface(&snapshot.window) {
        Ok(actual)
    } else {
        Err("The window changed. Observe it again before acting.".into())
    }
}

fn begin_action(
    state: &DesktopUseInner,
    lease_id: &str,
    observation_id: &str,
) -> Result<(Snapshot, ActionPermit), String> {
    let mut session = state
        .session
        .lock()
        .map_err(|_| "Computer use is unavailable")?;
    let lease = active_lease(&mut session.lease, lease_id)?;
    let snapshot = take_snapshot(lease, observation_id)?;
    let permit = ActionPermit {
        revoked: Arc::clone(&lease.revoked),
        expires: lease.expires.min(snapshot.expires),
    };
    Ok((snapshot, permit))
}

fn take_snapshot(lease: &mut Lease, id: &str) -> Result<Snapshot, String> {
    match lease.snapshot.take() {
        Some(snapshot) if snapshot.expires > Instant::now() => {
            if snapshot.id == id {
                return Ok(snapshot);
            }
            lease.snapshot = Some(snapshot);
        }
        _ => {}
    }
    Err("Observe the approved window again before each action".into())
}

fn checked_input(input: DesktopInput, snapshot: &Snapshot) -> Result<DesktopInput, String> {
    fn coordinate(pixel: i32, pixels: u32, size: u32) -> Result<i32, String> {
        if pixel < 0 || pixel as u32 >= pixels {
            return Err("Click and scroll coordinates must be inside the latest screenshot".into());
        }
        Ok((i64::from(pixel) * i64::from(size) / i64::from(pixels)) as i32)
    }
    let point = |x, y| -> Result<(i32, i32), String> {
        let SnapshotView::Screen { width, height } = &snapshot.view else {
            return Err("Take a screenshot before clicking or scrolling by coordinates".into());
        };
        Ok((
            coordinate(x, *width, snapshot.window.width)?,
            coordinate(y, *height, snapshot.window.height)?,
        ))
    };
    match input {
        DesktopInput::Click { x, y } => {
            let (x, y) = point(x, y)?;
            Ok(DesktopInput::Click { x, y })
        }
        DesktopInput::Scroll { x, y, lines } => {
            if lines == 0 || !(-12..=12).contains(&lines) {
                return Err("Scroll lines must be between -12 and 12 and nonzero".into());
            }
            let (x, y) = point(x, y)?;
            Ok(DesktopInput::Scroll { x, y, lines })
        }
        DesktopInput::Type { ref text }
            if !text.is_empty()
                && text.chars().count() <= 2_000
                && !text.chars().any(char::is_control) =>
        {
            Ok(input)
        }
        DesktopInput::Type { .. } => {
            Err("Type accepts 1 to 2000 characters of plain text; use key for controls".into())
        }
        DesktopInput::Key { ref key }
            if [
                "Enter",
                "Tab",
                "Escape",
                "Backspace",
                "Delete",
                "ArrowUp",
                "ArrowDown",
                "ArrowLeft",
                "ArrowRight",
                "Home",
                "End",
                "PageUp",
                "PageDown",
                "Space",
            ]
            .contains(&key.as_str()) =>
        {
            Ok(input)
        }
        DesktopInput::Key { .. } => Err("This key is unavailable for computer use".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Snapshot {
        Snapshot {
            id: "sample".into(),
            window: DesktopWindow {
                id: "window-1".into(),
                title: "Test".into(),
                app: "Fixture".into(),
                pid: std::process::id().wrapping_add(1),
                x: -400,
                y: 30,
                width: 600,
                height: 300,
            },
            view: SnapshotView::Screen {
                width: 1_200,
                height: 600,
            },
            expires: Instant::now() + OBSERVATION_DURATION,
        }
    }

    #[test]
    fn control_commands_require_the_published_observation_and_action() {
        let mut snapshot = sample();
        assert!(checked_control(&snapshot, 1, ControlAction::Press).is_err());

        let controls = vec![AccessibleControl {
            token: "private-runtime-token".into(),
            name: "Run\nchecks".into(),
            role: "button".into(),
            focused: true,
            actions: vec![ControlAction::Press],
        }];
        let result = serde_json::to_value(visible_controls(&controls)).unwrap();
        assert_eq!(
            result,
            serde_json::json!([
                {"id": 1, "name": "Run checks", "role": "button", "focused": true, "actions": ["press"]}
            ])
        );
        snapshot.view = SnapshotView::Controls(controls);
        assert_eq!(
            checked_control(&snapshot, 1, ControlAction::Press)
                .unwrap()
                .token,
            "private-runtime-token"
        );
        assert!(checked_control(&snapshot, 0, ControlAction::Press).is_err());
        assert!(checked_control(&snapshot, 1, ControlAction::Focus).is_err());
        assert!(checked_input(DesktopInput::Click { x: 10, y: 20 }, &snapshot).is_err());
        assert!(checked_input(
            DesktopInput::Type {
                text: "notes".into()
            },
            &snapshot
        )
        .is_ok());
    }

    #[test]
    fn a_focused_button_cannot_be_used_as_a_text_field() {
        let mut control = AccessibleControl {
            token: "focus-token".into(),
            name: "Run checks".into(),
            role: "button".into(),
            focused: true,
            actions: vec![ControlAction::Focus],
        };
        assert!(focused_text_field(std::slice::from_ref(&control)).is_none());
        control.role = "AXTextArea".into();
        assert!(focused_text_field(std::slice::from_ref(&control)).is_some());
        control.focused = false;
        assert!(focused_text_field(std::slice::from_ref(&control)).is_none());
    }

    #[test]
    fn converts_scaled_pixels_and_rejects_the_edges() {
        let snapshot = sample();
        assert!(matches!(
            checked_input(DesktopInput::Click { x: 1199, y: 599 }, &snapshot),
            Ok(DesktopInput::Click { x: 599, y: 299 })
        ));
        assert!(checked_input(DesktopInput::Click { x: 1200, y: 599 }, &snapshot).is_err());
        assert!(checked_input(
            DesktopInput::Scroll {
                x: -1,
                y: 0,
                lines: 1
            },
            &snapshot
        )
        .is_err());
    }

    #[test]
    fn blocks_reused_surfaces_and_protected_windows() {
        let source = sample().window;
        let mut changed = source.clone();
        changed.x += 1;
        assert!(!source.same_surface(&changed));
        changed.pid = source.pid + 1;
        assert!(!source.same_window(&changed));
        assert!(eligible(&source));
        changed.app = "C:\\Windows\\System32\\WindowsPowerShell\\powershell.exe".into();
        assert!(!eligible(&changed));
    }

    #[test]
    fn allows_literal_unicode_and_a_bounded_key_set() {
        let snapshot = sample();
        assert!(checked_input(
            DesktopInput::Type {
                text: "你好🙂".into()
            },
            &snapshot
        )
        .is_ok());
        assert!(checked_input(
            DesktopInput::Type {
                text: "line\nbreak".into()
            },
            &snapshot
        )
        .is_err());
        assert!(checked_input(
            DesktopInput::Key {
                key: "Enter".into()
            },
            &snapshot
        )
        .is_ok());
        assert!(checked_input(
            DesktopInput::Key {
                key: "Alt+F4".into()
            },
            &snapshot
        )
        .is_err());
    }

    #[test]
    fn an_observation_cannot_be_reused() {
        let snapshot = sample();
        let id = snapshot.id.clone();
        let mut lease = Lease {
            id: "lease".into(),
            window: snapshot.window.clone(),
            snapshot: Some(snapshot),
            capturing: None,
            expires: Instant::now() + LEASE_DURATION,
            revoked: Arc::new(AtomicBool::new(false)),
        };
        assert!(take_snapshot(&mut lease, "stale").is_err());
        assert!(take_snapshot(&mut lease, &id).is_ok());
        assert!(take_snapshot(&mut lease, &id).is_err());
    }

    fn pending(id: &str, target: &DesktopWindow) -> PendingGrant {
        PendingGrant {
            id: id.into(),
            window: Some(target.clone()),
            expires: Instant::now() + LEASE_DURATION,
            confirming: true,
        }
    }

    #[test]
    fn a_cancelled_or_replaced_confirmation_cannot_install_a_lease() {
        let target = sample().window;
        let mut session = DesktopSession::default();
        session.pending = Some(pending("cancelled", &target));
        session.revoke("cancelled");
        assert!(session
            .finish_grant("cancelled".into(), target.clone())
            .is_err());

        session.pending = Some(pending("older", &target));
        session.pending = Some(pending("current", &target));
        assert!(session
            .finish_grant("older".into(), target.clone())
            .is_err());
        session.revoke("older");
        assert_eq!(
            session
                .finish_grant("current".into(), target)
                .unwrap()
                .lease_id,
            "current"
        );
        session.revoke("older");
        assert!(active_lease(&mut session.lease, "current").is_ok());
    }

    #[test]
    fn slow_window_lookup_cannot_replace_a_newer_request() {
        let mut session = DesktopSession::default();
        session.reserve_grant("older".into());
        session.reserve_grant("current".into());
        assert!(session.pending_grant("older").is_err());
        session.revoke("older");
        assert!(session.pending_grant("current").is_ok());
    }

    #[test]
    fn approval_is_bound_to_the_title_shown_in_the_dialog() {
        let target = sample().window;
        let mut session = DesktopSession::default();
        session.pending = Some(pending("already-approved", &target));
        session
            .finish_grant("already-approved".into(), target.clone())
            .unwrap();
        session.pending = Some(pending("title-change", &target));
        let mut changed = target.clone();
        changed.title = "Different document".into();
        assert!(session
            .finish_grant("title-change".into(), changed)
            .is_err());
        assert!(active_lease(&mut session.lease, "already-approved").is_ok());

        session.pending = Some(pending("moved", &target));
        let mut moved = target;
        moved.x += 100;
        assert!(session.finish_grant("moved".into(), moved).is_ok());
    }

    #[test]
    fn revocation_reaches_in_progress_preflight_before_dispatch() {
        let state = DesktopUseInner::default();
        let snapshot = sample();
        {
            let mut session = state.session.lock().unwrap();
            session.pending = Some(pending("active", &snapshot.window));
            session
                .finish_grant("active".into(), snapshot.window.clone())
                .unwrap();
            session.lease.as_mut().unwrap().snapshot = Some(snapshot);
        }
        let _action = state.action.lock().unwrap();
        let (_, permit) = begin_action(&state, "active", "sample").unwrap();
        assert!(permit.ensure_active().is_ok());
        state.session.lock().unwrap().revoke("active");
        assert!(permit.ensure_active().is_err());
    }

    #[test]
    fn dispatch_uses_the_earlier_lease_or_observation_deadline() {
        let state = DesktopUseInner::default();
        for (lease_secs, snapshot_secs) in [(20, 40), (40, 20)] {
            let mut snapshot = sample();
            let now = Instant::now();
            snapshot.expires = now + Duration::from_secs(snapshot_secs);
            {
                let mut session = state.session.lock().unwrap();
                session.pending = Some(pending("active", &snapshot.window));
                session
                    .finish_grant("active".into(), snapshot.window.clone())
                    .unwrap();
                let lease = session.lease.as_mut().unwrap();
                lease.expires = now + Duration::from_secs(lease_secs);
                lease.snapshot = Some(snapshot);
            }
            let (_, mut permit) = begin_action(&state, "active", "sample").unwrap();
            assert_eq!(permit.expires, now + Duration::from_secs(20));
            assert!(permit.ensure_active().is_ok());
            permit.expires = Instant::now();
            assert!(permit.ensure_active().is_err());
        }
    }
}
