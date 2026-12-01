use super::{ActionPermit, CapturedWindow, DesktopInput, DesktopWindow};
use std::{
    ffi::c_void,
    mem::{size_of, size_of_val},
    ptr::null_mut,
    slice,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Mutex,
    },
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, GetLastError, HWND, LPARAM, POINT, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS},
        Gdi::{
            BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC,
            ReleaseDC, SelectObject, SetBrushOrgEx, SetStretchBltMode, StretchBlt, BITMAPINFO,
            BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HALFTONE, HBITMAP, HDC, HGDIOBJ, SRCCOPY,
        },
    },
    Storage::Xps::PrintWindow,
    System::Threading::{
        OpenProcess, QueryFullProcessImageNameW, PROCESS_QUERY_LIMITED_INFORMATION,
    },
    UI::{
        HiDpi::{
            SetThreadDpiAwarenessContext, DPI_AWARENESS_CONTEXT,
            DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
        },
        Input::KeyboardAndMouse::*,
        WindowsAndMessaging::{
            EnumWindows, GetAncestor, GetClassNameW, GetForegroundWindow, GetGUIThreadInfo,
            GetSystemMetrics, GetWindow, GetWindowDisplayAffinity, GetWindowLongW, GetWindowRect,
            GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindowVisible,
            SetForegroundWindow, WindowFromPoint, GA_ROOT, GUITHREADINFO, GWL_STYLE, GW_HWNDPREV,
            PW_RENDERFULLCONTENT, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
            SM_YVIRTUALSCREEN,
        },
    },
};

const MAX_CAPTURE_EDGE: u32 = 1600;
const MAX_WINDOWS: usize = 1024;
const MAX_TEXT_UNITS: usize = 4096;
const ES_PASSWORD: i32 = 0x0020;
pub(super) static DESKTOP_OPERATION: Mutex<()> = Mutex::new(());
static PRINT_WINDOW_BUSY: AtomicBool = AtomicBool::new(false);

pub(super) struct PhysicalCoordinates(DPI_AWARENESS_CONTEXT);

impl PhysicalCoordinates {
    pub(super) fn enter() -> Result<Self, String> {
        // Only change this operation's thread. Window bounds, hit tests and screen DC
        // coordinates then share one physical coordinate system on mixed-DPI monitors.
        let saved =
            unsafe { SetThreadDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
        if saved.is_null() {
            return Err("无法获取 Windows 桌面的物理像素坐标".into());
        }
        Ok(Self(saved))
    }
}

impl Drop for PhysicalCoordinates {
    fn drop(&mut self) {
        unsafe {
            SetThreadDpiAwarenessContext(self.0);
        }
    }
}

pub(super) fn list_windows() -> Result<Vec<DesktopWindow>, String> {
    let _dpi = PhysicalCoordinates::enter()?;
    let mut handles = Vec::<HWND>::new();
    unsafe extern "system" fn collect(hwnd: HWND, context: LPARAM) -> i32 {
        // EnumWindows calls synchronously with the pointer supplied below.
        let handles = unsafe { &mut *(context as *mut Vec<HWND>) };
        if handles.len() >= MAX_WINDOWS {
            return 0;
        }
        handles.push(hwnd);
        1
    }
    let complete = unsafe { EnumWindows(Some(collect), &mut handles as *mut _ as LPARAM) };
    if complete == 0 && handles.len() < MAX_WINDOWS {
        return Err("无法枚举当前 Windows 桌面窗口".into());
    }
    Ok(handles.into_iter().filter_map(describe_window).collect())
}

fn describe_window(hwnd: HWND) -> Option<DesktopWindow> {
    if !is_visible(hwnd) {
        return None;
    }
    let mut pid = 0;
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
    }
    if pid == 0 || pid == std::process::id() {
        return None;
    }
    let app = process_name(pid)?;
    let mut title = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, title.as_mut_ptr(), title.len() as i32) };
    if len <= 0 {
        return None;
    }
    let title = String::from_utf16_lossy(&title[..len as usize]);
    if title.trim().is_empty() || blocked_window(&app, &title, &class_name(hwnd)) {
        return None;
    }
    let rect = window_bounds(hwnd)?;
    Some(DesktopWindow {
        id: format!("hwnd:{:x}", hwnd as usize),
        title,
        app,
        pid,
        x: rect.left,
        y: rect.top,
        width: (rect.right - rect.left) as u32,
        height: (rect.bottom - rect.top) as u32,
    })
}

