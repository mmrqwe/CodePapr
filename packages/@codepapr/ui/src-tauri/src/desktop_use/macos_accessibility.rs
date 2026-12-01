//! Limited accessibility observation of the already approved foreground window.

use std::collections::VecDeque;
use std::ffi::{c_char, c_int, c_void, CStr};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::ptr::null;
use std::time::{Duration, Instant};

use super::platform::{accessible_surface, CfRef, OwnedCf};
use super::{AccessibleControl, ActionPermit, ControlAction, DesktopWindow};

const MAX_DEPTH: usize = 12;
const MAX_CHILDREN: usize = 24;
const MAX_NODES: usize = 96;
const MAX_CONTROLS: usize = 32;
const AX_TIMEOUT: f32 = 0.15;
const TREE_BUDGET: Duration = Duration::from_secs(3);
const UTF8: u32 = 0x0800_0100;
const AX_INVALID_ARGUMENT: i32 = -25201;
const AX_UNSUPPORTED: i32 = -25205;
const AX_NO_VALUE: i32 = -25212;

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    static kCFBooleanTrue: CfRef;
    fn CFArrayGetCount(array: CfRef) -> isize;
    fn CFArrayGetTypeID() -> usize;
    fn CFArrayGetValueAtIndex(array: CfRef, index: isize) -> CfRef;
    fn CFBooleanGetTypeID() -> usize;
    fn CFBooleanGetValue(value: CfRef) -> u8;
    fn CFEqual(left: CfRef, right: CfRef) -> u8;
    fn CFGetTypeID(value: CfRef) -> usize;
    fn CFHash(value: CfRef) -> usize;
    fn CFRetain(value: CfRef) -> CfRef;
    fn CFStringGetTypeID() -> usize;
    fn CFStringCreateWithCString(allocator: CfRef, bytes: *const c_char, encoding: u32) -> CfRef;
    fn CFStringGetCString(string: CfRef, buffer: *mut c_char, size: isize, encoding: u32) -> bool;
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateSystemWide() -> CfRef;
    fn AXUIElementCopyAttributeValue(element: CfRef, name: CfRef, value: *mut CfRef) -> i32;
    fn AXUIElementCopyAttributeValues(
        element: CfRef,
        name: CfRef,
        index: isize,
        max_count: isize,
        values: *mut CfRef,
    ) -> i32;
    fn AXUIElementCopyActionNames(element: CfRef, actions: *mut CfRef) -> i32;
    fn AXUIElementGetPid(element: CfRef, pid: *mut c_int) -> i32;
    fn AXUIElementGetTypeID() -> usize;
    fn AXUIElementIsAttributeSettable(element: CfRef, name: CfRef, settable: *mut u8) -> i32;
    fn AXUIElementPerformAction(element: CfRef, name: CfRef) -> i32;
    fn AXUIElementSetAttributeValue(element: CfRef, name: CfRef, value: CfRef) -> i32;
    fn AXUIElementSetMessagingTimeout(element: CfRef, seconds: f32) -> i32;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: CfRef, kind: u32, output: *mut c_void) -> u8;
}

fn attribute_name(name: &CStr) -> Result<OwnedCf, String> {
    OwnedCf::new(
        unsafe { CFStringCreateWithCString(null(), name.as_ptr(), UTF8) },
        "macOS could not create an Accessibility attribute",
    )
}

fn ax_result(status: i32, value: CfRef) -> Result<Option<OwnedCf>, String> {
    if matches!(status, AX_UNSUPPORTED | AX_NO_VALUE) {
        return Ok(None);
    }
    if status != 0 {
        return Err("macOS Accessibility could not read the control".into());
    }
    OwnedCf::new(value, "macOS Accessibility returned an empty control").map(Some)
}

fn bounded_element(object: OwnedCf) -> Result<OwnedCf, String> {
    let pointer = object.as_ptr();
    if unsafe {
        CFGetTypeID(pointer) != AXUIElementGetTypeID()
            || AXUIElementSetMessagingTimeout(pointer, AX_TIMEOUT) != 0
    } {
        return Err("macOS Accessibility returned an invalid control".into());
    }
    Ok(object)
}

fn attribute(element: &OwnedCf, name: &CStr) -> Result<Option<OwnedCf>, String> {
    let name = attribute_name(name)?;
    let mut value = null();
    let status =
        unsafe { AXUIElementCopyAttributeValue(element.as_ptr(), name.as_ptr(), &mut value) };
    ax_result(status, value)
}

