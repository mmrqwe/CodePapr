use super::{platform, AccessibleControl, ActionPermit, ControlAction, DesktopWindow};
use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::{Duration, Instant},
};
use windows::{
    core::BSTR,
    Win32::{
        Foundation::{HWND, POINT, RECT},
        System::{
            Com::{
                CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
                COINIT_MULTITHREADED, SAFEARRAY,
            },
            Ole::{
                SafeArrayDestroy, SafeArrayGetDim, SafeArrayGetElement, SafeArrayGetLBound,
                SafeArrayGetUBound, SafeArrayGetVartype,
            },
            Variant::VT_I4,
        },
        UI::Accessibility::*,
    },
};

const MAX_NODES: usize = 160;
const MAX_CONTROLS: usize = 64;
const MAX_DEPTH: usize = 16;
const MAX_NAME_UNITS: usize = 200;
const PROVIDER_TIMEOUT_MS: u32 = 500;
const CALL_TIMEOUT: Duration = Duration::from_secs(5);
static UIA_BUSY: AtomicBool = AtomicBool::new(false);

pub(super) fn inspect(window: &DesktopWindow) -> Result<Vec<AccessibleControl>, String> {
    run(window, |tree| {
        let controls = tree.scan(None)?;
        platform::accessibility_target(&tree.window)?;
        Ok(controls
            .into_iter()
            .map(|candidate| candidate.control)
            .collect())
    })
}

pub(super) fn apply(
    window: &DesktopWindow,
    control: &AccessibleControl,
    action: ControlAction,
    permit: &ActionPermit,
) -> Result<(), String> {
    permit.ensure_active()?;
    let token = control.token.clone();
    let name = control.name.clone();
    let role = control.role.clone();
    if !control.actions.contains(&action) {
        return Err("此控件不支持请求的操作".into());
    }
    let permit = permit.clone();
    run(window, move |tree| {
        let candidate = tree
            .scan(Some(&token))?
            .pop()
            .filter(|candidate| {
                candidate.control.name == name
                    && candidate.control.role == role
                    && candidate.control.actions.contains(&action)
            })
            .ok_or("控件已变更或不可用，请重新观察窗口")?;

        let live = tree
            .candidate(&candidate.element, &candidate.control.role)
            .filter(|live| {
                live.control.token == token
                    && live.control.name == name
                    && live.control.actions.contains(&action)
                    && live.point == candidate.point
            })
            .ok_or("控件已变更或不可用，请重新观察窗口")?;
        let _operation = platform::DESKTOP_OPERATION
            .try_lock()
            .map_err(|_| "另一个 Windows 桌面操作正在运行")?;
        let native_point = windows_sys::Win32::Foundation::POINT {
            x: live.point.x,
            y: live.point.y,
        };
        platform::verify_accessibility_input(&tree.window, tree.hwnd.0, native_point)?;
        tree.verify_focus_and_hit(&live.element, live.point)?;

        // Recheck foreground and native hit ownership after other UI Automation calls.
        platform::verify_accessibility_input(&tree.window, tree.hwnd.0, native_point)?;
        if Instant::now() + Duration::from_millis(u64::from(PROVIDER_TIMEOUT_MS)) >= tree.deadline {
            return Err("无障碍控件操作超时，请重新观察窗口".into());
        }
        permit.ensure_active()?;
        unsafe {
            match action {
                ControlAction::Press => live.press.ok_or("此控件不支持按下")?.press(),
                ControlAction::Focus => live.element.SetFocus(),
            }
        }
        .map_err(|_| "Windows 未能执行控件操作，请重新观察窗口确认状态".into())
    })
}

fn run<T: Send + 'static>(
    window: &DesktopWindow,
    operation: impl FnOnce(Tree) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    if UIA_BUSY.swap(true, Ordering::AcqRel) {
        return Err("上一次 Windows 无障碍操作仍在结束，请稍后重试".into());
    }
    let busy = BusyGuard;
    let deadline = Instant::now() + CALL_TIMEOUT;
    let window = window.clone();
    let (sender, receiver) = mpsc::sync_channel(1);
    thread::Builder::new()
        .name("desktop-uia".into())
        .spawn(move || {
            let result = (|| {
                let _dpi = platform::PhysicalCoordinates::enter()?;
                let _com = ComApartment::enter()?;
                let tree = Tree::new(window, deadline)?;
                operation(tree)
            })();
            drop(busy);
            let _ = sender.send(result);
        })
        .map_err(|_| "无法启动 Windows 无障碍线程")?;
    receiver
        .recv_timeout(deadline.saturating_duration_since(Instant::now()))
        .map_err(|_| "Windows 无障碍操作超时，请重新观察窗口确认状态".to_string())?
}

