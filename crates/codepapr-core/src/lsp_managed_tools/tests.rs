use super::{
    collect_lsp_inventory, managed_clangd_download, managed_java_download, managed_lsp_commands,
    managed_node_download, workspace_hash, NODE_RUNTIME_VERSION,
};
use std::{
    fs,
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

#[test]
fn managed_tool_drains_and_bounds_both_output_pipes() {
    const PROBE: &str = "CODEPAPR_TEST_LSP_OUTPUT";
    if std::env::var_os(PROBE).is_some() {
        let message = "x".repeat(250_000);
        print!("{message}");
        eprint!("{message}");
        return;
    }
    let workspace = crate::test_helpers::TestWorkspace::new("managed-tool-output");
    let mut cmd = super::background_command(std::env::current_exe().unwrap());
    cmd.env(PROBE, "1");
    let result = super::run_prepared_command_with_timeout(
        cmd,
        "fixture",
        &[
            "--exact",
            "lsp_managed_tools::tests::managed_tool_drains_and_bounds_both_output_pipes",
            "--nocapture",
        ],
        Path::new(&workspace.workspace_arg()),
        std::time::Duration::from_secs(10),
    )
    .unwrap();
    assert_eq!(result.status_code, Some(0));
    assert!(!result.timed_out);
    assert_eq!(
        result.stdout.len(),
        crate::shell::background::MAX_OUTPUT_BYTES
    );
    assert_eq!(
        result.stderr.len(),
        crate::shell::background::MAX_OUTPUT_BYTES
    );
}

// P3：workspace_hash 用作 JDTLS -data 目录名，必须跨 Rust 版本稳定。
// DefaultHasher 无稳定性保证，已换成 FNV-1a；此值固定，算法漂移会立刻暴露。
#[test]
fn workspace_hash_is_stable_fnv1a() {
    assert_eq!(workspace_hash(Path::new("/tmp/ws")), "40884622fba0c3c6");
    // 确定性 + 不同输入不同输出
    assert_eq!(
        workspace_hash(Path::new("/a/b")),
        workspace_hash(Path::new("/a/b"))
    );
    assert_ne!(
        workspace_hash(Path::new("/a/b")),
        workspace_hash(Path::new("/a/c"))
    );
}

#[test]
fn jdtls_configuration_matches_macos_architecture() {
    use super::jdtls_configuration_name;

    assert_eq!(
        jdtls_configuration_name("macos", "aarch64"),
        Some("config_mac_arm")
    );
    assert_eq!(
        jdtls_configuration_name("macos", "x86_64"),
        Some("config_mac")
    );
    assert_eq!(
        jdtls_configuration_name("windows", "x86_64"),
        Some("config_win")
    );
}

#[test]
#[cfg(windows)]
fn managed_lookup_checks_a_named_windows_executable_without_appending_a_second_extension() {
    if let Some(cmd) = super::resolve_command_path("cmd") {
        let explicit = super::resolve_command_path("cmd.exe").expect("cmd.exe on PATH");
        assert_eq!(
            explicit.canonicalize().unwrap(),
            cmd.canonicalize().unwrap()
        );
    }
    if super::resolve_command_path("npm.cmd").is_some() {
        assert!(super::command_exists("npm.cmd"));
    }
}

#[test]
fn managed_node_registry_requires_the_server_entry_besides_package_metadata() {
    let ws = crate::test_helpers::TestWorkspace::new("partial-pyright");
    let package = ws.file_path("node-packages/node_modules/pyright");
    fs::create_dir_all(&package).unwrap();
    fs::write(package.join("package.json"), "{}").unwrap();
    assert!(!super::bundled_node_package_installed(&ws.path, "pyright"));
    fs::write(package.join("langserver.index.js"), "ok").unwrap();
    assert!(super::bundled_node_package_installed(&ws.path, "pyright"));
}

#[test]
fn collect_lsp_inventory_lists_known_families_without_starting_servers() {
    let inventory = collect_lsp_inventory();
    let ids: Vec<_> = inventory
        .families
        .iter()
        .map(|f| f.family_id.as_str())
        .collect();
    assert!(ids.contains(&"typescript"));
    assert!(ids.contains(&"csharp"));
    assert!(ids.contains(&"java"));
    assert!(ids.contains(&"rust"));
    assert_eq!(inventory.families.len(), 15);
    assert!(inventory
        .runtimes
        .iter()
        .any(|runtime| runtime.id == "node-runtime"));
    assert!(inventory
        .runtimes
        .iter()
        .any(|runtime| runtime.id == "dotnet-sdk"));
}

#[test]
fn sourcekit_can_be_found_beside_swift_in_a_separate_toolchain() {
    let bin = std::env::temp_dir().join(format!(
        "codepapr-swift-bin-{}-{}",
        std::process::id(),
        super::monotonic_nanos()
    ));
    fs::create_dir(&bin).unwrap();
    let swift = bin.join(super::executable_name("swift"));
    let sourcekit = bin.join(super::executable_name("sourcekit-lsp"));
    assert_eq!(super::sourcekit_beside_swift(&swift), None);
    fs::write(&sourcekit, b"toolchain fixture").unwrap();
    assert_eq!(
        super::sourcekit_beside_swift(&swift),
        Some(sourcekit.clone())
    );
    fs::remove_file(sourcekit).unwrap();
    fs::remove_dir(bin).unwrap();
}

#[test]
fn sql_and_markdown_inventory_finds_bin_layout() {
    let inventory = collect_lsp_inventory();
    let sql = inventory
        .families
        .iter()
        .find(|family| family.family_id == "sql")
        .expect("sql family");
    let markdown = inventory
        .families
        .iter()
        .find(|family| family.family_id == "markdown")
        .expect("markdown family");
    let sqls_exe = super::executable_name("sqls");
    let marksman_exe = super::executable_name("marksman");
    let bundled_sqls = super::find_managed_tool(&["sqls", "bin", sqls_exe.as_str()]).is_some();
    let bundled_marksman =
        super::find_managed_tool(&["marksman", "bin", marksman_exe.as_str()]).is_some();
    if bundled_sqls {
        assert!(
            sql.available,
            "sqls/bin/sqls exists but inventory marked SQL missing"
        );
        assert!(
            sql.path.as_ref().is_some_and(|path| path.contains("sqls")),
            "sql inventory path should point at sqls: {:?}",
            sql.path
        );
    }
    if bundled_marksman {
        assert!(
            markdown.available,
            "marksman/bin/marksman exists but inventory marked Markdown missing"
        );
        assert!(
            markdown
                .path
                .as_ref()
                .is_some_and(|path| path.contains("marksman")),
            "markdown inventory path should point at marksman: {:?}",
            markdown.path
        );
    }
}

#[test]
fn csharp_managed_commands_include_analyzer_strategy() {
    let commands = managed_lsp_commands(Path::new("/tmp"), "csharp");
    if commands.is_empty() {
        eprintln!("skipping: C# analyzer / csharp-ls is not installed");
        return;
    }
    assert!(commands.iter().any(|command| {
        command.command.contains("CodePapr.CSharp.Analyzer") || command.command == "dotnet"
    }));
}

#[test]
fn node_package_lsp_commands_are_available_from_workspace_dependencies() {
    let typescript = managed_lsp_commands(Path::new("/tmp"), "typescript");
    let python = managed_lsp_commands(Path::new("/tmp"), "python");
    let html = managed_lsp_commands(Path::new("/tmp"), "html");
    let yaml = managed_lsp_commands(Path::new("/tmp"), "yaml");
    if typescript.is_empty() && python.is_empty() && html.is_empty() && yaml.is_empty() {
        eprintln!("skipping: managed Node LSP packages are not installed");
        return;
    }
    assert!(!typescript.is_empty());
    assert!(!python.is_empty());
    assert!(!html.is_empty());
    assert!(!yaml.is_empty());
}

#[test]
fn managed_node_runtime_download_mapping_is_available() {
    let (url, archive_kind) = managed_node_download().expect("node runtime mapping");
    assert!(url.contains("nodejs.org/dist"));
    assert!(url.contains(NODE_RUNTIME_VERSION));
    match archive_kind {
        super::ArchiveKind::TarGz | super::ArchiveKind::TarXz | super::ArchiveKind::Zip => {}
    }
}

#[test]
fn node_package_command_can_use_managed_node_without_system_node() {
    let temp_root = std::env::temp_dir().join(format!(
        "codepapr-lsp-managed-node-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("unix epoch")
            .as_nanos()
    ));
    let repo_root = temp_root.join("repo");
    let managed_root = temp_root.join("managed");
    let script = repo_root.join("scripts").join("run-module-bin.mjs");
    let package_json = repo_root
        .join("node_modules")
        .join("typescript-language-server")
        .join("package.json");
    let package_entry = package_json.with_file_name("lib").join("cli.mjs");
    let node_binary = managed_root
        .join("node-runtime")
        .join("bin")
        .join(if cfg!(windows) { "node.exe" } else { "node" });

    fs::create_dir_all(script.parent().expect("script parent")).expect("script dir");
    fs::create_dir_all(package_json.parent().expect("package parent")).expect("package dir");
    fs::create_dir_all(node_binary.parent().expect("node parent")).expect("node dir");
    fs::write(&script, "").expect("script file");
    fs::write(&package_json, "{}").expect("package file");
    fs::create_dir_all(package_entry.parent().unwrap()).expect("package entry dir");
    fs::write(&package_entry, "").expect("package entry");
    fs::write(&node_binary, "").expect("node binary");

    let command = super::node::server("typescript")
        .unwrap()
        .command_for_root(&repo_root, &[managed_root], true)
        .expect("development package should resolve its entry");
    assert!(command.command.contains("node"));
    assert!(command.command.contains("node-runtime"));

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn shellscript_managed_command_uses_bash_language_server_entrypoint() {
    let temp_root = std::env::temp_dir().join(format!(
        "codepapr-lsp-shell-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("unix epoch")
            .as_nanos()
    ));
    let repo_root = temp_root.join("repo");
    let managed_root = temp_root.join("managed");
    let script = repo_root.join("scripts").join("run-module-bin.mjs");
    let package_json = repo_root
        .join("node_modules")
        .join("bash-language-server")
        .join("package.json");
    let package_entry = package_json.with_file_name("out").join("cli.js");
    let node_binary = managed_root
        .join("node-runtime")
        .join("bin")
        .join(if cfg!(windows) { "node.exe" } else { "node" });

    fs::create_dir_all(script.parent().expect("script parent")).expect("script dir");
    fs::create_dir_all(package_json.parent().expect("package parent")).expect("package dir");
    fs::create_dir_all(node_binary.parent().expect("node parent")).expect("node dir");
    fs::write(&script, "").expect("script file");
    fs::write(&package_json, "{}").expect("package file");
    fs::create_dir_all(package_entry.parent().unwrap()).expect("package entry dir");
    fs::write(&package_entry, "").expect("package entry");
    fs::write(&node_binary, "").expect("node binary");

    let command = super::node::server("shellscript")
        .unwrap()
        .command_for_root(&repo_root, &[managed_root], true)
        .expect("development package should resolve its entry");
    assert!(command.args.iter().any(|arg| arg
        .replace('\\', "/")
        .contains("bash-language-server/out/cli.js")));
    assert_eq!(command.args.last().map(String::as_str), Some("start"));

    let _ = fs::remove_dir_all(&temp_root);
}

#[test]
fn java_runtime_download_mapping_is_available() {
    let (url, _) = managed_java_download().expect("java runtime mapping");
    assert!(url.contains("api.adoptium.net"));
    assert!(url.contains("/jre/hotspot/normal/eclipse"));
}

#[test]
fn clangd_download_mapping_is_available() {
    let (url, _) = managed_clangd_download().expect("clangd mapping");
    assert!(url.contains("github.com/clangd/clangd/releases/download"));
    assert!(url.contains("clangd-"));
}

/// 篡改检测：文件内容与锁定哈希不匹配时必须硬失败。
#[test]
fn pinned_checksum_rejects_tampered_file() {
    let url = super::JDTLS_DOWNLOAD_URL;
    assert!(
        crate::download_verification::pinned_checksum(url).is_some(),
        "jdtls URL 必须命中锁定清单"
    );
    let temp = std::env::temp_dir().join(format!(
        "codepapr-tamper-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("unix epoch")
            .as_nanos()
    ));
    fs::write(&temp, b"tampered content").expect("write temp");
    let result = crate::download_verification::verify_download(url, &temp);
    let _ = fs::remove_file(&temp);
    assert!(
        result.is_err(),
        "篡改文件必须校验失败，实际: {:?}",
        result.map(|outcome| outcome.description())
    );
}

/// 每个托管下载 URL 必须有校验覆盖：锁定清单哈希，或已知官方校验源。
/// 升级工具版本时若忘记同步锁定清单，此测试在当前平台立即失败。
#[test]
fn every_managed_download_has_checksum_coverage() {
    let mut urls = vec![super::JDTLS_DOWNLOAD_URL.to_string()];
    if let Ok((url, _)) = managed_clangd_download() {
        urls.push(url);
    }
    if let Ok((url, _)) = super::managed_sqls_download() {
        urls.push(url);
    }
    if let Ok(url) = super::managed_marksman_url() {
        urls.push(url);
    }
    if let Ok((url, _)) = managed_node_download() {
        urls.push(url);
    }
    if let Ok((url, _)) = managed_java_download() {
        urls.push(url);
    }

    for url in urls {
        let has_pinned = crate::download_verification::pinned_checksum(&url).is_some();
        let has_official_source = url.starts_with("https://nodejs.org/dist/")
            || url.starts_with("https://api.adoptium.net/v3/binary/")
            || url.starts_with("https://download.eclipse.org/jdtls/");
        assert!(
            has_pinned || has_official_source,
            "托管下载缺少校验覆盖: {url}"
        );
    }
}

/// 真实压缩包解压冒烟测试（含符号链接处理）。需要网络下载夹具，默认跳过；
/// 设置 CODEPAPR_EXTRACT_SMOKE_DIR 指向包含以下文件的目录启用：
/// node.tar.gz / jdtls.tar.gz / sqls.zip / clangd.zip
#[test]
fn extract_archive_smoke_with_real_fixtures() {
    let Some(dir) = std::env::var_os("CODEPAPR_EXTRACT_SMOKE_DIR") else {
        return;
    };
    let dir = std::path::PathBuf::from(dir);

    let cases: &[(&str, super::ArchiveKind, &[&str])] = &[
        ("node.tar.gz", super::ArchiveKind::TarGz, &["node", "npm"]),
        ("jdtls.tar.gz", super::ArchiveKind::TarGz, &["plugins"]),
        ("sqls.zip", super::ArchiveKind::Zip, &["sqls"]),
        ("clangd.zip", super::ArchiveKind::Zip, &["clangd"]),
    ];

    fn contains_entry(root: &std::path::Path, name: &str) -> bool {
        let mut stack = vec![root.to_path_buf()];
        while let Some(dir) = stack.pop() {
            let Ok(entries) = fs::read_dir(&dir) else {
                continue;
            };
            for entry in entries.filter_map(|e| e.ok()) {
                let path = entry.path();
                if path
                    .file_name()
                    .is_some_and(|n| n.to_string_lossy() == name)
                {
                    return true;
                }
                if path.is_dir()
                    && !path
                        .symlink_metadata()
                        .is_ok_and(|m| m.file_type().is_symlink())
                {
                    stack.push(path);
                }
            }
        }
        false
    }

    for (name, kind, expected) in cases {
        let archive = dir.join(name);
        if !archive.is_file() {
            continue;
        }
        let dest = std::env::temp_dir().join(format!(
            "codepapr-extract-smoke-{}-{}",
            name,
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .expect("unix epoch")
                .as_nanos()
        ));
        fs::create_dir_all(&dest).expect("create dest");
        super::extract_archive(&archive, *kind, &dest)
            .unwrap_or_else(|err| panic!("extract {name}: {err}"));
        for entry_name in *expected {
            assert!(
                contains_entry(&dest, entry_name),
                "{name}: missing {entry_name} after extraction"
            );
        }
        let _ = fs::remove_dir_all(&dest);
    }

    // 锁定清单哈希端到端验证（离线）：夹具文件必须通过其锁定 URL 的校验。
    // 夹具需与当前平台的下载 URL 对应。
    let mut pinned_cases: Vec<(String, String)> = vec![(
        "jdtls.tar.gz".to_string(),
        super::JDTLS_DOWNLOAD_URL.to_string(),
    )];
    if let Ok((url, _)) = super::managed_sqls_download() {
        pinned_cases.push(("sqls.zip".to_string(), url));
    }
    if let Ok((url, _)) = managed_clangd_download() {
        pinned_cases.push(("clangd.zip".to_string(), url));
    }
    if let Ok((url, _)) = managed_node_download() {
        pinned_cases.push(("node.tar.gz".to_string(), url));
    }
    for (name, url) in &pinned_cases {
        let file = dir.join(name);
        if !file.is_file() {
            continue;
        }
        let outcome = crate::download_verification::verify_download(url, &file)
            .unwrap_or_else(|err| panic!("verify {name}: {err}"));
        assert!(
            matches!(
                outcome,
                crate::download_verification::VerificationOutcome::Verified { .. }
            ),
            "{name}: {}",
            outcome.description()
        );
    }
}