fn element_attribute(element: &OwnedCf, name: &CStr) -> Result<OwnedCf, String> {
    bounded_element(attribute(element, name)?.ok_or("The Accessibility element is unavailable")?)
}

fn array_count(array: &OwnedCf) -> Option<usize> {
    let pointer = array.as_ptr();
    if unsafe { CFGetTypeID(pointer) != CFArrayGetTypeID() } {
        return None;
    }
    usize::try_from(unsafe { CFArrayGetCount(pointer) }).ok()
}

fn children(
    element: &OwnedCf,
    index: usize,
    limit: usize,
) -> Result<Vec<(usize, OwnedCf)>, String> {
    let name = attribute_name(c"AXChildren")?;
    let mut values = null();
    let status = unsafe {
        AXUIElementCopyAttributeValues(
            element.as_ptr(),
            name.as_ptr(),
            index as isize,
            limit as isize,
            &mut values,
        )
    };
    // AX returns illegal argument for an index outside the children array.
    if status == AX_INVALID_ARGUMENT {
        return Ok(Vec::new());
    }
    let Some(values) = ax_result(status, values)? else {
        return Ok(Vec::new());
    };
    let count = array_count(&values).ok_or("Invalid Accessibility children")?;
    Ok((0..count.min(limit))
        .filter_map(|offset| {
            let child = unsafe { CFArrayGetValueAtIndex(values.as_ptr(), offset as isize) };
            if child.is_null() {
                return None;
            }
            let child =
                OwnedCf::new(unsafe { CFRetain(child) }, "Invalid Accessibility child").ok()?;
            bounded_element(child)
                .ok()
                .map(|child| (index + offset, child))
        })
        .collect())
}

fn cf_string(value: CfRef, buffer: &mut [u8]) -> Result<String, String> {
    if value.is_null()
        || unsafe { CFGetTypeID(value) != CFStringGetTypeID() }
        || !unsafe {
            CFStringGetCString(
                value,
                buffer.as_mut_ptr().cast(),
                buffer.len() as isize,
                UTF8,
            )
        }
    {
        return Err("Invalid Accessibility label".into());
    }
    CStr::from_bytes_until_nul(buffer)
        .ok()
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned)
        .ok_or_else(|| "Invalid Accessibility label".into())
}

fn string_attribute(
    element: &OwnedCf,
    name: &CStr,
    buffer: &mut [u8],
) -> Result<Option<String>, String> {
    attribute(element, name)?
        .map(|value| cf_string(value.as_ptr(), buffer))
        .transpose()
}

fn bool_attribute(element: &OwnedCf, name: &CStr) -> Result<Option<bool>, String> {
    attribute(element, name)?
        .map(|value| {
            let pointer = value.as_ptr();
            if unsafe { CFGetTypeID(pointer) != CFBooleanGetTypeID() } {
                return Err("Invalid Accessibility state".into());
            }
            Ok(unsafe { CFBooleanGetValue(pointer) != 0 })
        })
        .transpose()
}

fn position_or_size(element: &OwnedCf, name: &CStr, kind: u32) -> Option<[f64; 2]> {
    let value = attribute(element, name).ok()??;
    let mut pair = [0.0; 2];
    (unsafe {
        CFGetTypeID(value.as_ptr()) == AXValueGetTypeID()
            && AXValueGetValue(value.as_ptr(), kind, pair.as_mut_ptr().cast()) != 0
    } && pair.iter().all(|value: &f64| value.is_finite()))
    .then_some(pair)
}

fn bounds(element: &OwnedCf) -> Option<[f64; 4]> {
    // CGPoint and CGSize are pairs of CGFloat (f64 on arm64 and x86_64).
    let [x, y] = position_or_size(element, c"AXPosition", 1)?;
    let [width, height] = position_or_size(element, c"AXSize", 2)?;
    (width > 0.0 && height > 0.0).then_some([x, y, width, height])
}

fn inside([x, y, width, height]: [f64; 4], [wx, wy, ww, wh]: [f64; 4]) -> bool {
    x >= wx && y >= wy && x + width <= wx + ww && y + height <= wy + wh
}

fn pid_matches(element: &OwnedCf, pid: u32) -> bool {
    let mut current = 0;
    (unsafe { AXUIElementGetPid(element.as_ptr(), &mut current) == 0 })
        && u32::try_from(current).ok() == Some(pid)
}