struct BusyGuard;
impl Drop for BusyGuard {
    fn drop(&mut self) {
        UIA_BUSY.store(false, Ordering::Release);
    }
}

struct ComApartment;
impl ComApartment {
    fn enter() -> Result<Self, String> {
        // UI Automation calls run on a windowless MTA worker, never the application UI thread.
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
            .map_err(|_| "无法初始化 Windows 无障碍服务")?;
        Ok(Self)
    }
}
impl Drop for ComApartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

struct Tree {
    window: DesktopWindow,
    hwnd: HWND,
    automation: IUIAutomation2,
    walker: IUIAutomationTreeWalker,
    root: IUIAutomationElement,
    deadline: Instant,
}

impl Tree {
    fn new(window: DesktopWindow, deadline: Instant) -> Result<Self, String> {
        let hwnd = HWND(platform::accessibility_target(&window)?);
        let (automation, walker, root) = unsafe {
            let automation: IUIAutomation2 =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                    .map_err(|_| "Windows UI Automation 不可用")?;
            automation
                .SetConnectionTimeout(PROVIDER_TIMEOUT_MS)
                .and_then(|_| automation.SetTransactionTimeout(PROVIDER_TIMEOUT_MS))
                .map_err(|_| "无法设置 Windows 无障碍操作超时")?;
            let root = automation
                .ElementFromHandle(hwnd)
                .map_err(|_| "该窗口未提供可用的无障碍控件")?;
            let walker = automation
                .RawViewWalker()
                .map_err(|_| "无法读取 Windows 无障碍树")?;
            (automation, walker, root)
        };
        let tree = Self {
            window,
            hwnd,
            automation,
            walker,
            root,
            deadline,
        };
        if !tree.allowed(&tree.root) {
            return Err("无法验证已授权窗口的无障碍身份".into());
        }
        Ok(tree)
    }

    fn allowed(&self, element: &IUIAutomationElement) -> bool {
        unsafe {
            element
                .CurrentProcessId()
                .ok()
                .and_then(|pid| u32::try_from(pid).ok())
                == Some(self.window.pid)
                && element
                    .CurrentIsPassword()
                    .is_ok_and(|password| !password.as_bool())
                && element.CurrentNativeWindowHandle().is_ok_and(|hwnd| {
                    platform::accessibility_child_allowed(self.hwnd.0, hwnd.0, self.window.pid)
                })
        }
    }

    fn scan(&self, target: Option<&str>) -> Result<Vec<Candidate>, String> {
        let mut scanned = 0;
        let mut controls = Vec::new();
        let mut tokens = HashSet::new();
        let mut stack = vec![(self.root.clone(), 0usize)];
        while let Some((element, depth)) = stack.pop() {
            if scanned >= MAX_NODES
                || controls.len() >= MAX_CONTROLS
                || Instant::now() >= self.deadline
            {
                break;
            }
            scanned += 1;
            if depth != 0 {
                if let Ok(sibling) = unsafe { self.walker.GetNextSiblingElement(&element) } {
                    stack.push((sibling, depth));
                }
            }
            // Never request labels or descend into password/foreign subtrees.
            if !self.allowed(&element) {
                continue;
            }
            let Ok(kind) = (unsafe { element.CurrentControlType() }) else {
                continue;
            };
            if depth != 0 && (kind == UIA_TitleBarControlTypeId || kind == UIA_WindowControlTypeId)
            {
                continue;
            }
            if depth != 0 {
                if let Some(candidate) = role(kind).and_then(|role| self.candidate(&element, role))
                {
                    if target.is_some_and(|token| token == candidate.control.token) {
                        return Ok(vec![candidate]);
                    }
                    if target.is_none() && tokens.insert(candidate.control.token.clone()) {
                        controls.push(candidate);
                    }
                }
            }
            if depth < MAX_DEPTH {
                if let Ok(child) = unsafe { self.walker.GetFirstChildElement(&element) } {
                    stack.push((child, depth + 1));
                }
            }
        }
        if target.is_some() && Instant::now() >= self.deadline {
            return Err("查找控件超时，请重新观察窗口".into());
        }
        Ok(controls)
    }

