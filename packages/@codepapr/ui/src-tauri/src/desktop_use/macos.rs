use std::ffi::{c_void, CStr};
use std::ptr::{null, NonNull};
use std::sync::{mpsc, OnceLock};
use std::time::Duration;

use block2::RcBlock;
use objc2::rc::{autoreleasepool, Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject, Bool};
use objc2::{msg_send, AnyThread};
use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
use objc2_core_graphics::CGImage;
use objc2_foundation::{NSDictionary, NSError};

use super::accessibility::{keyboard_focus, KeyboardFocus};
use super::{ActionPermit, CapturedWindow, DesktopInput, DesktopWindow};

pub(super) type CfRef = *const c_void;
const ONSCREEN_WINDOWS: u32 = (1 << 0) | (1 << 4);
const UTF8_ENCODING: u32 = 0x0800_0100;
const MAX_CAPTURE_SIDE: f64 = 4_096.0;
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(12);

#[derive(Clone, Copy, Default)]
#[repr(C)]
struct Point {
    x: f64,
    y: f64,
}

// CGPoint and CGSize both contain two CGFloat values on supported macOS CPUs.
#[derive(Clone, Copy, Default)]
#[repr(C)]
struct Rect {
    origin: Point,
    size: Point,
}

impl Rect {
    fn contains(self, point: Point) -> bool {
        point.x >= self.origin.x
            && point.x < self.origin.x + self.size.x
            && point.y >= self.origin.y
            && point.y < self.origin.y + self.size.y
    }

