//! Exercise the production SPA, native IPC, host, agent and close handler.
//! Run alone with a built frontend and matching host (plus the full version's sidecar).
use super::*;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::webview::PageLoadEvent;

struct FixtureChild(Child);

impl Drop for FixtureChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            codepapr_core::shell::process_tree::wait_for_child_exit(
                &mut self.0,
                Duration::from_secs(2),
            );
        }
    }
}

fn model(home: &std::path::Path) -> (FixtureChild, u16) {
    let mut child = FixtureChild(
        Command::new("node")
            .arg(concat!(
                env!("CARGO_MANIFEST_DIR"),
                "/src/native_smoke/model.mjs"
            ))
            .current_dir(home)
            .env("CODEPAPR_NATIVE_LITE", (!cfg!(feature = "full")).to_string())
            .env_remove("NODE_OPTIONS")
            .stdin(Stdio::piped())
            .spawn()
            .expect("start fixture model"),
    );
    let start = Instant::now();
    loop {
        if let Some(port) = std::fs::read_to_string(home.join("model.port"))
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
        {
            return (child, port);
        }
        assert!(
            child.0.try_wait().unwrap().is_none(),
            "fixture model exited"
        );
        assert!(
            start.elapsed() < Duration::from_secs(10),
            "fixture model startup timed out"
        );
        std::thread::sleep(Duration::from_millis(30));
    }
}

#[test]
#[ignore = "requires Windows WebView2 and the production frontend"]
fn desktop_boot_and_exit() {
    const FIXTURE: &str = "CODEPAPR_NATIVE_TEST_FIXTURE";
    if let Some(home) = std::env::var_os(FIXTURE) {
        let home = PathBuf::from(home);
        assert_eq!(
            std::env::var_os("USERPROFILE").as_deref(),
            Some(home.as_os_str())
        );
        assert!(home.join("model.port").is_file());
        let phase = std::env::var("CODEPAPR_NATIVE_TEST_PHASE").unwrap();
        let port: u16 = std::env::var("CODEPAPR_NATIVE_TEST_PORT")
            .unwrap()
            .parse()
            .unwrap();
        exercise(&home, phase, port);
        return;
    }

    // Isolate process-wide environment changes from the rest of cargo test.
    let fixture = tempfile::tempdir().unwrap();
    let home = fixture.path();
    // Windows resolves cache/config through known folders, which must exist.
    let local = home.join("AppData/Local");
    let roaming = home.join("AppData/Roaming");
    std::fs::create_dir_all(&local).unwrap();
    std::fs::create_dir_all(&roaming).unwrap();
    let exe = std::env::current_exe().unwrap();
    let server = exe
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(format!("{}.exe", host::BUNDLED_HOST));
    assert!(
        server.is_file(),
        "stage the desktop host before running the native test"
    );
    let (_model, port) = model(home);
    let mut command = Command::new(&exe);
    #[cfg(not(feature = "full"))]
    {
        // Only the local mock model (launched above) uses Node.
        let windows = PathBuf::from(std::env::var_os("SystemRoot").unwrap());
        command.env("PATH", std::env::join_paths([windows.join("System32"), windows]).unwrap());
    }
    command
        .args([
            "--exact",
            "native_smoke::desktop_boot_and_exit",
            "--ignored",
            "--nocapture",
        ])
        .env(FIXTURE, home)
        .env("CODEPAPR_NATIVE_TEST_PORT", port.to_string())
        .env("USERPROFILE", home)
        .env("HOME", home)
        .env("LOCALAPPDATA", local)
        .env("APPDATA", roaming)
        .env("CODEPAPR_TEST_HOME", home)
        .env("CODEPAPR_SETTINGS_VAULT_DIR", home.join("vault"))
        .env("WEBVIEW2_USER_DATA_FOLDER", home.join("webview"))
        .env("CODEPAPR_SERVER_BIN", server)
        .env("CODEPAPR_DISABLE_MANAGED_LSP_DOWNLOAD", "1")
        .env_remove("CODEPAPR_SERVER_URL")
        .env_remove("CODEPAPR_AUTH_TOKEN")
        .env_remove("CODEPAPR_AGENT_NODE")
        .env_remove("CODEPAPR_AGENT_SIDECAR_SCRIPT")
        .env_remove("OPENAI_API_KEY")
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("DEEPSEEK_API_KEY")
        .env_remove("NODE_OPTIONS");
    let project = home.join("CodePapr/Default Project");
    for phase in [
        "welcome",
        "chat",
        "interrupted",
        "recover",
        "restore",
        "undo",
        "verify",
        "responses",
        "responses-followup",
    ] {
        // A second Windows process can read and update the file but cannot
        // remove it while this handle is open. A preceding removal succeeds.
        let _busy = if phase == "interrupted" {
            use std::os::windows::fs::OpenOptionsExt;

            std::fs::write(project.join("a-first.txt"), "first · 恢复").unwrap();
            std::fs::write(project.join("z-open.txt"), "still open").unwrap();
            Some(
                std::fs::OpenOptions::new()
                    .read(true)
                    .share_mode(0x1 | 0x2)
                    .open(project.join("z-open.txt"))
                    .unwrap(),
            )
        } else {
            None
        };
        eprintln!("[CodePapr] native phase: {phase}");
        let mut child = FixtureChild(
            command
                .env("CODEPAPR_NATIVE_TEST_PHASE", phase)
                .spawn()
                .unwrap(),
        );
        codepapr_core::shell::process_tree::wait_for_child_exit(
            &mut child.0,
            Duration::from_secs(80),
        );
        let status = child
            .0
            .try_wait()
            .unwrap()
            .expect("native desktop test timed out");
        assert!(status.success(), "native desktop {phase} failed: {status}");
        if phase == "interrupted" {
            assert!(!project.join("a-first.txt").exists());
            assert_eq!(
                std::fs::read_to_string(project.join("z-open.txt")).unwrap(),
                "still open"
            );
        }
        if phase == "recover" {
            assert_eq!(
                std::fs::read_to_string(project.join("a-first.txt")).unwrap(),
                "first · 恢复"
            );
        }
    }
    assert_eq!(
        std::fs::read_to_string(home.join("model-check.txt")).unwrap(),
        "read\nanswer\nresponses\nfollowup\n"
    );
    let file = home.join("CodePapr/Default Project/原生验证.txt");
    assert_eq!(
        std::fs::read_to_string(file).unwrap(),
        "  CodePapr\n中文 🚀"
    );
    assert_eq!(
        std::fs::read_to_string(home.join("CodePapr/Default Project/自动刷新.txt")).unwrap(),
        "later disk edit · 保留 🚀"
    );
    let app = home.join("CodePapr/Default Project/.CodePapr/apps/native-check");
    assert!(!app.join("manifest.json").exists());
    assert_eq!(
        std::fs::read_to_string(app.join("data/notes.txt")).unwrap(),
        "v1"
    );
}