fn process_name(pid: u32) -> Option<String> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut path = vec![0u16; 32_768];
    let mut len = path.len() as u32;
    let ok = unsafe {
        let ok = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut len);
        CloseHandle(process);
        ok
    };
    if ok == 0 || len == 0 {
        return None;
    }
    let path = String::from_utf16_lossy(&path[..len as usize]);
    path.rsplit(['\\', '/']).next().map(str::to_owned)
}

fn class_name(hwnd: HWND) -> String {
    let mut class = [0u16; 128];
    let len = unsafe { GetClassNameW(hwnd, class.as_mut_ptr(), class.len() as i32) };
    String::from_utf16_lossy(&class[..len.max(0) as usize])
}

fn blocked_window(app: &str, title: &str, class: &str) -> bool {
    let app = app.to_ascii_lowercase();
    let title = title.to_lowercase();
    let class = class.to_ascii_lowercase();
    app.starts_with("codepapr")
        || matches!(
            app.as_str(),
            "cmd.exe"
                | "powershell.exe"
                | "powershell_ise.exe"
                | "pwsh.exe"
                | "windowsterminal.exe"
                | "windowsterminalpreview.exe"
                | "conhost.exe"
                | "openconsole.exe"
                | "credentialuibroker.exe"
                | "consent.exe"
                | "logonui.exe"
                | "winlogon.exe"
                | "securityhealthsystray.exe"
                | "sechealthui.exe"
                | "keepass.exe"
                | "keepassxc.exe"
                | "1password.exe"
                | "bitwarden.exe"
                | "dashlane.exe"
                | "proton pass.exe"
        )
        || matches!(
            class.as_str(),
            "consolewindowclass" | "cascadia_hosting_window_class"
        )
        || [
            "windows security",
            "windows 安全",
            "user account control",
            "用户账户控制",
            "credential manager",
            "凭据管理器",
            "password manager",
            "密码管理器",
        ]
        .iter()
        .any(|part| title.contains(part))
}

fn dwm_attribute<T>(hwnd: HWND, attribute: u32, out: &mut T) -> bool {
    unsafe {
        DwmGetWindowAttribute(
            hwnd,
            attribute,
            (out as *mut T).cast::<c_void>(),
            size_of::<T>() as u32,
        ) >= 0
    }
}

fn is_visible(hwnd: HWND) -> bool {
    if hwnd.is_null() || unsafe { IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 } {
        return false;
    }
    let mut cloaked = 0u32;
    !dwm_attribute(hwnd, DWMWA_CLOAKED as u32, &mut cloaked) || cloaked == 0
}

fn window_bounds(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    if !dwm_attribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS as u32, &mut rect)
        && unsafe { GetWindowRect(hwnd, &mut rect) == 0 }
    {
        return None;
    }
    let width = rect.right.checked_sub(rect.left)?;
    let height = rect.bottom.checked_sub(rect.top)?;
    (width > 0 && height > 0).then_some(rect)
}

fn validate(window: &DesktopWindow) -> Result<HWND, String> {
    let handle = window
        .id
        .strip_prefix("hwnd:")
        .and_then(|value| usize::from_str_radix(value, 16).ok())
        .filter(|value| *value != 0)
        .ok_or("无效的 Windows 窗口标识")? as HWND;
    let live = describe_window(handle).ok_or("窗口已关闭、最小化或不允许操作，请刷新窗口")?;
    if live.pid != window.pid || live.app != window.app || live.title != window.title {
        return Err("窗口的进程或标题已变更，请重新观察窗口".into());
    }
    if (live.x, live.y, live.width, live.height)
        != (window.x, window.y, window.width, window.height)
    {
        return Err("窗口的位置或大小已变化，请刷新窗口".into());
    }
    Ok(handle)
}

