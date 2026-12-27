use super::*;
use std::io::Read;
use std::path::{Path, PathBuf};

fn fixture(id: &str) -> (tempfile::TempDir, PathBuf) {
    let workspace = tempfile::tempdir().unwrap();
    let app = workspace.path().join(".CodePapr/apps").join(id);
    fs::create_dir_all(app.join("assets")).unwrap();
    fs::write(
        app.join("manifest.json"),
        r#"{"spec":"papr/0.1","name":"Chart"}"#,
    )
    .unwrap();
    fs::write(
        app.join("index.html"),
        r#"<script src="assets/图 表+1.js?v=2"></script>"#,
    )
    .unwrap();
    fs::write(app.join("assets/图 表+1.js"), b"draw(1)").unwrap();
    fs::write(app.join("assets/%20.png"), [0, 254, 127]).unwrap();
    (workspace, app)
}

fn export(workspace: &Path, id: &str, dest: &Path) -> Result<(), String> {
    package::export(workspace.to_str().unwrap(), id, dest)
}

#[tokio::test]
async fn source_export_and_market_reinstall_keep_binary_and_versioned_assets() {
    use crate::app_market_install::{papr_install_app_files, AppInstallFileItem};
    let id = "package-chart";
    let (workspace, app) = fixture(id);
    let archive = workspace.path().join("图表.zip");
    export(workspace.path(), id, &archive).unwrap();
    let mut zip = zip::ZipArchive::new(fs::File::open(archive).unwrap()).unwrap();
    let mut files = vec![];
    for i in 0..zip.len() {
        let mut entry = zip.by_index(i).unwrap();
        let mut content = vec![];
        entry.read_to_end(&mut content).unwrap();
        files.push(AppInstallFileItem {
            relative_path: entry.name().to_owned(),
            content,
        });
    }
    let copy = tempfile::tempdir().unwrap();
    let dst = copy.path().display().to_string();
    let output = papr_install_app_files(Some(dst.clone()), "workspace".into(), id.into(), files)
        .await
        .unwrap();
    for name in ["assets/图 表+1.js", "assets/%20.png", "index.html"] {
        assert_eq!(
            fs::read(Path::new(&output).join(name)).unwrap(),
            fs::read(app.join(name)).unwrap()
        );
    }
    register_app_workspace(id.into(), dst, None).unwrap();
    let urls = [
        "codepapr-app://package-chart/assets/%E5%9B%BE%20%E8%A1%A8+1.js?v=2",
        "codepapr-app://localhost/package-chart/assets/%E5%9B%BE%20%E8%A1%A8%2B1.js#demo",
        #[cfg(windows)]
        "codepapr-app://package-chart.papr.localhost/assets/%E5%9B%BE%20%E8%A1%A8+1.js",
    ];
    let scripts = urls.map(|url| serve_app_uri(url, "null"));
    let image = serve_app_uri("codepapr-app://package-chart/assets/%2520.png", "null");
    unregister_app_workspace(id.into());
    for script in scripts {
        assert_eq!(script.status(), StatusCode::OK);
        assert_eq!(script.body(), b"draw(1)");
        assert!(script.headers()["Content-Type"]
            .to_str()
            .unwrap()
            .starts_with("application/javascript"));
    }
    assert_eq!(image.body(), &[0, 254, 127]);
}

#[test]
fn html_bootstrap_runs_before_existing_uppercase_sdk_and_uses_case_insensitive_mime() {
    let id = "capital-html";
    let (workspace, app) = fixture(id);
    let html = r#"<HTML><HEAD><SCRIPT SRC="/__papr_sdk.js?v=4"></SCRIPT></HEAD></HTML>"#;
    fs::write(app.join("View.HTML"), html).unwrap();
    fs::write(app.join("explicit.html"), html).unwrap();
    register_app_workspace(id.into(), workspace.path().display().to_string(), None).unwrap();
    let results = ["View.HTML", "explicit.html"].map(|name| {
        serve_app_uri(
            &format!("codepapr-app://{id}/{name}"),
            "'tauri://localhost'",
        )
    });
    unregister_app_workspace(id.into());
    for page in results {
        assert_eq!(page.headers()["Content-Type"], "text/html; charset=utf-8");
        assert!(page.headers().contains_key("Content-Security-Policy"));
        let body = std::str::from_utf8(page.body()).unwrap();
        assert_eq!(body.matches("__papr_sdk.js").count(), 1);
        let config = body.find("window.__PAPR_PARENT_ORIGIN=").unwrap();
        assert!(config < body.find("<SCRIPT SRC=").unwrap());
    }
}