    fn overlaps(self, other: Self) -> bool {
        self.origin.x < other.origin.x + other.size.x
            && other.origin.x < self.origin.x + self.size.x
            && self.origin.y < other.origin.y + other.size.y
            && other.origin.y < self.origin.y + self.size.y
    }
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFRelease(value: CfRef);
    fn CFArrayGetCount(array: CfRef) -> isize;
    fn CFArrayGetValueAtIndex(array: CfRef, index: isize) -> CfRef;
    fn CFDictionaryGetValue(dict: CfRef, key: CfRef) -> CfRef;
    fn CFNumberGetValue(number: CfRef, kind: i32, value: *mut c_void) -> bool;
    fn CFStringGetCString(
        string: CfRef,
        buffer: *mut libc::c_char,
        size: isize,
        encoding: u32,
    ) -> bool;
    fn CFStringCreateWithCString(
        allocator: CfRef,
        bytes: *const libc::c_char,
        encoding: u32,
    ) -> CfRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    static kCGWindowNumber: CfRef;
    static kCGWindowOwnerPID: CfRef;
    static kCGWindowOwnerName: CfRef;
    static kCGWindowName: CfRef;
    static kCGWindowLayer: CfRef;
    static kCGWindowBounds: CfRef;
    static kCGWindowAlpha: CfRef;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGPreflightPostEventAccess() -> bool;
    fn CGWindowListCopyWindowInfo(options: u32, relative_to: u32) -> CfRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CfRef, rect: *mut Rect) -> bool;
    fn CGGetDisplaysWithPoint(point: Point, max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGImageGetWidth(image: CfRef) -> usize;
    fn CGImageGetHeight(image: CfRef) -> usize;
    fn CGEventCreateMouseEvent(source: CfRef, event_type: u32, point: Point, button: u32) -> CfRef;
    fn CGEventCreateScrollWheelEvent(
        source: CfRef,
        units: u32,
        wheel_count: u32,
        first_wheel: i32,
        ...
    ) -> CfRef;
    fn CGEventSetLocation(event: CfRef, point: Point);
    fn CGEventCreateKeyboardEvent(source: CfRef, key: u16, down: bool) -> CfRef;
    fn CGEventKeyboardSetUnicodeString(event: CfRef, length: usize, input: *const u16);
    fn CGEventPostToPid(pid: libc::pid_t, event: CfRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> bool;
    fn AXUIElementCreateSystemWide() -> CfRef;
    fn AXUIElementCopyAttributeValue(element: CfRef, name: CfRef, value: *mut CfRef) -> i32;
    fn AXUIElementGetPid(element: CfRef, pid: *mut libc::pid_t) -> i32;
}

/// Owns objects returned by Core Foundation Create and Copy APIs.
pub(super) struct OwnedCf(NonNull<c_void>);

impl OwnedCf {
    pub(super) fn new(pointer: CfRef, error: &str) -> Result<Self, String> {
        NonNull::new(pointer.cast_mut())
            .map(Self)
            .ok_or_else(|| error.to_string())
    }

    pub(super) fn as_ptr(&self) -> CfRef {
        self.0.as_ptr()
    }
}

impl Drop for OwnedCf {
    fn drop(&mut self) {
        unsafe { CFRelease(self.as_ptr()) };
    }
}

struct WindowInfo {
    window: DesktopWindow,
    bounds: Rect,
    layer: i64,
}

fn dictionary_number(dict: CfRef, key: CfRef) -> Option<i64> {
    let number = unsafe { CFDictionaryGetValue(dict, key) };
    let mut value = 0i64;
    (!number.is_null() && unsafe { CFNumberGetValue(number, 4, (&mut value as *mut i64).cast()) })
        .then_some(value)
}

fn dictionary_string(dict: CfRef, key: CfRef) -> String {
    let string = unsafe { CFDictionaryGetValue(dict, key) };
    let mut buffer = [0u8; 2_048];
    if string.is_null()
        || !unsafe {
            CFStringGetCString(
                string,
                buffer.as_mut_ptr().cast(),
                buffer.len() as isize,
                UTF8_ENCODING,
            )
        }
    {
        return String::new();
    }
    CStr::from_bytes_until_nul(&buffer)
        .map(|string| string.to_string_lossy().into_owned())
        .unwrap_or_default()
}

fn window_info(dict: CfRef) -> Option<WindowInfo> {
    if dict.is_null() {
        return None;
    }
    let id = u32::try_from(dictionary_number(dict, unsafe { kCGWindowNumber })?).ok()?;
    let pid = u32::try_from(dictionary_number(dict, unsafe { kCGWindowOwnerPID })?).ok()?;
    let layer = dictionary_number(dict, unsafe { kCGWindowLayer })?;
    let bounds = unsafe { CFDictionaryGetValue(dict, kCGWindowBounds) };
    let mut rect = Rect::default();
    if id == 0
        || bounds.is_null()
        || !unsafe { CGRectMakeWithDictionaryRepresentation(bounds, &mut rect) }
        || rect.size.x < 1.0
        || rect.size.y < 1.0
    {
        return None;
    }
    let alpha = unsafe { CFDictionaryGetValue(dict, kCGWindowAlpha) };
    let mut opacity = 1.0f64;
    if !alpha.is_null() {
        unsafe { CFNumberGetValue(alpha, 6, (&mut opacity as *mut f64).cast()) };
    }
    if opacity <= 0.0 {
        return None;
    }
    let app = dictionary_string(dict, unsafe { kCGWindowOwnerName });
    let title = dictionary_string(dict, unsafe { kCGWindowName });
    Some(WindowInfo {
        window: DesktopWindow {
            id: id.to_string(),
            title: if title.is_empty() { app.clone() } else { title },
            app,
            pid,
            x: rect.origin.x.round() as i32,
            y: rect.origin.y.round() as i32,
            width: rect.size.x.round() as u32,
            height: rect.size.y.round() as u32,
        },
        bounds: rect,
        layer,
    })
}

fn onscreen_windows() -> Result<Vec<WindowInfo>, String> {
    // Quartz lists onscreen windows in z-order, front to back.
    let array = OwnedCf::new(
        unsafe { CGWindowListCopyWindowInfo(ONSCREEN_WINDOWS, 0) },
        "macOS did not return any window information",
    )?;
    let count = unsafe { CFArrayGetCount(array.as_ptr()) };
    Ok((0..count)
        .filter_map(|index| window_info(unsafe { CFArrayGetValueAtIndex(array.as_ptr(), index) }))
        .collect())
}

fn require_screen_recording() -> Result<(), String> {
    if unsafe { CGPreflightScreenCaptureAccess() } {
        Ok(())
    } else {
        Err("Open System Settings > Privacy & Security > Screen & System Audio Recording (Screen Recording on some versions). Use + to add CodePapr.app if needed, enable screen recording, then reopen CodePapr.".into())
    }
}

fn screen_capture_class(name: &CStr) -> Result<&'static AnyClass, String> {
    static LOADED: OnceLock<bool> = OnceLock::new();
    let loaded = *LOADED.get_or_init(|| unsafe {
        !libc::dlopen(
            c"/System/Library/Frameworks/ScreenCaptureKit.framework/ScreenCaptureKit".as_ptr(),
            libc::RTLD_LAZY | libc::RTLD_LOCAL,
        )
        .is_null()
    });
    if loaded {
        if let Some(class) = AnyClass::get(name) {
            return Ok(class);
        }
    }
    Err("Computer use screenshots require macOS 14 or newer".into())
}