fn virtual_desktop() -> Result<RECT, String> {
    let (left, top, width, height) = unsafe {
        (
            GetSystemMetrics(SM_XVIRTUALSCREEN),
            GetSystemMetrics(SM_YVIRTUALSCREEN),
            GetSystemMetrics(SM_CXVIRTUALSCREEN),
            GetSystemMetrics(SM_CYVIRTUALSCREEN),
        )
    };
    if width <= 0 || height <= 0 {
        return Err("当前会话没有可交互的 Windows 桌面".into());
    }
    Ok(RECT {
        left,
        top,
        right: left + width,
        bottom: top + height,
    })
}

fn contains(rect: RECT, point: POINT) -> bool {
    point.x >= rect.left && point.x < rect.right && point.y >= rect.top && point.y < rect.bottom
}

fn overlaps(a: RECT, b: RECT) -> bool {
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

fn verify_uncovered(hwnd: HWND, target: RECT) -> Result<(), String> {
    let mut higher = unsafe { GetWindow(hwnd, GW_HWNDPREV) };
    for _ in 0..MAX_WINDOWS {
        if higher.is_null() {
            return Ok(());
        }
        if is_visible(higher) && window_bounds(higher).is_some_and(|rect| overlaps(rect, target)) {
            return Err("选定窗口被其他窗口遮挡，请将其移至前台后截图".into());
        }
        higher = unsafe { GetWindow(higher, GW_HWNDPREV) };
    }
    Err("Windows 窗口顺序不稳定，请重试".into())
}

fn capture_size(width: u32, height: u32) -> (u32, u32) {
    let long_edge = width.max(height);
    if long_edge <= MAX_CAPTURE_EDGE {
        return (width, height);
    }
    let scale = |edge| {
        ((u64::from(edge) * u64::from(MAX_CAPTURE_EDGE) / u64::from(long_edge)) as u32).max(1)
    };
    (scale(width), scale(height))
}

struct Screen(HDC);

impl Screen {
    fn open() -> Result<Self, String> {
        let dc = unsafe { GetDC(null_mut()) };
        if dc.is_null() {
            return Err("无法打开 Windows 屏幕截图设备".into());
        }
        Ok(Self(dc))
    }
}

impl Drop for Screen {
    fn drop(&mut self) {
        unsafe {
            ReleaseDC(null_mut(), self.0);
        }
    }
}

struct Surface {
    dc: HDC,
    bitmap: HBITMAP,
    previous: HGDIOBJ,
    pixels: *mut c_void,
    width: u32,
    height: u32,
}

impl Surface {
    fn new(screen: HDC, width: u32, height: u32) -> Result<Self, String> {
        let dc = unsafe { CreateCompatibleDC(screen) };
        if dc.is_null() {
            return Err("无法创建 Windows 截图设备".into());
        }
        let mut surface = Self {
            dc,
            bitmap: null_mut(),
            previous: null_mut(),
            pixels: null_mut(),
            width,
            height,
        };
        let mut info = BITMAPINFO::default();
        info.bmiHeader.biSize = size_of_val(&info.bmiHeader) as u32;
        info.bmiHeader.biWidth = width as i32;
        info.bmiHeader.biHeight = -(height as i32); // Top-down BGRX.
        info.bmiHeader.biPlanes = 1;
        info.bmiHeader.biBitCount = 32;
        info.bmiHeader.biCompression = BI_RGB;
        surface.bitmap = unsafe {
            CreateDIBSection(
                screen,
                &info,
                DIB_RGB_COLORS,
                &mut surface.pixels,
                null_mut(),
                0,
            )
        };
        if surface.bitmap.is_null() || surface.pixels.is_null() {
            return Err("无法分配 Windows 截图位图".into());
        }
        let previous = unsafe { SelectObject(dc, surface.bitmap) };
        if previous.is_null() || previous as isize == -1 {
            return Err("无法选择 Windows 截图位图".into());
        }
        surface.previous = previous;
        // PrintWindow can report success without painting any pixels. Initialize
        // the DIB so unpainted regions cannot include uninitialized memory.
        unsafe {
            surface
                .pixels
                .cast::<u8>()
                .write_bytes(0, surface.byte_len());
        }
        Ok(surface)
    }

    fn byte_len(&self) -> usize {
        self.width as usize * self.height as usize * 4
    }

    fn pixels(&self) -> &[u8] {
        // Callers flush GDI after painting; the allocated DIB is live until drop.
        unsafe { slice::from_raw_parts(self.pixels.cast::<u8>(), self.byte_len()) }
    }

    fn copy_rect(&self, source: HDC, rect: RECT, rop: u32) -> Result<(), String> {
        let width = rect.right - rect.left;
        let height = rect.bottom - rect.top;
        let blit = |mode| unsafe {
            if self.width == width as u32 && self.height == height as u32 {
                BitBlt(
                    self.dc, 0, 0, width, height, source, rect.left, rect.top, mode,
                )
            } else {
                SetStretchBltMode(self.dc, HALFTONE);
                SetBrushOrgEx(self.dc, 0, 0, null_mut());
                StretchBlt(
                    self.dc,
                    0,
                    0,
                    self.width as i32,
                    self.height as i32,
                    source,
                    rect.left,
                    rect.top,
                    width,
                    height,
                    mode,
                )
            }
        };
        if blit(rop) == 0 && (rop == SRCCOPY || blit(SRCCOPY) == 0) {
            let code = unsafe { GetLastError() };
            return Err(format!(
                "Windows 无法捕获此窗口 (GDI {code})，受保护内容可能无法截图"
            ));
        }
        unsafe {
            GdiFlush();
        }
        Ok(())
    }

    fn encode_crop(&self, crop: RECT) -> Result<CapturedWindow, String> {
        let (source_width, source_height) = (
            (crop.right - crop.left) as u32,
            (crop.bottom - crop.top) as u32,
        );
        let (width, height) = capture_size(source_width, source_height);
        let pixels = self.pixels();
        let mut rgb = Vec::with_capacity(width as usize * height as usize * 3);
        let origin_x = crop.left as usize;
        let origin_y = crop.top as usize;
        for y in 0..height as usize {
            let y = origin_y + y * source_height as usize / height as usize;
            for x in 0..width as usize {
                let x = origin_x + x * source_width as usize / width as usize;
                let offset = (y * self.width as usize + x) * 4;
                rgb.extend_from_slice(&[pixels[offset + 2], pixels[offset + 1], pixels[offset]]);
            }
        }
        let mut png = Vec::new();
        let mut encoder = png::Encoder::new(&mut png, width, height);
        encoder.set_color(png::ColorType::Rgb);
        encoder.set_depth(png::BitDepth::Eight);
        encoder
            .write_header()
            .and_then(|mut writer| writer.write_image_data(&rgb))
            .map_err(|_| "无法编码 Windows 窗口 PNG")?;
        Ok(CapturedWindow { png, width, height })
    }

    fn encode(&self) -> Result<CapturedWindow, String> {
        self.encode_crop(RECT {
            left: 0,
            top: 0,
            right: self.width as i32,
            bottom: self.height as i32,
        })
    }
}

impl Drop for Surface {
    fn drop(&mut self) {
        unsafe {
            if !self.previous.is_null() {
                SelectObject(self.dc, self.previous);
            }
            if !self.bitmap.is_null() {
                DeleteObject(self.bitmap);
            }
            DeleteDC(self.dc);
        }
    }
}

fn capture_affinity(hwnd: HWND) -> Option<u32> {
    let mut affinity = 0;
    (unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) } != 0).then_some(affinity)
}