fn exercise(home: &std::path::Path, phase: String, port: u16) {
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "com.codepapr.native-test".into();
    context.config_mut().app.windows[0].visible = false;
    let start = Instant::now();
    let script = format!(
        "window.nativeSmoke = {};\n{}\n{}\n{}",
        serde_json::json!({
            "phase":phase, "url":format!("http://127.0.0.1:{port}/v1"),
            "lite": !cfg!(feature = "full"),
        }),
        include_str!("native_smoke/profiles.js"),
        include_str!("native_smoke/conversation.js"),
        include_str!("native_smoke.js")
    );
    let app = desktop_builder()
        .any_thread()
        .on_page_load(move |webview, payload| {
            if webview.label() == "main" && matches!(payload.event(), PageLoadEvent::Finished) {
                webview.eval(&script).unwrap();
            }
        })
        .build(context)
        .unwrap();

    let done = Arc::new(AtomicBool::new(false));
    if phase == "welcome" {
        app.once("codepapr:native-host-stop", move |_| {
            std::thread::spawn(host::stop_fixture_host);
        });
    }
    let flushed = done.clone();
    app.listen("codepapr:flush-complete", move |event| {
        // A probe uses request 0 and must not satisfy the real exit check.
        if let Ok(receipt) = serde_json::from_str::<serde_json::Value>(event.payload()) {
            let exiting = receipt["request"].as_u64().is_some_and(|id| id > 0)
                && receipt["ok"] == true
                && receipt["unsent"] != true
                && receipt["lang"].is_string();
            if exiting {
                flushed.store(true, Ordering::SeqCst);
            }
        }
    });
    let close = app.handle().clone();
    let (tx, rx) = std::sync::mpsc::channel();
    app.once("codepapr:native-smoke", move |event| {
        let _ = tx.send(event.payload().to_string());
        // No user can dismiss an unsaved-draft dialog in this hidden test.
        // Surface the assertion that failed instead of waiting for the watchdog.
        if event.payload() != r#""ok""# {
            close.exit(1);
            return;
        }
        close.get_webview_window("main").unwrap().close().unwrap();
    });
    let watchdog = app.handle().clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_secs(60));
        watchdog.exit(1);
    });
    let exit = app.run_return(handle_run_event);
    eprintln!("[CodePapr] desktop lifecycle: {:?}", start.elapsed());
    assert_eq!(
        rx.try_recv().expect("no response from the webview"),
        r#""ok""#
    );
    assert_eq!(exit, 0);
    assert!(
        done.load(Ordering::SeqCst),
        "quit without a flush acknowledgement"
    );
    assert!(home.join(".codepapr/codepapr.sqlite").is_file());
}