fn focused_window(window: &DesktopWindow) -> Result<(OwnedCf, [f64; 4]), String> {
    if !unsafe { AXIsProcessTrusted() } {
        return Err(
            "Allow CodePapr under System Settings > Privacy & Security > Accessibility".into(),
        );
    }
    let approved = accessible_surface(window)?;
    let system = bounded_element(OwnedCf::new(
        unsafe { AXUIElementCreateSystemWide() },
        "macOS Accessibility is unavailable",
    )?)?;
    let application = element_attribute(&system, c"AXFocusedApplication")?;
    if !pid_matches(&application, window.pid) {
        return Err("Bring the approved window to the foreground".into());
    }
    let focused = element_attribute(&application, c"AXFocusedWindow")?;
    if !pid_matches(&focused, window.pid)
        || string_attribute(&focused, c"AXRole", &mut [0; 96])?.as_deref() != Some("AXWindow")
        || bool_attribute(&focused, c"AXProtectedContent")? == Some(true)
        || !bounds(&focused).is_some_and(|bounds| {
            bounds
                .into_iter()
                .zip(approved)
                .all(|(ax, cg)| (ax - cg).abs() <= 1.0)
        })
    {
        return Err("macOS could not confirm the approved Accessibility window".into());
    }
    if window.title != window.app
        && string_attribute(&focused, c"AXTitle", &mut [0; 2048])?.as_deref() != Some(&window.title)
    {
        return Err("The approved window title changed".into());
    }
    Ok((focused, approved))
}

fn protected_role(role: &str) -> bool {
    let role = role.to_ascii_lowercase();
    role.contains("secure") || role.contains("password") || role.contains("protected")
}

fn safe_roles(element: &OwnedCf, pid: u32) -> Option<(String, String)> {
    if !pid_matches(element, pid)
        || bool_attribute(element, c"AXProtectedContent").ok()? == Some(true)
        || bool_attribute(element, c"AXHidden").ok()? == Some(true)
    {
        return None;
    }
    let role = string_attribute(element, c"AXRole", &mut [0; 96]).ok()??;
    let subrole = string_attribute(element, c"AXSubrole", &mut [0; 96])
        .ok()?
        .unwrap_or_default();
    (!protected_role(&role) && !protected_role(&subrole)).then_some((role, subrole))
}

pub(super) struct KeyboardFocus {
    system: OwnedCf,
    window: OwnedCf,
    element: OwnedCf,
    pid: u32,
}

pub(super) fn keyboard_focus(window: &DesktopWindow) -> Result<KeyboardFocus, String> {
    let (root, _) = focused_window(window)?;
    let system = bounded_element(OwnedCf::new(
        unsafe { AXUIElementCreateSystemWide() },
        "macOS Accessibility is unavailable",
    )?)?;
    let element = focused_keyboard_element(&system, &root, window.pid)?;
    Ok(KeyboardFocus {
        system,
        window: root,
        element,
        pid: window.pid,
    })
}

impl KeyboardFocus {
    pub(super) fn ensure_current(&self) -> Result<(), String> {
        let current = focused_keyboard_element(&self.system, &self.window, self.pid)?;
        if unsafe { CFEqual(self.element.as_ptr(), current.as_ptr()) == 0 } {
            return Err("Keyboard focus changed. Observe the approved window again.".into());
        }
        Ok(())
    }
}

fn focused_keyboard_element(system: &OwnedCf, root: &OwnedCf, pid: u32) -> Result<OwnedCf, String> {
    let unavailable = "Keyboard focus could not be confirmed in the approved window";
    let application = element_attribute(system, c"AXFocusedApplication")?;
    if !pid_matches(&application, pid) {
        return Err(unavailable.into());
    }
    let window = element_attribute(&application, c"AXFocusedWindow")?;
    if unsafe { CFEqual(root.as_ptr(), window.as_ptr()) == 0 }
        || bool_attribute(&window, c"AXProtectedContent")? == Some(true)
    {
        return Err(unavailable.into());
    }
    let element = element_attribute(&application, c"AXFocusedUIElement")?;
    if safe_roles(&element, pid).is_none() {
        return Err("The focused control is secure, hidden, or unavailable".into());
    }
    let container = element_attribute(&element, c"AXWindow")?;
    if unsafe { CFEqual(root.as_ptr(), container.as_ptr()) == 0 } {
        return Err(unavailable.into());
    }
    Ok(element)
}