    fn candidate(&self, element: &IUIAutomationElement, role: &str) -> Option<Candidate> {
        if Instant::now() >= self.deadline || !self.allowed(element) {
            return None;
        }
        let (name, point, enabled, focused) = unsafe {
            if element.CurrentIsOffscreen().ok()?.as_bool() {
                return None;
            }
            let point = control_point(element.CurrentBoundingRectangle().ok()?, &self.window)?;
            let name = concise_name(&element.CurrentName().ok()?);
            let enabled = element.CurrentIsEnabled().ok()?.as_bool();
            let focused = element
                .CurrentHasKeyboardFocus()
                .is_ok_and(|focused| focused.as_bool());
            (name, point, enabled, focused)
        };
        let press = enabled
            .then(|| PressPattern::for_control(element, role))
            .flatten();
        let mut actions = Vec::new();
        if press.is_some() {
            actions.push(ControlAction::Press);
        }
        if enabled && role == "text field" && editable(element) {
            actions.push(ControlAction::Focus);
        }
        if name.is_empty() && actions.is_empty() {
            return None;
        }
        Some(Candidate {
            control: AccessibleControl {
                token: runtime_token(element)?,
                name,
                role: role.into(),
                actions,
                focused,
            },
            element: element.clone(),
            point,
            press,
        })
    }

    fn verify_focus_and_hit(
        &self,
        element: &IUIAutomationElement,
        point: POINT,
    ) -> Result<(), String> {
        let hit = unsafe { self.automation.ElementFromPoint(point) }
            .map_err(|_| "无法验证控件的可见位置")?;
        if !self.belongs_to(&hit, element) {
            return Err("目标控件已被遮挡或发生变化，请重新观察".into());
        }
        let focus =
            unsafe { self.automation.GetFocusedElement() }.map_err(|_| "无法验证当前无障碍焦点")?;
        if !self.belongs_to(&focus, &self.root) {
            return Err("当前无障碍焦点受保护或在其他窗口".into());
        }
        Ok(())
    }

    fn belongs_to(&self, element: &IUIAutomationElement, ancestor: &IUIAutomationElement) -> bool {
        let mut current = element.clone();
        for _ in 0..=MAX_DEPTH {
            if Instant::now() >= self.deadline || !self.allowed(&current) {
                break;
            }
            if unsafe { self.automation.CompareElements(&current, ancestor) }
                .is_ok_and(|equal| equal.as_bool())
            {
                return true;
            }
            let Ok(parent) = (unsafe { self.walker.GetParentElement(&current) }) else {
                break;
            };
            current = parent;
        }
        false
    }
}

struct Candidate {
    control: AccessibleControl,
    element: IUIAutomationElement,
    point: POINT,
    press: Option<PressPattern>,
}

enum PressPattern {
    Invoke(IUIAutomationInvokePattern),
    Toggle(IUIAutomationTogglePattern),
    Select(IUIAutomationSelectionItemPattern),
}
impl PressPattern {
    fn for_control(element: &IUIAutomationElement, role: &str) -> Option<Self> {
        if role == "check box" {
            return unsafe { element.GetCurrentPatternAs(UIA_TogglePatternId) }
                .ok()
                .map(Self::Toggle);
        }
        if role == "radio button" {
            return unsafe { element.GetCurrentPatternAs(UIA_SelectionItemPatternId) }
                .ok()
                .map(Self::Select);
        }
        if !matches!(
            role,
            "button"
                | "link"
                | "menu item"
                | "list item"
                | "tree item"
                | "tab"
                | "combo box"
                | "data item"
        ) {
            return None;
        }
        let invoke = unsafe { element.GetCurrentPatternAs(UIA_InvokePatternId) }
            .ok()
            .map(Self::Invoke);
        let toggle = unsafe { element.GetCurrentPatternAs(UIA_TogglePatternId) }
            .ok()
            .map(Self::Toggle);
        let select = unsafe { element.GetCurrentPatternAs(UIA_SelectionItemPatternId) }
            .ok()
            .map(Self::Select);
        let mut available = [invoke, toggle, select].into_iter().flatten();
        let first = available.next()?;
        available.next().is_none().then_some(first)
    }