pub(super) fn accessibility_target(window: &DesktopWindow) -> Result<HWND, String> {
    let hwnd = validate(window)?;
    if capture_affinity(hwnd).is_some_and(|value| value != 0) {
        return Err("此窗口受系统捕获保护".into());
    }
    Ok(hwnd)
}

pub(super) fn accessibility_child_allowed(root: HWND, child: HWND, pid: u32) -> bool {
    if child.is_null() {
        return true;
    }
    let mut owner = 0;
    unsafe { GetWindowThreadProcessId(child, &mut owner) };
    owner == pid
        && unsafe { GetAncestor(child, GA_ROOT) } == root
        && !native_password(child)
}

fn window_print(window: &DesktopWindow, bounds: RECT) -> Result<CapturedWindow, String> {
    let _dpi = PhysicalCoordinates::enter()?;
    let hwnd = validate(window)?;
    if capture_affinity(hwnd) != Some(0) {
        return Err("无法确认选定窗口可被后台捕获".into());
    }
    let mut full = RECT::default();
    if unsafe { GetWindowRect(hwnd, &mut full) } == 0
        || !contains(
            full,
            POINT {
                x: bounds.left,
                y: bounds.top,
            },
        )
        || !contains(
            full,
            POINT {
                x: bounds.right - 1,
                y: bounds.bottom - 1,
            },
        )
    {
        return Err("无法确定 Windows 后台截图的绘制边界".into());
    }
    let width = full.right - full.left;
    let height = full.bottom - full.top;
    if i64::from(width) * i64::from(height) > 12_000_000 {
        return Err("窗口过大，无法进行 Windows 后台截图".into());
    }
    let screen = Screen::open()?;
    let full_surface = Surface::new(screen.0, width as u32, height as u32)?;
    if unsafe { PrintWindow(hwnd, full_surface.dc, PW_RENDERFULLCONTENT) } == 0 {
        return Err("选定窗口不支持后台截图".into());
    }
    unsafe {
        GdiFlush();
    }
    let pixels = full_surface.pixels();
    if !pixels
        .chunks_exact(4)
        .any(|pixel| pixel[..3] != pixels[..3])
    {
        return Err("选定窗口的后台截图为空，受保护或硬件渲染窗口可能无法捕获".into());
    }
    validate(window)?;
    if capture_affinity(hwnd) != Some(0) {
        return Err("窗口在截图期间启用了捕获保护".into());
    }
    full_surface.encode_crop(RECT {
        left: bounds.left - full.left,
        top: bounds.top - full.top,
        right: bounds.right - full.left,
        bottom: bounds.bottom - full.top,
    })
}