fn press_supported(element: &OwnedCf) -> bool {
    let mut actions = null();
    let status = unsafe { AXUIElementCopyActionNames(element.as_ptr(), &mut actions) };
    let Ok(Some(actions)) = ax_result(status, actions) else {
        return false;
    };
    let Some(count) = array_count(&actions) else {
        return false;
    };
    (0..count.min(24)).any(|index| {
        let name = unsafe { CFArrayGetValueAtIndex(actions.as_ptr(), index as isize) };
        cf_string(name, &mut [0; 48]).is_ok_and(|name| name == "AXPress")
    })
}

fn focus_supported(element: &OwnedCf) -> bool {
    let Ok(attribute) = attribute_name(c"AXFocused") else {
        return false;
    };
    let mut supported = 0;
    let status = unsafe {
        AXUIElementIsAttributeSettable(element.as_ptr(), attribute.as_ptr(), &mut supported)
    };
    status == 0 && supported != 0
}

fn describe_control(
    element: &OwnedCf,
    root: &OwnedCf,
    window_bounds: [f64; 4],
    path: &[usize],
    role: String,
    subrole: String,
) -> Option<AccessibleControl> {
    let press_role = matches!(
        role.as_str(),
        "AXButton"
            | "AXCheckBox"
            | "AXRadioButton"
            | "AXLink"
            | "AXPopUpButton"
            | "AXDisclosureTriangle"
            | "AXMenuButton"
            | "AXTab"
            | "AXSwitch"
    );
    let text_role = matches!(
        role.as_str(),
        "AXTextField" | "AXTextArea" | "AXSearchField" | "AXComboBox"
    );
    if !(press_role || text_role)
        || matches!(
            subrole.as_str(),
            "AXCloseButton" | "AXMinimizeButton" | "AXZoomButton" | "AXFullScreenButton"
        )
        || bool_attribute(element, c"AXEnabled").ok()? == Some(false)
    {
        return None;
    }
    let container = element_attribute(element, c"AXWindow").ok()?;
    if unsafe { CFEqual(root.as_ptr(), container.as_ptr()) == 0 } {
        return None;
    }
    let control_bounds = bounds(element).filter(|bounds| inside(*bounds, window_bounds))?;
    let name = string_attribute(element, c"AXTitle", &mut [0; 256])
        .ok()?
        .filter(|title| !title.trim().is_empty());
    let name = match name {
        Some(name) => name,
        None if press_role => string_attribute(element, c"AXDescription", &mut [0; 256]).ok()??,
        None => return None,
    };
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() {
        return None;
    }
    let mut actions = Vec::with_capacity(2);
    if press_role && press_supported(element) {
        actions.push(ControlAction::Press);
    }
    if focus_supported(element) {
        actions.push(ControlAction::Focus);
    }
    if actions.is_empty() {
        return None;
    }
    let identifier = string_attribute(element, c"AXIdentifier", &mut [0; 256]).ok()?;
    let mut hash = DefaultHasher::new();
    unsafe { CFHash(root.as_ptr()) }.hash(&mut hash);
    unsafe { CFHash(element.as_ptr()) }.hash(&mut hash);
    identifier.hash(&mut hash);
    role.hash(&mut hash);
    subrole.hash(&mut hash);
    name.hash(&mut hash);
    control_bounds.map(f64::to_bits).hash(&mut hash);
    let path = path
        .iter()
        .map(usize::to_string)
        .collect::<Vec<_>>()
        .join(".");
    Some(AccessibleControl {
        token: format!("{path}:{:x}", hash.finish()),
        name,
        role,
        actions,
        focused: bool_attribute(element, c"AXFocused")
            .ok()
            .flatten()
            .unwrap_or(false),
    })
}

pub(super) fn inspect(window: &DesktopWindow) -> Result<Vec<AccessibleControl>, String> {
    let (root, window_bounds) = focused_window(window)?;
    let deadline = Instant::now() + TREE_BUDGET;
    let mut pending = VecDeque::new();
    for (index, child) in children(&root, 0, MAX_CHILDREN)? {
        pending.push_back((vec![index], child));
    }
    let mut controls = Vec::new();
    let mut visited = 0;
    while let Some((path, element)) = pending.pop_front() {
        if visited >= MAX_NODES || Instant::now() >= deadline || controls.len() >= MAX_CONTROLS {
            break;
        }
        visited += 1;
        let Some((role, subrole)) = safe_roles(&element, window.pid) else {
            continue;
        };
        if let Some(control) =
            describe_control(&element, &root, window_bounds, &path, role, subrole)
        {
            controls.push(control);
        }
        let limit = MAX_CHILDREN.min(MAX_NODES.saturating_sub(visited + pending.len()));
        if path.len() < MAX_DEPTH && limit > 0 && Instant::now() < deadline {
            if let Ok(children) = children(&element, 0, limit) {
                for (index, child) in children {
                    let mut child_path = path.clone();
                    child_path.push(index);
                    pending.push_back((child_path, child));
                }
            }
        }
    }
    let (still_focused, _) = focused_window(window)?;
    if unsafe { CFEqual(root.as_ptr(), still_focused.as_ptr()) == 0 } {
        return Err("The approved Accessibility window changed during observation".into());
    }
    Ok(controls)
}

