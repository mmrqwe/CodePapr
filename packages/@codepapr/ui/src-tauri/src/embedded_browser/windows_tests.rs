use super::*;
use crate::browser::types::BrowserScreenshotFormat;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

// 用本机静态页测试真实 WebView2，不启动主界面、代理或游戏。
#[test]
#[ignore = "需要 Windows 桌面和 WebView2 Runtime，单独运行"]
fn hidden_webview_recovers_after_timeout() {
    let mut context = tauri::generate_context!();
    context.config_mut().app.windows.clear();
    context.config_mut().identifier = "com.codepapr.webview-test".into();
    let (tx, rx) = std::sync::mpsc::channel();
    let app = tauri::Builder::default()
        .any_thread()
        .setup(move |app| {
            tauri::window::WindowBuilder::new(app, "main")
                .visible(false)
                .build()?;
            let app = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                let handle = app.clone();
                let task = tokio::spawn(async move { exercise(&handle).await });
                let result = tokio::time::timeout(Duration::from_secs(30), task).await;
                close_all_sessions();
                let _ = tx.send(result);
                app.exit(0);
            });
            Ok(())
        })
        .build(context)
        .unwrap();
    app.run_return(|_, _| {});
    rx.recv().unwrap().unwrap().unwrap().unwrap();
}

async fn exercise(app: &tauri::AppHandle) -> Result<(), String> {
    let workspace = tempfile::tempdir().unwrap();
    let path = workspace.path().to_string_lossy().into_owned();
    let key = workspace_key(&path)?;
    let server = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/", server.local_addr().unwrap());
    let serve = tokio::spawn(async move {
        while let Ok((mut socket, _)) = server.accept().await {
            tokio::spawn(async move {
                let mut request = [0; 1024];
                let _ = socket.read(&mut request).await;
                if request.starts_with(b"GET /stall ") {
                    tokio::time::sleep(Duration::from_secs(4)).await;
                }
                let response = concat!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nConnection: close\r\n\r\n",
                    r#"<body style="background:orange"><canvas width="1" height="1"></canvas>
                    <script>
                      const gl = document.querySelector('canvas').getContext('webgl2');
                      const info = gl && gl.getExtension('WEBGL_debug_renderer_info');
                      document.body.append(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL)
                        : gl ? gl.getParameter(gl.RENDERER) : 'WebGL 2 unavailable');
                    </script></body>"#
                );
                let _ = socket.write_all(response.as_bytes()).await;
            });
        }
    });

    page::embedded_browser_open(app.clone(), path.clone(), url.clone(), Some(5)).await?;
    let session = get_session(&key).ok_or("没有活动会话")?;
    let original_pid = renderer_info(app, &path, &session).await?;
    // 不打断现有页，新会话使用独立的软件渲染进程。
    page::set_browser_engine("embedded".into(), Some(true))?;
    let other = tempfile::tempdir().unwrap();
    let other_path = other.path().to_string_lossy().into_owned();
    let other_key = workspace_key(&other_path)?;
    page::embedded_browser_open(app.clone(), other_path.clone(), url.clone(), Some(5)).await?;
    let other_session = get_session(&other_key).ok_or("缺少兼容模式会话")?;
    if renderer_info(app, &other_path, &other_session).await? == original_pid {
        return Err("不同渲染模式共享了 WebView2 进程".into());
    }
    screenshot::capture_webview_screenshot(
        other_session.webview.clone(),
        BrowserScreenshotFormat::Png,
    )
    .await?;
    close_session(&other_key, None);
    page::set_browser_engine("embedded".into(), Some(false))?;
    for show in [false, false, false, true] {
        if show {
            session.webview.show().unwrap();
        }
        let capture = screenshot::capture_webview_screenshot(
            session.webview.clone(),
            BrowserScreenshotFormat::Png,
        );
        tokio::time::timeout(Duration::from_secs(3), capture)
            .await
            .map_err(|_| "隐藏截图超时")??;
        let (tx, rx) = tokio::sync::oneshot::channel();
        session
            .webview
            .with_webview(move |view| {
                let mut visible = windows::core::BOOL::default();
                unsafe { view.controller().IsVisible(&mut visible) }.unwrap();
                let _ = tx.send(visible.as_bool());
            })
            .unwrap();
        if rx.await.unwrap() != show {
            return Err("截图完成后改变了面板可见性".into());
        }
    }

    let stalled =
        page::embedded_browser_navigate(app.clone(), path.clone(), format!("{url}stall"), Some(1))
            .await;
    if !stalled.is_err_and(|e| e.contains("超时")) || get_session(&key).is_some() {
        return Err("加载超时被误判为成功或未释放会话".into());
    }
    page::embedded_browser_open(app.clone(), path, url, Some(5)).await?;
    if close_session(&key, Some(&session.label)) || get_session(&key).is_none() {
        return Err("旧会话清理误关了新页面".into());
    }
    serve.abort();
    Ok(())
}

async fn renderer_info(
    app: &tauri::AppHandle,
    path: &str,
    session: &EmbeddedSession,
) -> Result<u32, String> {
    let dom = page::embedded_browser_read_dom(
        app.clone(),
        path.to_string(),
        None,
        None,
        Some("text".into()),
        Some(3),
    )
    .await?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    session
        .webview
        .with_webview(move |view| {
            let mut pid = 0;
            unsafe {
                view.controller()
                    .CoreWebView2()
                    .unwrap()
                    .BrowserProcessId(&mut pid)
            }
            .unwrap();
            let _ = tx.send(pid);
        })
        .unwrap();
    let pid = rx.await.unwrap();
    println!(
        "software={} pid={pid} renderer={}",
        software_rendering(),
        dom.content
    );
    Ok(pid)
}