fn try_window_print(window: &DesktopWindow, bounds: RECT) -> Option<CapturedWindow> {
    // PrintWindow calls the target UI thread and can block indefinitely. The
    // caller has a bounded wait and at most one worker can remain in that call.
    if PRINT_WINDOW_BUSY.swap(true, Ordering::AcqRel) {
        return None;
    }
    struct ResetPrint;
    impl Drop for ResetPrint {
        fn drop(&mut self) {
            PRINT_WINDOW_BUSY.store(false, Ordering::Release);
        }
    }
    let reset = ResetPrint;
    let window = window.clone();
    let (tx, rx) = mpsc::sync_channel(1);
    std::thread::Builder::new()
        .name("desktop-window-capture".into())
        .spawn(move || {
            let _reset = reset;
            let _ = tx.send(window_print(&window, bounds));
        })
        .ok()?;
    rx.recv_timeout(Duration::from_millis(1250)).ok()?.ok()
}

pub(super) fn capture(window: &DesktopWindow) -> Result<CapturedWindow, String> {
    let _operation = DESKTOP_OPERATION
        .try_lock()
        .map_err(|_| "另一个 Windows 桌面操作正在运行")?;
    let _dpi = PhysicalCoordinates::enter()?;
    let hwnd = validate(window)?;
    let bounds = window_bounds(hwnd).ok_or("无法读取窗口边界")?;
    let affinity = capture_affinity(hwnd);
    if affinity.is_some_and(|value| value != 0) {
        return Err("此窗口受系统捕获保护".into());
    }
    let desktop = virtual_desktop()?;
    if !contains(
        desktop,
        POINT {
            x: bounds.left,
            y: bounds.top,
        },
    ) || !contains(
        desktop,
        POINT {
            x: bounds.right - 1,
            y: bounds.bottom - 1,
        },
    ) {
        return Err("窗口部分位于屏幕外，请完整显示后截图".into());
    }
    if affinity == Some(0) {
        if let Some(capture) = try_window_print(window, bounds) {
            return Ok(capture);
        }
    }
    // Fall back only if the selected region is fully visible now.
    validate(window)?;
    verify_uncovered(hwnd, bounds)?;
    let screen = Screen::open()?;
    let (width, height) = capture_size(window.width, window.height);
    let surface = Surface::new(screen.0, width, height)?;
    surface.copy_rect(screen.0, bounds, SRCCOPY | CAPTUREBLT)?;
    validate(window)?;
    verify_uncovered(hwnd, bounds)?;
    if capture_affinity(hwnd).is_some_and(|value| value != 0) {
        return Err("窗口在截图期间启用了捕获保护".into());
    }
    surface.encode()
}