pub(super) fn list_windows() -> Result<Vec<DesktopWindow>, String> {
    require_screen_recording()?;
    Ok(onscreen_windows()?
        .into_iter()
        .filter(|info| info.layer == 0 && !info.window.app.is_empty())
        .map(|info| info.window)
        .collect())
}

fn current_index(windows: &[WindowInfo], target: &DesktopWindow) -> Result<usize, String> {
    windows
        .iter()
        .position(|info| info.layer == 0 && info.window.same_surface(target))
        .ok_or_else(|| "The approved window changed, was minimized, or was closed".into())
}

pub(super) fn accessible_surface(window: &DesktopWindow) -> Result<[f64; 4], String> {
    require_screen_recording()?;
    let windows = onscreen_windows()?;
    let index = current_index(&windows, window)?;
    let bounds = windows[index].bounds;
    if windows[..index]
        .iter()
        .any(|item| item.layer == 0 || item.bounds.overlaps(bounds))
    {
        return Err("Bring the approved window to the foreground and uncover it".into());
    }
    if windows.iter().skip(index + 1).any(|item| {
        item.layer == 0
            && item.window.pid == window.pid
            && item.window.title == window.title
            && (item.window.x, item.window.y, item.window.width, item.window.height)
                == (window.x, window.y, window.width, window.height)
    }) {
        return Err("macOS could not uniquely identify the approved window".into());
    }
    Ok([bounds.origin.x, bounds.origin.y, bounds.size.x, bounds.size.y])
}

pub(super) fn capture(window: &DesktopWindow) -> Result<CapturedWindow, String> {
    let manager = screen_capture_class(c"SCScreenshotManager")?;
    require_screen_recording()?;
    current_index(&onscreen_windows()?, window)?;
    let window_number = window
        .id
        .parse::<u32>()
        .map_err(|_| "Invalid macOS window identifier")?;
    let target = window.clone();
    let content_class = screen_capture_class(c"SCShareableContent")?;
    let (sender, receiver) = mpsc::sync_channel(1);

    autoreleasepool(|_| {
        let block = RcBlock::new(move |content: *mut AnyObject, error: *mut NSError| {
            autoreleasepool(|_| {
                let result = if content.is_null() || !error.is_null() {
                    Err("ScreenCaptureKit could not list capturable windows".to_string())
                } else {
                    // ScreenCaptureKit keeps callback arguments alive for the callback.
                    capture_shareable_window(
                        unsafe { &*content },
                        manager,
                        window_number,
                        &target,
                        sender.clone(),
                    )
                };
                if let Err(error) = result {
                    let _ = sender.try_send(Err(error));
                }
            });
        });
        let _: () = unsafe {
            msg_send![content_class, getShareableContentExcludingDesktopWindows: Bool::YES,
                onScreenWindowsOnly: Bool::YES, completionHandler: &*block]
        };
    });

    let captured = receiver
        .recv_timeout(CAPTURE_TIMEOUT)
        .map_err(|_| "macOS window screenshot did not complete")??;
    current_index(&onscreen_windows()?, window)?;
    Ok(captured)
}

