use super::*;
use std::time::Duration;

fn installer_fixture(mode: &str) -> std::process::Command {
    let mut cmd = background_command(std::env::current_exe().unwrap());
    cmd.args([
        "--exact",
        "app_runtime::install_npm_deps_tests::installer_child",
        "--nocapture",
    ])
    .env("CODEPAPR_TEST_APP_INSTALLER", mode);
    cmd
}

#[test]
fn installer_child() {
    use std::io::Write;
    let Ok(mode) = std::env::var("CODEPAPR_TEST_APP_INSTALLER") else {
        return;
    };
    match mode.as_str() {
        "flood" => {
            println!("dependency output");
            eprintln!("dependency error");
            let chunk = [b'x'; 8192];
            for _ in 0..256 {
                std::io::stdout().write_all(&chunk).unwrap();
                std::io::stderr().write_all(&chunk).unwrap();
            }
            std::process::exit(27);
        }
        "success" => println!("installed successfully"),
        "slow" => std::thread::sleep(Duration::from_secs(10)),
        #[cfg(windows)]
        "windows-app" => {
            let tools = std::path::PathBuf::from(std::env::var_os("CODEPAPR_TEST_TOOLS").unwrap());
            let path = codepapr_core::shared::expanded_path();
            // Run the production command only with the isolated script below.
            assert_eq!(
                std::path::PathBuf::from(npm_program(&path)),
                tools.join("npm.cmd")
            );
            let (workspace, _) = test_workspace_app("local-shim", false);
            let output = install_app_npm_deps_impl(
                workspace.path().display().to_string(),
                "local-shim".into(),
                Some(true),
                None,
            )
            .unwrap();
            assert!(output.contains("local npm fixture"));
        }
        "wrapper" => {
            installer_fixture("listen").status().unwrap();
        }
        "listen" => {
            let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
            fs::write("ready", listener.local_addr().unwrap().to_string()).unwrap();
            std::thread::sleep(Duration::from_secs(10));
        }
        _ => unreachable!(),
    }
}

#[test]
fn drains_both_full_pipes_and_keeps_bounded_diagnostics() {
    let err =
        run_npm_install(installer_fixture("flood"), Duration::from_secs(3), None).unwrap_err();
    assert!(
        err.contains("dependency output"),
        "missing stdout: {} bytes",
        err.len()
    );
    assert!(err.contains("dependency error"));
    assert!(err.contains("27"));
    assert!(err.len() < 410_000);
}

#[test]
fn returns_installer_output_and_times_out_only_the_test_child() {
    let out = run_npm_install(installer_fixture("success"), Duration::from_secs(3), None).unwrap();
    assert!(out.contains("installed successfully"));
    let err = run_npm_install(installer_fixture("slow"), Duration::from_secs(1), None).unwrap_err();
    assert!(err.contains("超时"), "unexpected result: {err}");
}

