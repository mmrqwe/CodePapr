use super::*;

const MANIFEST: &str = r#"{"spec":"papr/0.1","name":"Market demo"}"#;

fn fixture(id: &str) -> (tempfile::TempDir, PathBuf) {
    let ws = tempfile::tempdir().unwrap();
    let target = ws.path().join(".CodePapr/apps").join(id);
    fs::create_dir_all(target.join("data")).unwrap();
    fs::write(target.join("manifest.json"), MANIFEST).unwrap();
    fs::write(target.join("index.html"), "original").unwrap();
    fs::write(target.join("db.sqlite"), b"database").unwrap();
    fs::write(target.join("db.sqlite-wal"), b"journal").unwrap();
    fs::write(target.join("data/user.txt"), "用户内容").unwrap();
    (ws, target)
}

fn verify_previous(target: &Path) {
    for (file, expected) in [
        ("manifest.json", MANIFEST),
        ("index.html", "original"),
        ("db.sqlite", "database"),
        ("db.sqlite-wal", "journal"),
        ("data/user.txt", "用户内容"),
    ] {
        assert_eq!(fs::read_to_string(target.join(file)).unwrap(), expected);
    }
}

#[test]
fn installs_and_updates_binary_assets_without_transcoding_text_or_user_data() {
    let id = "mixed-assets";
    let (ws, target) = fixture(id);
    for (encoded, last) in [("iVBORw0KGgoA//2A", 128), ("iVBORw0KGgoA//2B", 129)] {
        let files: Vec<AppInstallFileItem> = serde_json::from_value(serde_json::json!([
            {"relative_path": "manifest.json", "content": MANIFEST},
            {"relative_path": "index.html", "content": "图标 🧭"},
            {"relative_path": "img/logo.png", "content": {"base64": encoded}}
        ]))
        .unwrap();
        install_app_files(
            Some(ws.path().to_string_lossy().into_owned()),
            "workspace".into(),
            id.into(),
            files,
        )
        .unwrap();
        assert_eq!(
            fs::read(target.join("img/logo.png")).unwrap(),
            [137, 80, 78, 71, 13, 10, 26, 10, 0, 255, 253, last]
        );
        assert_eq!(
            fs::read(target.join("index.html")).unwrap(),
            "图标 🧭".as_bytes()
        );
        assert_eq!(fs::read(target.join("db.sqlite")).unwrap(), b"database");
    }
    let invalid = serde_json::json!({
        "relative_path": "img/logo.png", "content": {"base64": "broken~~"}
    });
    assert!(serde_json::from_value::<AppInstallFileItem>(invalid).is_err());
    assert_eq!(fs::read(target.join("img/logo.png")).unwrap()[11], 129);
}

#[test]
fn failed_publish_keeps_previous_version_and_user_files() {
    let (_ws, target) = fixture("missing-staging");
    let missing = target.with_file_name("missing");
    assert!(update::swap_staging(&missing, &target).is_err());
    verify_previous(&target);
}

fn isolated_home(test: &str) -> Option<PathBuf> {
    use codepapr_core::shell::process_tree::background_command;
    // Run with an isolated home so global apps never touch a user's profile
    // or change the environment of any other concurrently executing test.
    const FIXTURE: &str = "CODEPAPR_LOCAL_APP_INSTALL_FIXTURE";
    let Some(home) = std::env::var_os(FIXTURE) else {
        let home = tempfile::tempdir().unwrap();
        let output = background_command(std::env::current_exe().unwrap())
            .args([
                "--exact",
                &format!("app_market_install::update_tests::{test}"),
                "--nocapture",
            ])
            .env(FIXTURE, home.path())
            .env("USERPROFILE", home.path())
            .env("HOME", home.path())
            .env("CODEPAPR_TEST_HOME", home.path())
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
        return None;
    };
    Some(home.into())
}