#[test]
fn sdk_urls_allow_cache_keys_and_invalid_utf8_is_rejected() {
    for url in [
        "codepapr-app://localhost/__papr_sdk.js?v=1",
        "codepapr-app://chart/__papr_sdk.js?build=2",
        "codepapr-app://chart/pages/__papr_sdk.js?build=2",
    ] {
        assert_eq!(serve_app_uri(url, "null").status(), StatusCode::OK);
    }
    for url in ["codepapr-app://chart/%FF.js", "codepapr-app://chart/%xx.js"] {
        assert_eq!(serve_app_uri(url, "null").status(), StatusCode::BAD_REQUEST);
    }
}

#[test]
fn repeated_snapshots_keep_the_latest_five_without_pruning_handwritten_directories() {
    let id = "snapshot-history";
    let (workspace, app) = fixture(id);
    let notes = app.join(".versions/0-my-drafts");
    fs::create_dir_all(&notes).unwrap();
    fs::write(notes.join("note"), "mine").unwrap();
    let mut snapshots = vec![];
    for i in 0..7 {
        fs::write(app.join("index.html"), i.to_string()).unwrap();
        snapshots.push(PathBuf::from(
            package::snapshot(workspace.path().to_str().unwrap(), id)
                .unwrap()
                .unwrap(),
        ));
    }
    assert_eq!(fs::read_to_string(notes.join("note")).unwrap(), "mine");
    for (index, path) in snapshots.iter().enumerate() {
        if index < 2 {
            assert!(!path.exists());
        } else {
            assert_eq!(
                fs::read_to_string(path.join("index.html")).unwrap(),
                index.to_string()
            );
        }
    }
}

#[test]
fn packaging_cannot_read_while_the_visible_copy_is_replaced() {
    let id = "pack-overlap";
    let (workspace, _) = fixture(id);
    let out = workspace.path().join("app.zip");
    let gate = crate::app_market_install::AppData::for_id(id);
    let active = gate.try_package_operation().unwrap();
    assert!(export(workspace.path(), id, &out).is_err());
    assert!(package::snapshot(workspace.path().to_str().unwrap(), id).is_err());
    assert!(!out.exists());
    drop(active);
    export(workspace.path(), id, &out).unwrap();
}

#[test]
fn exporting_inside_the_app_never_embeds_the_output_or_staging_file() {
    let id = "pack-inside";
    let (workspace, app) = fixture(id);
    let dest = app.join("export.zip");
    for _ in 0..2 {
        export(workspace.path(), id, &dest).unwrap();
        let zip = zip::ZipArchive::new(fs::File::open(&dest).unwrap()).unwrap();
        assert_eq!(zip.len(), 4, "{:?}", zip.file_names().collect::<Vec<_>>());
    }
}

#[cfg(any(unix, windows))]
#[test]
fn failed_source_read_preserves_previous_package_and_retires_partial_snapshot() {
    let id = "pack-lock";
    let (workspace, app) = fixture(id);
    let dest = workspace.path().join("existing.zip");
    fs::write(&dest, b"old archive").unwrap();
    #[cfg(windows)]
    let _locked = {
        use std::os::windows::fs::OpenOptionsExt;
        fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(app.join("assets/图 表+1.js"))
            .unwrap()
    };
    #[cfg(unix)]
    let _locked = std::os::unix::net::UnixListener::bind(app.join("busy.sock")).unwrap();
    let result = export(workspace.path(), id, &dest);
    let snapshot = package::snapshot(workspace.path().to_str().unwrap(), id);
    assert!(result.is_err());
    assert!(snapshot.is_err());
    assert_eq!(fs::read(dest).unwrap(), b"old archive");
    if let Ok(versions) = fs::read_dir(app.join(".versions")) {
        assert_eq!(versions.count(), 0);
    }
}