fn capture_shareable_window(
    content: &AnyObject,
    manager: &AnyClass,
    window_number: u32,
    target: &DesktopWindow,
    sender: mpsc::SyncSender<Result<CapturedWindow, String>>,
) -> Result<(), String> {
    let windows: Retained<AnyObject> = unsafe { msg_send![content, windows] };
    let count: usize = unsafe { msg_send![&*windows, count] };
    let mut selected = None;
    for index in 0..count {
        let window: Retained<AnyObject> = unsafe { msg_send![&*windows, objectAtIndex: index] };
        let id: u32 = unsafe { msg_send![&*window, windowID] };
        if id == window_number {
            let application: Option<Retained<AnyObject>> =
                unsafe { msg_send![&*window, owningApplication] };
            let application = application.ok_or("The window owner is unavailable")?;
            let pid: libc::pid_t = unsafe { msg_send![&*application, processID] };
            if u32::try_from(pid).ok() == Some(target.pid) {
                selected = Some(window);
            }
            break;
        }
    }
    let selected = selected.ok_or("The approved window is no longer capturable")?;
    let filter_class = screen_capture_class(c"SCContentFilter")?;
    let allocation: Allocated<AnyObject> = unsafe { msg_send![filter_class, alloc] };
    let filter: Retained<AnyObject> =
        unsafe { msg_send![allocation, initWithDesktopIndependentWindow: &*selected] };
    let scale: f32 = unsafe { msg_send![&*filter, pointPixelScale] };
    let scale = f64::from(scale)
        .max(1.0)
        .min(MAX_CAPTURE_SIDE / f64::from(target.width.max(target.height)));
    let width = (f64::from(target.width) * scale).round().max(1.0) as usize;
    let height = (f64::from(target.height) * scale).round().max(1.0) as usize;

    let config_class = screen_capture_class(c"SCStreamConfiguration")?;
    let config: Retained<AnyObject> = unsafe { msg_send![config_class, new] };
    let block = RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
        let result = autoreleasepool(|_| {
            if image.is_null() || !error.is_null() {
                Err("ScreenCaptureKit could not capture the approved window".into())
            } else {
                encode_png(unsafe { &*image })
            }
        });
        let _ = sender.try_send(result);
    });
    unsafe {
        let _: () = msg_send![&*config, setWidth: width];
        let _: () = msg_send![&*config, setHeight: height];
        let _: () = msg_send![&*config, setShowsCursor: Bool::NO];
        let _: () = msg_send![&*config, setIgnoreShadowsSingleWindow: Bool::YES];
        let _: () = msg_send![manager, captureImageWithFilter: &*filter,
            configuration: &*config, completionHandler: &*block];
    }
    Ok(())
}

fn encode_png(image: &CGImage) -> Result<CapturedWindow, String> {
    let pointer = (image as *const CGImage).cast();
    let width = unsafe { CGImageGetWidth(pointer) } as u32;
    let height = unsafe { CGImageGetHeight(pointer) } as u32;
    let rep = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), image);
    let png = unsafe {
        rep.representationUsingType_properties(NSBitmapImageFileType::PNG, &NSDictionary::new())
    }
    .ok_or("macOS could not encode the window screenshot as PNG")?;
    Ok(CapturedWindow {
        png: png.to_vec(),
        width,
        height,
    })
}

fn require_focus(pid: u32) -> Result<(), String> {
    let system = OwnedCf::new(
        unsafe { AXUIElementCreateSystemWide() },
        "Accessibility is unavailable",
    )?;
    let attribute = OwnedCf::new(
        unsafe {
            CFStringCreateWithCString(null(), c"AXFocusedApplication".as_ptr(), UTF8_ENCODING)
        },
        "Accessibility is unavailable",
    )?;
    let mut focused = null();
    if unsafe { AXUIElementCopyAttributeValue(system.as_ptr(), attribute.as_ptr(), &mut focused) }
        != 0
    {
        return Err("Bring the approved window to the foreground before sending input".into());
    }
    let focused = OwnedCf::new(focused, "The focused application is unavailable")?;
    let mut focused_pid = 0;
    if unsafe { AXUIElementGetPid(focused.as_ptr(), &mut focused_pid) } != 0
        || u32::try_from(focused_pid).ok() != Some(pid)
    {
        return Err("Bring the approved window to the foreground before sending input".into());
    }
    Ok(())
}

