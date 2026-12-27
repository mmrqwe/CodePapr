use super::*;

fn temp_ws(label: &str) -> PathBuf {
    let mut p = std::env::temp_dir();
    p.push(format!("papr-market-{label}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&p);
    fs::create_dir_all(p.join(".CodePapr/apps")).unwrap();
    p
}

fn item(rel: &str, content: &str) -> AppInstallFileItem {
    AppInstallFileItem {
        relative_path: rel.into(),
        content: content.into(),
    }
}

#[test]
fn d1_install_rejects_non_kebab_ids_and_legacy_uninstall_still_works() {
    let ws = temp_ws("kebab");
    let wss = ws.to_string_lossy().into_owned();
    for bad in ["My App", "MyApp", "my.app", "-lead", &"a".repeat(64)] {
        let err = install_app_files(
            Some(wss.clone()),
            "workspace".into(),
            bad.into(),
            vec![item("manifest.json", r#"{"spec":"papr/0.1","name":"x"}"#)],
        )
        .expect_err("非 kebab-case id 必须拒绝");
        assert!(err.contains("kebab-case"), "unexpected: {err}");
    }
    // 存量非规范目录仍可卸载（宽校验保留给 uninstall/scan）
    let legacy = ws.join(".CodePapr/apps/My Legacy");
    fs::create_dir_all(&legacy).unwrap();
    fs::write(
        legacy.join("manifest.json"),
        r#"{"spec":"papr/0.1","name":"x"}"#,
    )
    .unwrap();
    uninstall_app(Some(wss), "workspace".into(), "My Legacy".into(), true)
        .expect("legacy 目录必须可卸载");
    assert!(!legacy.exists());
    fs::remove_dir_all(&ws).ok();
}

#[test]
fn install_then_update_removes_stale_files_and_keeps_data() {
    let ws = temp_ws("update");
    let target = ws.join(".CodePapr/apps/demo");
    install_app_files(
        Some(ws.to_string_lossy().into_owned()),
        "workspace".into(),
        "demo".into(),
        vec![
            item("manifest.json", r#"{"spec":"papr/0.1","name":"Demo"}"#),
            item("index.html", "<html>v1</html>"),
            item("js/old-lib.js", "old"),
        ],
    )
    .expect("first install");
    assert!(target.join("index.html").is_file());

    // 模拟运行期用户数据
    fs::write(target.join("db.sqlite"), b"data").unwrap();
    fs::create_dir_all(target.join("data")).unwrap();
    fs::write(target.join("data/keep.txt"), b"k").unwrap();

    // 更新安装：新版本不再包含 js/old-lib.js
    install_app_files(
        Some(ws.to_string_lossy().into_owned()),
        "workspace".into(),
        "demo".into(),
        vec![
            item(
                "manifest.json",
                r#"{"spec":"papr/0.1","name":"Demo","version":"2.0"}"#,
            ),
            item("index.html", "<html>v2</html>"),
        ],
    )
    .expect("update install");
    assert!(
        !target.join("js/old-lib.js").exists(),
        "旧版残留文件应随原子替换消失"
    );
    assert_eq!(
        fs::read(target.join("index.html")).unwrap(),
        b"<html>v2</html>"
    );
    assert!(target.join("db.sqlite").is_file(), "用户数据必须跨更新保留");
    assert!(target.join("data/keep.txt").is_file());

    fs::remove_dir_all(&ws).ok();
}

#[test]
fn install_without_manifest_aborts_and_leaves_previous_install() {
    let ws = temp_ws("nomanifest");
    let target = ws.join(".CodePapr/apps/demo2");
    install_app_files(
        Some(ws.to_string_lossy().into_owned()),
        "workspace".into(),
        "demo2".into(),
        vec![
            item("manifest.json", r#"{"spec":"papr/0.1","name":"D2"}"#),
            item("index.html", "<html>ok</html>"),
        ],
    )
    .expect("first install");

    let bad = install_app_files(
        Some(ws.to_string_lossy().into_owned()),
        "workspace".into(),
        "demo2".into(),
        vec![item("index.html", "<html>broken</html>")],
    );
    assert!(bad.is_err(), "缺 manifest.json 必须中止");
    assert_eq!(
        fs::read(target.join("index.html")).unwrap(),
        b"<html>ok</html>",
        "失败的安装不能碰已存在目录"
    );
    // 临时目录已清理
    let parent = target.parent().unwrap();
    let leftovers: Vec<_> = fs::read_dir(parent)
        .unwrap()
        .flatten()
        .filter(|e| {
            e.file_name()
                .to_string_lossy()
                .starts_with(".papr-install-")
        })
        .collect();
    assert!(leftovers.is_empty(), "staging 残留: {leftovers:?}");

    fs::remove_dir_all(&ws).ok();
}