#[test]
fn local_install_leaves_the_global_backend_in_other_workspaces_running() {
    use codepapr_core::shell::background;
    let Some(home) =
        isolated_home("local_install_leaves_the_global_backend_in_other_workspaces_running")
    else {
        return;
    };
    let id = "global-shadow-fixture";
    let global = codepapr_core::db::global_apps_dir().unwrap();
    assert_eq!(global, Path::new(&home).join(".codepapr/apps"));
    let shared = global.join(id);
    fs::create_dir_all(&shared).unwrap();
    fs::write(shared.join("manifest.json"), MANIFEST).unwrap();
    let first = tempfile::tempdir().unwrap();
    let other = tempfile::tempdir().unwrap();
    // A global app can already have private files in the project before
    // the project gets a manifest of its own.
    for (workspace, value) in [("", "global"), (first.path().to_str().unwrap(), "private")] {
        crate::app_runtime::register_app_workspace(
            id.into(),
            workspace.into(),
            Some(MANIFEST.into()),
        )
        .unwrap();
        papr_runtime::services::papr_fs_write(id.into(), "note".into(), value.into(), None)
            .unwrap();
    }
    let start = |workspace: &Path| {
        #[cfg(windows)]
        let (command, args) = ("ping", vec!["-n".into(), "30".into(), "127.0.0.1".into()]);
        #[cfg(not(windows))]
        let (command, args) = ("sleep", vec!["30".into()]);
        let process = background::start_app_background_command(
            workspace.to_string_lossy().into_owned(),
            id.into(),
            command.into(),
            Some(args),
            None,
            None,
            None,
        )
        .unwrap();
        serde_json::to_value(process).unwrap()["pid"]
            .as_u64()
            .unwrap() as u32
    };
    let a = start(first.path());
    let b = start(other.path());
    let result = install_app_files(
        Some(first.path().to_string_lossy().into_owned()),
        "workspace".into(),
        id.into(),
        vec![
            AppInstallFileItem {
                relative_path: "manifest.json".into(),
                content: MANIFEST.into(),
            },
            AppInstallFileItem {
                relative_path: "index.html".into(),
                content: "local".into(),
            },
        ],
    );
    let a_running = background::background_process_alive(a);
    let b_running = background::background_process_alive(b);
    background::stop_app_background_processes(&shared).unwrap();
    result.unwrap();
    let private =
        papr_runtime::services::papr_fs_read(id.into(), "note".into(), None, None).unwrap();
    assert_eq!(private, "private");
    assert_eq!(
        fs::read_to_string(shared.join("data/note")).unwrap(),
        "global"
    );
    crate::app_runtime::unregister_app_workspace(id.into());
    assert!(!a_running, "the old global backend still owns the project");
    assert!(b_running, "an unrelated workspace lost its global backend");
}

#[test]
fn update_refreshes_only_the_matching_registration_and_port() {
    let id = "update-registration";
    let (active, _) = fixture(id);
    let (other, _) = fixture(id);
    let active_path = active.path().to_string_lossy().into_owned();
    crate::app_runtime::register_app_workspace(
        id.into(),
        active_path.clone(),
        Some(MANIFEST.into()),
    )
    .unwrap();
    crate::app_runtime::register_app_backend_port(id.into(), 24002);
    let install = |workspace: String| {
        install_app_files(
            Some(workspace),
            "workspace".into(),
            id.into(),
            vec![
                AppInstallFileItem {
                    relative_path: "manifest.json".into(),
                    content: r#"{"name":"Updated","spec":"papr/0.1"}"#.into(),
                },
                AppInstallFileItem {
                    relative_path: "index.html".into(),
                    content: "v2".into(),
                },
            ],
        )
        .unwrap();
    };
    install(other.path().to_string_lossy().into_owned());
    assert_eq!(crate::app_runtime::registered_backend_port(id), Some(24002));
    assert_eq!(
        papr_runtime::manifest::get_manifest(id).unwrap().name,
        "Market demo"
    );
    install(active_path);
    assert_eq!(crate::app_runtime::registered_backend_port(id), None);
    assert_eq!(
        papr_runtime::manifest::get_manifest(id).unwrap().name,
        "Updated"
    );
    crate::app_runtime::unregister_app_workspace(id.to_string());
}