fn point_in_window(window: &DesktopWindow, x: i32, y: i32) -> Result<POINT, String> {
    if x < 0 || y < 0 || x as u32 >= window.width || y as u32 >= window.height {
        return Err("输入坐标超出选定窗口".into());
    }
    let point = POINT {
        x: window.x + x,
        y: window.y + y,
    };
    if !contains(virtual_desktop()?, point) {
        return Err("输入坐标位于屏幕外".into());
    }
    Ok(point)
}

fn absolute_coordinate(pixel: i32, origin: i32, extent: i32) -> i32 {
    // Choose the center of the requested physical pixel in virtual-desktop coordinates.
    (((2 * (i64::from(pixel) - i64::from(origin)) + 1) * 65_536) / (2 * i64::from(extent)))
        .clamp(0, 65_535) as i32
}

fn move_to(point: POINT) -> Result<INPUT, String> {
    let screen = virtual_desktop()?;
    let x = absolute_coordinate(point.x, screen.left, screen.right - screen.left);
    let y = absolute_coordinate(point.y, screen.top, screen.bottom - screen.top);
    Ok(mouse(
        x,
        y,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
        0,
    ))
}

fn mouse(x: i32, y: i32, flags: u32, data: u32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: x,
                dy: y,
                mouseData: data,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn keyboard(key: u16, scan: u16, flags: u32) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: key,
                wScan: scan,
                dwFlags: flags,
                ..Default::default()
            },
        },
    }
}

fn virtual_key(name: &str) -> Option<u16> {
    let key = match name {
        "ENTER" | "RETURN" => VK_RETURN,
        "ESC" | "ESCAPE" => VK_ESCAPE,
        "TAB" => VK_TAB,
        "SPACE" => VK_SPACE,
        "BACKSPACE" => VK_BACK,
        "DELETE" => VK_DELETE,
        "UP" | "ARROWUP" => VK_UP,
        "DOWN" | "ARROWDOWN" => VK_DOWN,
        "LEFT" | "ARROWLEFT" => VK_LEFT,
        "RIGHT" | "ARROWRIGHT" => VK_RIGHT,
        "PAGEUP" => VK_PRIOR,
        "PAGEDOWN" => VK_NEXT,
        "HOME" => VK_HOME,
        "END" => VK_END,
        _ if name.len() == 1 && name.as_bytes()[0].is_ascii_alphanumeric() => {
            u16::from(name.as_bytes()[0])
        }
        _ => {
            VK_F1
                + name
                    .strip_prefix('F')?
                    .parse::<u16>()
                    .ok()?
                    .checked_sub(1)
                    .filter(|n| *n < 12)?
        }
    };
    Some(key)
}

fn key_sequence(spec: &str) -> Result<Vec<INPUT>, String> {
    let mut parts = spec.split('+');
    let key = parts
        .next_back()
        .and_then(|name| virtual_key(&name.trim().to_ascii_uppercase()))
        .ok_or("不支持此 Windows 按键")?;
    let mut modifiers = Vec::with_capacity(3);
    for modifier in parts {
        let modifier = match modifier.trim().to_ascii_uppercase().as_str() {
            "CTRL" | "CONTROL" => VK_CONTROL,
            "SHIFT" => VK_SHIFT,
            "ALT" => VK_MENU,
            _ => return Err("不支持此 Windows 组合键修饰符".into()),
        };
        if modifiers.contains(&modifier) {
            return Err("Windows 组合键的修饰符重复".into());
        }
        modifiers.push(modifier);
    }
    let alt = modifiers.contains(&VK_MENU);
    let ctrl = modifiers.contains(&VK_CONTROL);
    if (alt && matches!(key, VK_TAB | VK_ESCAPE | VK_F4 | VK_SPACE | VK_SNAPSHOT))
        || (ctrl && key == VK_ESCAPE)
        || (alt && ctrl && key == VK_DELETE)
    {
        return Err("此快捷键会操作 Windows 系统，超出选定窗口范围".into());
    }
    let extended = if matches!(
        key,
        VK_UP | VK_DOWN | VK_LEFT | VK_RIGHT | VK_HOME | VK_END | VK_PRIOR | VK_NEXT | VK_DELETE
    ) {
        KEYEVENTF_EXTENDEDKEY
    } else {
        0
    };
    let mut inputs: Vec<_> = modifiers.iter().map(|&vk| keyboard(vk, 0, 0)).collect();
    inputs.push(keyboard(key, 0, extended));
    inputs.push(keyboard(key, 0, extended | KEYEVENTF_KEYUP));
    inputs.extend(
        modifiers
            .into_iter()
            .rev()
            .map(|vk| keyboard(vk, 0, KEYEVENTF_KEYUP)),
    );
    Ok(inputs)
}