    unsafe fn press(self) -> windows::core::Result<()> {
        unsafe {
            match self {
                Self::Invoke(pattern) => pattern.Invoke(),
                Self::Toggle(pattern) => pattern.Toggle(),
                Self::Select(pattern) => pattern.Select(),
            }
        }
    }
}

fn editable(element: &IUIAutomationElement) -> bool {
    unsafe {
        if !element
            .CurrentIsKeyboardFocusable()
            .is_ok_and(|focus| focus.as_bool())
        {
            return false;
        }
        element
            .GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId)
            .is_ok_and(|pattern| {
                pattern
                    .CurrentIsReadOnly()
                    .is_ok_and(|read_only| !read_only.as_bool())
            })
    }
}

#[allow(non_upper_case_globals)] // Match Windows SDK constants with their published names.
fn role(kind: UIA_CONTROLTYPE_ID) -> Option<&'static str> {
    Some(match kind {
        UIA_ButtonControlTypeId | UIA_SplitButtonControlTypeId => "button",
        UIA_CheckBoxControlTypeId => "check box",
        UIA_RadioButtonControlTypeId => "radio button",
        UIA_EditControlTypeId => "text field",
        UIA_TextControlTypeId | UIA_HeaderItemControlTypeId => "text",
        UIA_HyperlinkControlTypeId => "link",
        UIA_MenuItemControlTypeId => "menu item",
        UIA_ListItemControlTypeId => "list item",
        UIA_TreeItemControlTypeId => "tree item",
        UIA_TabItemControlTypeId => "tab",
        UIA_ComboBoxControlTypeId => "combo box",
        UIA_DataItemControlTypeId => "data item",
        UIA_DocumentControlTypeId => "document",
        UIA_ProgressBarControlTypeId => "progress",
        UIA_SliderControlTypeId => "slider",
        UIA_ImageControlTypeId => "image",
        _ => return None,
    })
}

fn concise_name(value: &BSTR) -> String {
    let units: &[u16] = value;
    let end = units.len().min(MAX_NAME_UNITS);
    String::from_utf16_lossy(&units[..end])
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

fn control_point(rect: RECT, window: &DesktopWindow) -> Option<POINT> {
    let left = i64::from(rect.left.max(window.x));
    let top = i64::from(rect.top.max(window.y));
    let right = i64::from(rect.right).min(i64::from(window.x) + i64::from(window.width));
    let bottom = i64::from(rect.bottom).min(i64::from(window.y) + i64::from(window.height));
    (left < right && top < bottom).then(|| POINT {
        x: (left + (right - left) / 2) as i32,
        y: (top + (bottom - top) / 2) as i32,
    })
}

struct RuntimeId(*mut SAFEARRAY);
impl Drop for RuntimeId {
    fn drop(&mut self) {
        let _ = unsafe { SafeArrayDestroy(self.0) };
    }
}

fn runtime_token(element: &IUIAutomationElement) -> Option<String> {
    let raw = unsafe { element.GetRuntimeId() }.ok()?;
    if raw.is_null() {
        return None;
    }
    let id = RuntimeId(raw);
    let mut parts = Vec::new();
    // UI Automation documents RuntimeId as a one-dimensional array of 32-bit integers.
    unsafe {
        if SafeArrayGetDim(id.0) != 1 || SafeArrayGetVartype(id.0).ok()? != VT_I4 {
            return None;
        }
        let first = SafeArrayGetLBound(id.0, 1).ok()?;
        let last = SafeArrayGetUBound(id.0, 1).ok()?;
        if !(0..32).contains(&last.checked_sub(first)?) {
            return None;
        }
        for index in first..=last {
            let mut item = 0i32;
            SafeArrayGetElement(id.0, &index, (&mut item as *mut i32).cast()).ok()?;
            parts.push(format!("{:08x}", item as u32));
        }
    }
    Some(parts.join("-"))
}