fn token_path(token: &str) -> Option<Vec<usize>> {
    let (path, _) = token.split_once(':')?;
    if path.len() > MAX_DEPTH * 3 {
        return None;
    }
    let indexes: Vec<_> = path
        .split('.')
        .map(str::parse::<usize>)
        .collect::<Result<_, _>>()
        .ok()?;
    (indexes.len() <= MAX_DEPTH && indexes.iter().all(|index| *index < MAX_CHILDREN))
        .then_some(indexes)
}

pub(super) fn apply(
    window: &DesktopWindow,
    control: &AccessibleControl,
    action: ControlAction,
    permit: &ActionPermit,
) -> Result<(), String> {
    permit.ensure_active()?;
    let stale = "The accessible control changed; observe the approved window again";
    if !control.actions.contains(&action) {
        return Err("The accessible control does not support the requested action".into());
    }
    let path = token_path(&control.token).ok_or(stale)?;
    let (root, window_bounds) = focused_window(window)?;
    let deadline = Instant::now() + TREE_BUDGET;
    let mut target = None;
    let mut roles = None;
    for &index in &path {
        if Instant::now() >= deadline {
            return Err(stale.into());
        }
        let parent = target.as_ref().unwrap_or(&root);
        let (_, child) = children(parent, index, 1)?.pop().ok_or(stale)?;
        roles = safe_roles(&child, window.pid);
        if roles.is_none() {
            return Err(stale.into());
        }
        target = Some(child);
    }
    let target = target.ok_or(stale)?;
    let (role, subrole) = roles.ok_or(stale)?;
    let current =
        describe_control(&target, &root, window_bounds, &path, role, subrole).ok_or(stale)?;
    if current.token != control.token
        || current.role != control.role
        || current.name != control.name
        || current.actions != control.actions
        || !current.actions.contains(&action)
    {
        return Err(stale.into());
    }
    let (still_focused, _) = focused_window(window)?;
    if unsafe { CFEqual(root.as_ptr(), still_focused.as_ptr()) == 0 }
        || Instant::now() >= deadline
        || safe_roles(&target, window.pid).is_none()
    {
        return Err(stale.into());
    }
    let name = attribute_name(match action {
        ControlAction::Press => c"AXPress",
        ControlAction::Focus => c"AXFocused",
    })?;
    permit.ensure_active()?;
    let status = unsafe {
        match action {
            ControlAction::Press => AXUIElementPerformAction(target.as_ptr(), name.as_ptr()),
            ControlAction::Focus => {
                AXUIElementSetAttributeValue(target.as_ptr(), name.as_ptr(), kCFBooleanTrue)
            }
        }
    };
    if status == 0 {
        Ok(())
    } else {
        Err(
            "macOS Accessibility could not confirm the action; observe again before retrying"
                .into(),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_bounded_control_paths() {
        assert_eq!(token_path("0.23.1:abcd"), Some(vec![0, 23, 1]));
        assert!(token_path("24:abcd").is_none());
        assert!(token_path("-1:abcd").is_none());
        assert!(token_path(":abcd").is_none());
        assert!(token_path(&format!("{}0:abcd", "0.".repeat(MAX_DEPTH))).is_none());
    }

    #[test]
    fn excludes_secure_roles_and_controls_outside_the_window() {
        assert!(protected_role("AXSecureTextField"));
        assert!(protected_role("AXPasswordField"));
        assert!(!protected_role("AXTextField"));
        let window = [-100.0, 30.0, 220.0, 180.0];
        assert!(inside([-99.0, 30.0, 40.0, 60.0], window));
        assert!(!inside([-101.0, 30.0, 40.0, 60.0], window));
        assert!(!inside([-90.0, 200.0, 40.0, 11.0], window));
    }
}