fn restricted_focus(hwnd: HWND) -> bool {
    let mut info = GUITHREADINFO {
        cbSize: size_of::<GUITHREADINFO>() as u32,
        ..Default::default()
    };
    let thread = unsafe { GetWindowThreadProcessId(hwnd, null_mut()) };
    if thread == 0 || unsafe { GetGUIThreadInfo(thread, &mut info) == 0 } {
        return true;
    }
    if info.hwndFocus.is_null() {
        return true;
    }
    if unsafe { GetAncestor(info.hwndFocus, GA_ROOT) } != hwnd {
        return true;
    }
    native_password(info.hwndFocus)
}

fn native_password(hwnd: HWND) -> bool {
    class_name(hwnd).eq_ignore_ascii_case("edit")
        && unsafe { GetWindowLongW(hwnd, GWL_STYLE) & ES_PASSWORD != 0 }
}

fn user_holding_input() -> bool {
    [
        VK_SHIFT, VK_CONTROL, VK_MENU, VK_LWIN, VK_RWIN, VK_LBUTTON, VK_RBUTTON,
    ]
    .iter()
    .any(|&key| unsafe { GetAsyncKeyState(i32::from(key)) } < 0)
}

pub(super) fn verify_accessibility_input(
    window: &DesktopWindow,
    hwnd: HWND,
    point: POINT,
) -> Result<(), String> {
    if accessibility_target(window)? != hwnd || unsafe { GetForegroundWindow() } != hwnd {
        return Err("请手动将已授权窗口切换到前台后重试".into());
    }
    let at_point = unsafe { WindowFromPoint(point) };
    if !contains(virtual_desktop()?, point)
        || at_point.is_null()
        || unsafe { GetAncestor(at_point, GA_ROOT) } != hwnd
    {
        return Err("目标控件已遮挡或不在屏幕内，请重新观察".into());
    }
    if restricted_focus(hwnd) || native_password(at_point) || user_holding_input() {
        return Err("当前焦点受保护或用户正在操作，请确认后重试".into());
    }
    Ok(())
}

fn send_inputs(inputs: &[INPUT], permit: &ActionPermit) -> Result<(), String> {
    permit.ensure_active()?;
    let count = unsafe {
        SendInput(
            inputs.len() as u32,
            inputs.as_ptr(),
            size_of::<INPUT>() as i32,
        )
    };
    if count as usize == inputs.len() {
        return Ok(());
    }
    // Release inputs accepted in the original batch even if authorization was
    // revoked while SendInput ran, so the user is never left holding a key.
    let mut held = Vec::new();
    for input in inputs.iter().take(count as usize) {
        if input.r#type == INPUT_KEYBOARD {
            let key = unsafe { input.Anonymous.ki };
            if key.dwFlags & KEYEVENTF_KEYUP != 0 {
                held.pop();
            } else {
                held.push(keyboard(key.wVk, key.wScan, key.dwFlags | KEYEVENTF_KEYUP));
            }
        } else {
            let flags = unsafe { input.Anonymous.mi.dwFlags };
            if flags & MOUSEEVENTF_LEFTDOWN != 0 {
                held.push(mouse(0, 0, MOUSEEVENTF_LEFTUP, 0));
            } else if flags & MOUSEEVENTF_LEFTUP != 0 {
                held.pop();
            }
        }
    }
    if !held.is_empty() {
        held.reverse();
        unsafe {
            SendInput(held.len() as u32, held.as_ptr(), size_of::<INPUT>() as i32);
        }
    }
    Err("Windows 拒绝或只接收了部分输入，目标可能使用更高权限，请刷新截图确认".into())
}

