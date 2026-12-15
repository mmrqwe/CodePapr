//! Capture the selected browser's visible viewport with its native WebView.

use crate::browser::types::BrowserScreenshotFormat;

#[cfg(target_os = "macos")]
pub(crate) async fn capture_webview_screenshot(
    webview: tauri::Webview<tauri::Wry>,
    format: BrowserScreenshotFormat,
) -> Result<Vec<u8>, String> {
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();

    webview
        .with_webview(move |platform_webview| {
            use block2::RcBlock;
            use objc2::MainThreadMarker;
            use objc2_web_kit::{WKSnapshotConfiguration, WKWebView};

            if tx.is_closed() {
                return;
            }
            let view = unsafe {
                // SAFETY: `ptr` comes from `platform_webview.inner()`, is
                // null-checked below, and the underlying WKWebView outlives
                // this closure (tauri keeps it alive for the callback).
                let ptr = platform_webview.inner();
                if ptr.is_null() {
                    let _ = tx.send(Err("WKWebView 句柄为空".to_string()));
                    return;
                }
                &*(ptr as *const WKWebView)
            };

            let Some(mtm) = MainThreadMarker::new() else {
                let _ = tx.send(Err("当前不在主线程，无法截图".to_string()));
                return;
            };
            // SAFETY: `mtm` proves we are on the main thread, which
            // `WKSnapshotConfiguration::new` requires.
            let config = unsafe { WKSnapshotConfiguration::new(mtm) };

            // 完成回调在主线程 runloop 触发，直接把编码结果送回异步等待方。
            // RcBlock 要求 Fn（可能多次调用），用 Mutex<Option> 保证只发送一次。
            let tx_slot = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
            let tx_clone = std::sync::Arc::clone(&tx_slot);
            let block = RcBlock::new(
                move |image: *mut objc2_app_kit::NSImage, error: *mut objc2_foundation::NSError| {
                    if let Some(tx) = tx_clone.lock().ok().and_then(|mut guard| guard.take()) {
                        if !tx.is_closed() {
                            let _ = tx.send(encode_snapshot(image, error, format));
                        }
                    }
                },
            );
            // SAFETY: `view` is a valid WKWebView reference, `config` is a
            // valid WKSnapshotConfiguration, and `block` is an objc2
            // RcBlock kept alive through the asynchronous completion call.
            unsafe {
                view.takeSnapshotWithConfiguration_completionHandler(Some(&config), &block);
            }
        })
        .map_err(|err| format!("访问平台 WebView 失败: {err}"))?;

    await_screenshot(rx).await
}

#[cfg(any(windows, target_os = "macos"))]
async fn await_screenshot(
    rx: tokio::sync::oneshot::Receiver<Result<Vec<u8>, String>>,
) -> Result<Vec<u8>, String> {
    // The screenshot command applies one deadline to selector scroll and capture.
    rx.await.map_err(|_| "截图通道已关闭".to_string())?
}

#[cfg(target_os = "macos")]
fn encode_snapshot(
    image: *mut objc2_app_kit::NSImage,
    error: *mut objc2_foundation::NSError,
    format: BrowserScreenshotFormat,
) -> Result<Vec<u8>, String> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep};
    use objc2_foundation::NSDictionary;

    if image.is_null() {
        let message = if error.is_null() {
            "未知原因".to_string()
        } else {
            // SAFETY: `error` is non-null here (checked above) and valid for
            // the duration of the completion callback.
            unsafe { (*error).localizedDescription().to_string() }
        };
        return Err(format!("页面截图失败: {message}"));
    }

    // SAFETY: `image` is non-null (checked above) and a valid NSImage
    // owned by the completion callback for the duration of this function.
    let image = unsafe { &*image };
    let cg_image = unsafe {
        // SAFETY: `image` is a valid NSImage reference; passing a null
        // proposed-rect and no hints is the documented no-options form.
        image
            .CGImageForProposedRect_context_hints(std::ptr::null_mut(), None, None)
            .ok_or_else(|| "截图位图转换为空".to_string())?
    };

    use objc2::AnyThread;
    let rep = NSBitmapImageRep::initWithCGImage(NSBitmapImageRep::alloc(), &cg_image);
    let properties = NSDictionary::new();
    let storage_type = match format {
        BrowserScreenshotFormat::Png => NSBitmapImageFileType::PNG,
        BrowserScreenshotFormat::Jpeg => NSBitmapImageFileType::JPEG,
    };
    let data = unsafe {
        // SAFETY: `rep` is a valid NSBitmapImageRep and `properties` a valid
        // NSDictionary; both are ObjC objects owned by this stack frame.
        rep.representationUsingType_properties(storage_type, &properties)
            .ok_or_else(|| "截图编码失败".to_string())?
    };
    Ok(data.to_vec())
}

#[cfg(windows)]
fn restore_hidden_view(webview: &tauri::Webview<tauri::Wry>) {
    use windows::Win32::Foundation::HWND;
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongW, GWL_STYLE, WS_VISIBLE};

    let _ = webview.with_webview(|view| {
        let controller = view.controller();
        let mut hwnd = HWND::default();
        // Wry 的 show/hide 同时切换容器 HWND 和控制器。截图期间用户可能
        // 已打开面板，只对仍处于隐藏状态的子窗口恢复停止渲染。
        unsafe {
            if controller.ParentWindow(&mut hwnd).is_ok()
                && !hwnd.0.is_null()
                && GetWindowLongW(hwnd.0, GWL_STYLE) as u32 & WS_VISIBLE == 0
            {
                let _ = controller.SetIsVisible(false);
            }
        }
    });
}