pub(super) fn apply(
    window: &DesktopWindow,
    input: &DesktopInput,
    permit: &ActionPermit,
) -> Result<(), String> {
    permit.ensure_active()?;
    require_screen_recording()?;
    if !unsafe { AXIsProcessTrusted() && CGPreflightPostEventAccess() } {
        return Err(
            "Allow CodePapr under System Settings > Privacy & Security > Accessibility".into(),
        );
    }
    let pid = libc::pid_t::try_from(window.pid).map_err(|_| "Invalid macOS application PID")?;

    match input {
        DesktopInput::Click { x, y } | DesktopInput::Scroll { x, y, .. } => {
            let windows = onscreen_windows()?;
            let index = current_index(&windows, window)?;
            let bounds = windows[index].bounds;
            if windows[..index].iter().any(|item| item.layer == 0) {
                return Err(
                    "Bring the approved window to the foreground before sending input".into(),
                );
            }
            let point = Point {
                x: bounds.origin.x + f64::from(*x),
                y: bounds.origin.y + f64::from(*y),
            };
            let mut display = 0;
            let mut count = 0;
            if !bounds.contains(point)
                || windows[..index]
                    .iter()
                    .any(|item| item.bounds.contains(point))
                || unsafe { CGGetDisplaysWithPoint(point, 1, &mut display, &mut count) } != 0
                || count == 0
            {
                return Err("The approved point is offscreen or covered by another window".into());
            }
            require_focus(window.pid)?;
            if let DesktopInput::Scroll { lines, .. } = input {
                let event = OwnedCf::new(
                    unsafe { CGEventCreateScrollWheelEvent(null(), 1, 1, -*lines) },
                    "macOS could not create a scroll event",
                )?;
                unsafe { CGEventSetLocation(event.as_ptr(), point) };
                permit.ensure_active()?;
                post(pid, event);
            } else {
                let down = OwnedCf::new(
                    unsafe { CGEventCreateMouseEvent(null(), 1, point, 0) },
                    "macOS could not create a mouse event",
                )?;
                let up = OwnedCf::new(
                    unsafe { CGEventCreateMouseEvent(null(), 2, point, 0) },
                    "macOS could not create a mouse event",
                )?;
                permit.ensure_active()?;
                post(pid, down);
                post(pid, up);
            }
        }
        DesktopInput::Key { key } => {
            let focus = keyboard_focus(window)?;
            send_key(pid, key_code(key)?, &[], &focus, permit)?;
        }
        DesktopInput::Type { text } => {
            let focus = keyboard_focus(window)?;
            for ch in text.chars() {
                send_key(pid, 0, ch.encode_utf16(&mut [0u16; 2]), &focus, permit)?;
            }
        }
    }
    Ok(())
}

fn post(pid: libc::pid_t, event: OwnedCf) {
    // The approved process remains the destination even if focus changes after validation.
    unsafe { CGEventPostToPid(pid, event.as_ptr()) };
}

fn send_key(
    pid: libc::pid_t,
    key: u16,
    unicode: &[u16],
    focus: &KeyboardFocus,
    permit: &ActionPermit,
) -> Result<(), String> {
    permit.ensure_active()?;
    let down = OwnedCf::new(
        unsafe { CGEventCreateKeyboardEvent(null(), key, true) },
        "macOS could not create a keyboard event",
    )?;
    let up = OwnedCf::new(
        unsafe { CGEventCreateKeyboardEvent(null(), key, false) },
        "macOS could not create a keyboard event",
    )?;
    if !unicode.is_empty() {
        unsafe {
            CGEventKeyboardSetUnicodeString(down.as_ptr(), unicode.len(), unicode.as_ptr());
            CGEventKeyboardSetUnicodeString(up.as_ptr(), unicode.len(), unicode.as_ptr());
        }
    }
    focus.ensure_current()?;
    permit.ensure_active()?;
    // Keep each down/up pair together so revocation cannot leave a key held down.
    post(pid, down);
    post(pid, up);
    Ok(())
}

fn key_code(key: &str) -> Result<u16, String> {
    let code = match key.trim().to_ascii_lowercase().as_str() {
        "enter" => 0x24,
        "tab" => 0x30,
        "space" => 0x31,
        "backspace" => 0x33,
        "escape" => 0x35,
        "home" => 0x73,
        "pageup" => 0x74,
        "delete" => 0x75,
        "end" => 0x77,
        "pagedown" => 0x79,
        "arrowleft" => 0x7b,
        "arrowright" => 0x7c,
        "arrowdown" => 0x7d,
        "arrowup" => 0x7e,
        _ => return Err("Unsupported macOS key".into()),
    };
    Ok(code)
}