pub(super) fn apply(
    window: &DesktopWindow,
    input: &DesktopInput,
    permit: &ActionPermit,
) -> Result<(), String> {
    permit.ensure_active()?;
    let _operation = DESKTOP_OPERATION
        .try_lock()
        .map_err(|_| "另一个 Windows 桌面操作正在运行")?;
    let _dpi = PhysicalCoordinates::enter()?;
    let hwnd = validate(window)?;

    let (point, inputs) = match input {
        DesktopInput::Click { x, y } => {
            let point = point_in_window(window, *x, *y)?;
            (
                Some(point),
                vec![
                    move_to(point)?,
                    mouse(0, 0, MOUSEEVENTF_LEFTDOWN, 0),
                    mouse(0, 0, MOUSEEVENTF_LEFTUP, 0),
                ],
            )
        }
        DesktopInput::Scroll { x, y, lines } => {
            let point = point_in_window(window, *x, *y)?;
            if !(-20..=20).contains(lines) || *lines == 0 {
                return Err("滚动行数必须为 -20 至 20 的非零整数".into());
            }
            (
                Some(point),
                vec![
                    move_to(point)?,
                    mouse(0, 0, MOUSEEVENTF_WHEEL, (*lines * -120) as u32),
                ],
            )
        }
        DesktopInput::Type { text } => {
            let units: Vec<_> = text.encode_utf16().take(MAX_TEXT_UNITS + 1).collect();
            if units.is_empty() || units.len() > MAX_TEXT_UNITS {
                return Err("输入文本须为 1 至 4096 个 UTF-16 单元".into());
            }
            let inputs = units
                .into_iter()
                .flat_map(|unit| {
                    [
                        keyboard(0, unit, KEYEVENTF_UNICODE),
                        keyboard(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP),
                    ]
                })
                .collect();
            (None, inputs)
        }
        DesktopInput::Key { key } => (None, key_sequence(key)?),
    };

    if unsafe { GetForegroundWindow() } != hwnd {
        permit.ensure_active()?;
        unsafe {
            SetForegroundWindow(hwnd);
        }
    }
    validate(window)?;
    if let Some(point) = point {
        let at_point = unsafe { WindowFromPoint(point) };
        if at_point.is_null() || unsafe { GetAncestor(at_point, GA_ROOT) } != hwnd {
            return Err("输入位置被其他窗口遮挡，请刷新截图".into());
        }
    } else if restricted_focus(hwnd) {
        return Err("当前焦点无法确认或位于密码输入框".into());
    }
    if user_holding_input() {
        return Err("检测到用户按住按键或鼠标，请释放后再操作".into());
    }
    if unsafe { GetForegroundWindow() } != hwnd {
        return Err("系统未将选定窗口置于前台，请手动切换后重试".into());
    }
    send_inputs(&inputs, permit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scales_capture_and_maps_secondary_monitor_coordinates() {
        assert_eq!(capture_size(3_200, 1_200), (1_600, 600));
        let origin = -1920;
        let extent = 3840;
        for x in [-1920, -700, 0, 1919] {
            let absolute = absolute_coordinate(x, origin, extent);
            assert_eq!(absolute * extent / 65_536 + origin, x);
        }
    }

    #[test]
    fn filters_sensitive_windows_and_system_shortcuts() {
        assert!(blocked_window("WindowsTerminal.exe", "Work", ""));
        assert!(blocked_window("unknown.exe", "Windows Security", ""));
        assert!(blocked_window(
            "unknown.exe",
            "Session",
            "ConsoleWindowClass"
        ));
        assert!(!blocked_window("notepad.exe", "Test document", ""));
        for key in [
            "Ctrl+Shift+Escape",
            "Ctrl+Esc",
            "Alt+Tab",
            "Alt+F4",
            "Win+R",
        ] {
            assert!(key_sequence(key).is_err(), "{key}");
        }
        assert_eq!(key_sequence("Ctrl+A").unwrap().len(), 4);
        assert_eq!(key_sequence("Enter").unwrap().len(), 2);
    }
}