#[cfg(windows)]
pub(crate) async fn capture_webview_screenshot(
    webview: tauri::Webview<tauri::Wry>,
    format: BrowserScreenshotFormat,
) -> Result<Vec<u8>, String> {
    use std::{cell::RefCell, rc::Rc};
    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
        },
    };
    use windows::Win32::{
        Foundation::{HGLOBAL, RECT},
        System::Com::StructuredStorage::CreateStreamOnHGlobal,
    };

    let (tx, rx) = tokio::sync::oneshot::channel::<Result<Vec<u8>, String>>();
    webview
        .with_webview(move |platform_webview| {
            if tx.is_closed() {
                return;
            }
            let tx = Rc::new(RefCell::new(Some(tx)));
            let begin = || -> Result<(), String> {
                let controller = platform_webview.controller();
                let mut bounds = RECT::default();
                // Tauri runs this closure on the WebView2 controller's UI thread.
                unsafe { controller.Bounds(&mut bounds) }
                    .map_err(|error| format!("无法获取 WebView2 视口大小: {error}"))?;
                let width = i64::from(bounds.right) - i64::from(bounds.left);
                let height = i64::from(bounds.bottom) - i64::from(bounds.top);
                if width <= 0 || height <= 0 {
                    return Err("WebView2 视口为空，请先打开内置浏览器页面".into());
                }
                if (width as u64).saturating_mul(height as u64) > MAX_VIEWPORT_PIXELS {
                    return Err("WebView2 视口过大，请缩小浏览器面板后重试".into());
                }

                let core = unsafe { controller.CoreWebView2() }
                    .map_err(|error| format!("无法获取 WebView2 实例: {error}"))?;
                // COM owns the HGLOBAL until the last stream reference drops.
                let stream = unsafe { CreateStreamOnHGlobal(HGLOBAL::default(), true) }
                    .map_err(|error| format!("无法分配截图内存流: {error}"))?;

                let callback_tx = Rc::clone(&tx);
                let callback_stream = stream.clone();
                let callback = CapturePreviewCompletedHandler::create(Box::new(move |result| {
                    if let Some(tx) = callback_tx.borrow_mut().take() {
                        if !tx.is_closed() {
                            let image = result
                                .map_err(|error| format!("WebView2 页面截图失败: {error}"))
                                .and_then(|()| read_preview_stream(&callback_stream, format));
                            let _ = tx.send(image);
                        }
                    }
                    Ok(())
                }));
                let image_format = match format {
                    BrowserScreenshotFormat::Png => COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                    BrowserScreenshotFormat::Jpeg => COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_JPEG,
                };
                // 仅唤醒渲染，不显示容器 HWND、不抢焦点。隐藏状态下
                // CapturePreview 可能一直等待下一帧，直到面板重新打开。
                unsafe { controller.SetIsVisible(true) }
                    .map_err(|error| format!("无法启动 WebView2 截图渲染: {error}"))?;
                // WebView2 retains the stream and handler for the asynchronous operation.
                unsafe { core.CapturePreview(image_format, &stream, &callback) }
                    .map_err(|error| format!("无法启动 WebView2 截图，请确认页面已加载: {error}"))
            };
            if let Err(error) = begin() {
                if let Some(tx) = tx.borrow_mut().take() {
                    let _ = tx.send(Err(error));
                }
            }
        })
        .map_err(|err| format!("访问平台 WebView 失败: {err}"))?;

    let result = await_screenshot(rx).await;
    restore_hidden_view(&webview);
    result
}

#[cfg(windows)]
const MAX_VIEWPORT_PIXELS: u64 = 16 * 1024 * 1024;
#[cfg(windows)]
const MAX_SCREENSHOT_BYTES: u64 = 64 * 1024 * 1024;

#[cfg(windows)]
fn read_preview_stream(
    stream: &windows::Win32::System::Com::IStream,
    format: BrowserScreenshotFormat,
) -> Result<Vec<u8>, String> {
    use windows::Win32::System::Com::{STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET};

    let mut stat = STATSTG::default();
    // The completion callback runs on the owning thread after the stream is written.
    unsafe { stream.Stat(&mut stat, STATFLAG_NONAME) }
        .map_err(|error| format!("无法检查 WebView2 截图大小: {error}"))?;
    if stat.cbSize == 0 || stat.cbSize > MAX_SCREENSHOT_BYTES {
        return Err("WebView2 截图为空或超过大小上限".into());
    }
    unsafe { stream.Seek(0, STREAM_SEEK_SET, None) }
        .map_err(|error| format!("无法定位 WebView2 截图数据: {error}"))?;
    let mut bytes = vec![0u8; stat.cbSize as usize];
    let mut read = 0u32;
    unsafe {
        stream.Read(
            bytes.as_mut_ptr().cast(),
            bytes.len() as u32,
            Some(&mut read),
        )
    }
    .ok()
    .map_err(|error| format!("无法读取 WebView2 截图: {error}"))?;
    let signature: &[u8] = match format {
        BrowserScreenshotFormat::Png => &[137, 80, 78, 71, 13, 10, 26, 10],
        BrowserScreenshotFormat::Jpeg => &[255, 216, 255],
    };
    if read as usize != bytes.len() || !bytes.starts_with(signature) {
        return Err("WebView2 返回了不完整或格式错误的截图".into());
    }
    Ok(bytes)
}

#[cfg(not(any(windows, target_os = "macos")))]
pub(crate) async fn capture_webview_screenshot(
    _webview: tauri::Webview<tauri::Wry>,
    _format: BrowserScreenshotFormat,
) -> Result<Vec<u8>, String> {
    Err("内置浏览器截图目前支持 Windows 和 macOS".to_string())
}