#[test]
fn relative_entry_and_uninstall_preserve_the_data_directory_and_sqlite_sidecars() {
    let id = "relative-entry";
    let (ws, target) = fixture(id);
    let path = ws.path().to_string_lossy().into_owned();
    install_app_files(
        Some(path.clone()),
        "workspace".into(),
        id.into(),
        vec![
            AppInstallFileItem {
                relative_path: "manifest.json".into(),
                content: r#"{"name":"Nested","spec":"papr/0.1","entry":"./pages/main.html"}"#
                    .into(),
            },
            AppInstallFileItem {
                relative_path: "./pages/main.html".into(),
                content: "nested".into(),
            },
        ],
    )
    .unwrap();
    assert_eq!(
        fs::read_to_string(target.join("pages/main.html")).unwrap(),
        "nested"
    );
    uninstall_app(Some(path), "workspace".into(), id.into(), false).unwrap();
    assert!(!target.join("manifest.json").exists());
    assert!(!target.join("pages").exists());
    assert_eq!(
        fs::read_to_string(target.join("data/user.txt")).unwrap(),
        "用户内容"
    );
    assert_eq!(
        fs::read_to_string(target.join("db.sqlite")).unwrap(),
        "database"
    );
    assert_eq!(
        fs::read_to_string(target.join("db.sqlite-wal")).unwrap(),
        "journal"
    );
}

#[test]
fn invalid_manifest_cannot_replace_a_working_app() {
    let (ws, target) = fixture("bad-release");
    for broken in [
        "{",
        r#"{"spec":"unsupported","name":"demo"}"#,
        r#"{"spec":"papr/0.1","name":" "}"#,
    ] {
        let result = install_app_files(
            Some(ws.path().to_string_lossy().into_owned()),
            "workspace".into(),
            "bad-release".into(),
            vec![AppInstallFileItem {
                relative_path: "manifest.json".into(),
                content: broken.into(),
            }],
        );
        assert!(result.is_err());
        verify_previous(&target);
    }
}

#[test]
fn uninstall_only_forgets_the_matching_app_directory() {
    let id = "duplicate-market-id";
    let (active, first) = fixture(id);
    let (other, second) = fixture(id);
    let active_path = active.path().to_string_lossy().into_owned();
    crate::app_runtime::register_app_workspace(
        id.into(),
        active_path.clone(),
        Some(MANIFEST.into()),
    )
    .unwrap();
    crate::app_runtime::register_app_backend_port(id.into(), 24001);
    uninstall_app(
        Some(other.path().to_string_lossy().into_owned()),
        "workspace".into(),
        id.into(),
        false,
    )
    .unwrap();
    assert!(!second.join("manifest.json").exists());
    assert!(second.join("data/user.txt").is_file());
    verify_previous(&first);
    assert_eq!(crate::app_runtime::registered_backend_port(id), Some(24001));
    assert!(papr_runtime::manifest::get_manifest(id).is_ok());

    uninstall_app(Some(active_path), "workspace".into(), id.into(), true).unwrap();
    assert!(!first.exists());
    assert_eq!(crate::app_runtime::registered_backend_port(id), None);
    assert!(papr_runtime::app_context::get(id).is_err());
}