#[tokio::test]
async fn cancelling_an_install_releases_the_childs_listener_and_forgets_the_token() {
    use codepapr_core::shell::background::{cancel_running_command, run_cancellable_command_task};
    use std::net::{SocketAddr, TcpListener};

    let fixture = tempfile::tempdir().unwrap();
    let mut command = installer_fixture("wrapper");
    command.current_dir(fixture.path());
    let token = "app-install-test";
    let task = tokio::spawn(run_cancellable_command_task(
        Some(token.into()),
        move |flag| run_npm_install(command, Duration::from_secs(8), Some(flag)),
    ));
    let address = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            if let Some(addr) = fs::read_to_string(fixture.path().join("ready"))
                .ok()
                .and_then(|s| s.parse::<SocketAddr>().ok())
            {
                break addr;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("installer child did not become ready");
    assert!(TcpListener::bind(address).is_err());
    assert!(!cancel_running_command("unrelated-install".into()).unwrap());
    assert!(cancel_running_command(token.into()).unwrap());
    let error = task.await.unwrap().unwrap_err();
    assert!(error.contains("取消"), "{error}");
    assert!(
        TcpListener::bind(address).is_ok(),
        "child still owns {address}"
    );
    assert!(!cancel_running_command(token.into()).unwrap());
}

#[cfg(windows)]
#[test]
fn launches_local_windows_npm_cmd_with_spaces_in_path() {
    let dir = tempfile::Builder::new()
        .prefix("CodePapr npm fixture ")
        .tempdir()
        .unwrap();
    let launcher = dir.path().join("npm.cmd");
    fs::write(&launcher, b"@echo off\r\nif not exist package.json exit /b 2\r\nif not exist .codepapr-npm-pending exit /b 3\r\nif not \"%~1\"==\"install\" exit /b 4\r\necho local npm fixture\r\n").unwrap();
    let mut cmd = installer_fixture("windows-app");
    cmd.env("PATH", dir.path())
        .env("CODEPAPR_TEST_TOOLS", dir.path());
    run_npm_install(cmd, Duration::from_secs(5), None).unwrap();
}

fn test_workspace_app(
    app_id: &str,
    with_node_modules: bool,
) -> (tempfile::TempDir, std::path::PathBuf) {
    let workspace = tempfile::tempdir().unwrap();
    let app_dir = workspace.path().join(".CodePapr/apps").join(app_id);
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(app_dir.join("manifest.json"), "{\"id\":\"demo\"}").unwrap();
    fs::write(app_dir.join("package.json"), "{\"name\":\"demo\"}").unwrap();
    if with_node_modules {
        fs::create_dir_all(app_dir.join("node_modules")).unwrap();
    }
    (workspace, app_dir)
}

#[tokio::test]
async fn failed_install_retries_without_losing_existing_files_or_exporting_private_state() {
    let id = "retry-install";
    let (workspace, app) = test_workspace_app(id, false);
    let offline = || {
        install_app_npm_deps_impl(
            workspace.path().display().to_string(),
            id.into(),
            Some(false),
            None,
        )
    };
    let package = app.join("node_modules/partial");
    let result = install_dependencies(&app, || {
        fs::create_dir_all(package.parent().unwrap()).unwrap();
        fs::write(&package, "previous").unwrap();
        Err("cancelled".into())
    });
    assert_eq!(result.unwrap_err(), "cancelled");
    assert!(offline().unwrap_err().contains("离线"));
    let marker = ".codepapr-npm-pending";
    assert!(app.join(marker).is_file());
    assert!(skip_app_export_entry(marker));
    assert!(is_unservable_app_file(marker));
    let snapshot = papr_snapshot_app(workspace.path().display().to_string(), id.into())
        .await
        .unwrap()
        .unwrap();
    let snapshot = std::path::Path::new(&snapshot);
    assert!(!snapshot.join(marker).exists());
    assert!(snapshot.join("package.json").is_file());
    let archive = workspace.path().join("app.zip");
    papr_export_app(
        workspace.path().display().to_string(),
        id.into(),
        archive.display().to_string(),
    )
    .await
    .unwrap();
    let mut zip = zip::ZipArchive::new(fs::File::open(archive).unwrap()).unwrap();
    assert!(zip.by_name(marker).is_err());
    assert!(zip.by_name("package.json").is_ok());
    install_dependencies(&app, || Ok("repaired".into())).unwrap();
    assert!(!app.join(marker).exists());
    assert_eq!(fs::read_to_string(package).unwrap(), "previous");
    assert!(offline().unwrap().contains("skipped"));
}

#[test]
fn never_overwrites_an_existing_file_or_removes_a_replaced_marker() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(NPM_PENDING);
    fs::write(&path, "existing").unwrap();
    let result = install_dependencies(dir.path(), || {
        panic!("file conflict should stop the install")
    });
    assert!(result.unwrap_err().contains("冲突"));
    assert_eq!(fs::read_to_string(&path).unwrap(), "existing");
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join(NPM_PENDING);
    let result = install_dependencies(dir.path(), || {
        fs::write(&path, "replaced").unwrap();
        Ok("done".into())
    });
    assert!(result.unwrap_err().contains("冲突"));
    assert_eq!(fs::read_to_string(&path).unwrap(), "replaced");
}

#[test]
fn in_progress_installation_cannot_be_mistaken_for_installed_dependencies() {
    let id = "in-progress-app";
    let (workspace, _) = test_workspace_app(id, true);
    let data = crate::app_market_install::AppData::for_id(id);
    let job = data.try_package_operation().unwrap();
    let install = || {
        install_app_npm_deps_impl(
            workspace.path().display().to_string(),
            id.into(),
            Some(false),
            None,
        )
    };
    let busy = install();
    drop(job);
    let retry = install();
    assert!(busy.unwrap_err().contains("安装依赖"));
    assert!(retry.unwrap().contains("skipped"));
}

#[tokio::test]
async fn install_app_npm_deps_offline_app_without_node_modules_errors() {
    let (workspace, app_dir) = test_workspace_app("offline-deny", false);
    let err = install_app_npm_deps(
        workspace.path().display().to_string(),
        "offline-deny".to_string(),
        Some(false),
        None,
    )
    .await
    .expect_err("network:false 且依赖未装时必须拒绝");
    assert!(err.contains("离线"), "unexpected error: {err}");
    // 拒绝路径绝不能真的跑 npm
    assert!(!app_dir.join("node_modules").exists());
}

#[tokio::test]
async fn install_app_npm_deps_offline_app_skips_when_node_modules_exists() {
    let (workspace, _app_dir) = test_workspace_app("offline-skip", true);
    let out = install_app_npm_deps(
        workspace.path().display().to_string(),
        "offline-skip".to_string(),
        Some(false),
        None,
    )
    .await
    .expect("node_modules 已存在时离线 app 应正常跳过");
    assert!(out.contains("skipped"), "unexpected output: {out}");
}