#[test]
fn failed_swap_never_redirects_a_save_to_the_global_copy() {
    use papr_runtime::app_storage::{papr_storage_get, papr_storage_set};
    use tauri::async_runtime::block_on;
    let Some(home) = isolated_home("failed_swap_never_redirects_a_save_to_the_global_copy") else {
        return;
    };
    let id = "app-swap-test";
    let ws = tempfile::tempdir().unwrap();
    let target = ws.path().join(".CodePapr/apps").join(id);
    fs::create_dir_all(&target).unwrap();
    fs::write(target.join("manifest.json"), MANIFEST).unwrap();
    let global = codepapr_core::db::global_apps_dir().unwrap().join(id);
    assert!(global.starts_with(home));
    fs::create_dir_all(&global).unwrap();
    fs::write(global.join("manifest.json"), MANIFEST).unwrap();
    fs::write(global.join("index.html"), "<html>global page</html>").unwrap();
    fs::write(target.join("index.html"), "<html>local page</html>").unwrap();
    let serve = |path: &str| {
        crate::app_runtime::serve_app_uri(&format!("codepapr-app://{id}/{path}"), "null")
    };
    codepapr_core::db::papr_storage_set("", id, "key", "global").unwrap();
    crate::app_runtime::register_app_workspace(
        id.into(),
        ws.path().to_string_lossy().into_owned(),
        Some(MANIFEST.into()),
    )
    .unwrap();
    block_on(papr_storage_set(id.into(), "key".into(), "local".into())).unwrap();
    for block_rollback in [false, true] {
        let page = serve("index.html");
        assert!(String::from_utf8_lossy(page.body()).contains("local page"));
        let transaction = prepare(&target).unwrap();
        let staging = transaction.path().join("next");
        let next = serde_json::from_str(MANIFEST).unwrap();
        let result = change_installation(id, &target, Some(next), || {
            update::publish_with(&staging, &target, |_, dest| {
                assert!(!dest.exists());
                let error = block_on(papr_storage_set(id.into(), "key".into(), "late".into())).unwrap_err();
                assert!(error.contains("更新或卸载"));
                let page = serve("index.html");
                assert_eq!(
                    page.status(),
                    503,
                    "{}",
                    String::from_utf8_lossy(page.body())
                );
                assert_eq!(serve("__papr_sdk.js").status(), 200);
                if block_rollback {
                    fs::create_dir(dest)?;
                    fs::write(dest.join("busy"), "busy")?;
                }
                Err(std::io::ErrorKind::PermissionDenied.into())
            })
        });
        let error = result.unwrap_err();
        if block_rollback {
            assert!(error.contains("自动恢复失败"));
            assert!(transaction.path().join("previous/db.sqlite").is_file());
            assert!(papr_runtime::app_context::get(id).is_err());
            assert!(block_on(papr_storage_set(id.into(), "key".into(), "late".into())).is_err());
            assert_eq!(serve("index.html").status(), 404);
        } else {
            assert!(error.contains("已恢复"));
            assert_eq!(
                block_on(papr_storage_get(id.into(), "key".into()))
                    .unwrap()
                    .as_deref(),
                Some("local")
            );
        }
        assert_eq!(
            codepapr_core::db::papr_storage_get("", id, "key")
                .unwrap()
                .as_deref(),
            Some("global")
        );
    }
}

#[test]
fn completed_uninstall_leaves_a_new_workspace_registration_intact() {
    let id = "switch-while-uninstalling";
    let (previous, target) = fixture(id);
    let (current, _) = fixture(id);
    let register = |ws: &Path| {
        crate::app_runtime::register_app_workspace(
            id.into(),
            ws.to_string_lossy().into_owned(),
            Some(MANIFEST.into()),
        )
        .unwrap();
    };
    register(previous.path());
    change_installation(id, &target, None, || {
        register(current.path());
        crate::app_runtime::register_app_backend_port(id.into(), 24007);
        Ok(())
    })
    .unwrap();
    assert_eq!(
        papr_runtime::app_context::get(id).unwrap().workspace_path,
        current.path().to_string_lossy()
    );
    assert_eq!(crate::app_runtime::registered_backend_port(id), Some(24007));
    assert!(papr_runtime::manifest::get_manifest(id).is_ok());
    crate::app_runtime::unregister_app_workspace(id.into());
}
