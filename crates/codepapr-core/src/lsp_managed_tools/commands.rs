use super::process::{
    run_command_with_timeout, rust_analyzer_command_works, rustup_which_rust_analyzer,
};
use super::{
    command_exists, csharp_analyzer_project_path, dedupe, dotnet_binary, executable_name,
    find_in_path_or_dotnet_tools, find_jdtls_launcher, jdtls_configuration_dir,
    managed_install_root, managed_java_executable, managed_root_source, managed_tool_roots,
    resolve_command_path, workspace_hash, ManagedLspCommand,
};
use std::{
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) fn managed_rust_commands(workspace: &Path) -> Vec<ManagedLspCommand> {
    let executable = executable_name("rust-analyzer");
    let mut commands = managed_binary_commands_no_args(
        &[
            vec!["rust-analyzer".to_string(), executable.clone()],
            vec![
                "rust-analyzer".to_string(),
                "bin".to_string(),
                executable.clone(),
            ],
        ],
        "rust-analyzer",
    );

    if let Some(rust_analyzer) = rustup_which_rust_analyzer(workspace) {
        commands.push(ManagedLspCommand {
            command: rust_analyzer.to_string_lossy().to_string(),
            args: Vec::new(),
            tool_origin: "managed".to_string(),
            tool_source: "rustup-component".to_string(),
            tool_label: "rust-analyzer".to_string(),
            managed_cache_path: rust_analyzer
                .parent()
                .map(|path| path.to_string_lossy().to_string()),
        });
    }

    // cargo install 的 rust-analyzer 位于 ~/.cargo/bin/。
    // home 目录用 HOME → USERPROFILE 回退（Windows 上通常没有 HOME）。
    // CARGO_HOME 本身就是 .cargo 目录（默认 ~/.cargo），其下直接是 bin/，
    // 不能再拼 .cargo/bin。
    let mut cargo_bin_candidates: Vec<PathBuf> = Vec::new();
    if let Ok(home) = crate::shared::paths::home_dir() {
        cargo_bin_candidates.push(home.join(".cargo").join("bin").join(&executable));
    }
    if let Ok(cargo_home) = env::var("CARGO_HOME") {
        cargo_bin_candidates.push(PathBuf::from(cargo_home).join("bin").join(&executable));
    }
    for cargo_bin in cargo_bin_candidates {
        if cargo_bin.is_file() {
            commands.push(ManagedLspCommand {
                command: cargo_bin.to_string_lossy().to_string(),
                args: Vec::new(),
                tool_origin: "managed".to_string(),
                tool_source: "cargo-install".to_string(),
                tool_label: "rust-analyzer".to_string(),
                managed_cache_path: None,
            });
        }
    }
    if let Some(path) = resolve_command_path("rust-analyzer") {
        commands.push(ManagedLspCommand {
            command: path.to_string_lossy().into_owned(),
            args: Vec::new(),
            tool_origin: "external".to_string(),
            tool_source: "system-path".to_string(),
            tool_label: "rust-analyzer".to_string(),
            managed_cache_path: None,
        });
    }

    let mut commands = dedupe(commands);
    // Rustup creates the Cargo proxy even when the actual component is absent.
    // Older bundles may also contain a copy of that proxy under a managed path.
    commands.retain(|candidate| rust_analyzer_command_works(&candidate.command, workspace));
    commands
}

pub(super) fn managed_go_commands() -> Vec<ManagedLspCommand> {
    let executable = executable_name("gopls");
    let exec_clone = executable.clone();
    let mut commands = managed_binary_commands_no_args(
        &[
            vec!["gopls".to_string(), exec_clone],
            vec!["gopls".to_string(), "bin".to_string(), executable.clone()],
        ],
        "gopls",
    );

    if command_exists("gopls") {
        if let Some(path) = resolve_command_path("gopls") {
            commands.push(ManagedLspCommand {
                command: path.to_string_lossy().to_string(),
                args: Vec::new(),
                tool_origin: "managed".to_string(),
                tool_source: "system-path".to_string(),
                tool_label: "gopls".to_string(),
                managed_cache_path: path.parent().map(|p| p.to_string_lossy().to_string()),
            });
        }
    }

    let mut go_bin_candidates: Vec<PathBuf> = Vec::new();
    if let Some(gobin) = env::var_os("GOBIN")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute())
    {
        go_bin_candidates.push(gobin.join(&executable));
    }
    if let Some(gopath) = env::var_os("GOPATH") {
        go_bin_candidates.extend(
            env::split_paths(&gopath)
                .filter(|path| path.is_absolute())
                .map(|path| path.join("bin").join(&executable)),
        );
    }
    if let Ok(home) = crate::shared::paths::home_dir() {
        go_bin_candidates.push(home.join("go").join("bin").join(&executable));
    }
    for go_bin in go_bin_candidates {
        if go_bin.is_file() {
            commands.push(ManagedLspCommand {
                command: go_bin.to_string_lossy().to_string(),
                args: Vec::new(),
                tool_origin: "managed".to_string(),
                tool_source: "go-install".to_string(),
                tool_label: "gopls".to_string(),
                managed_cache_path: None,
            });
        }
    }

    dedupe(commands)
}

pub(super) fn managed_swift_commands() -> Vec<ManagedLspCommand> {
    let mut paths = Vec::new();
    if let Some(path) = resolve_command_path("sourcekit-lsp") {
        paths.push((path, "system-path"));
    }
    if let Some(path) = resolve_command_path("swift").and_then(|path| sourcekit_beside_swift(&path))
    {
        paths.push((path, "swift-toolchain"));
    }
    if cfg!(target_os = "macos") && paths.is_empty() {
        // Bound lookup in case Xcode needs first-run setup or license acceptance.
        if let Ok(output) = run_command_with_timeout(
            "xcrun",
            &["-f", "sourcekit-lsp"],
            &env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            Duration::from_secs(10),
        ) {
            let path = PathBuf::from(output.stdout.trim());
            if output.status_code == Some(0) && path.is_file() {
                paths.push((path, "xcode-toolchain"));
            }
        }
    }
    dedupe(
        paths
            .into_iter()
            .map(|(path, source)| ManagedLspCommand {
                command: path.to_string_lossy().into_owned(),
                args: Vec::new(),
                tool_origin: "external".to_string(),
                tool_source: source.to_string(),
                tool_label: "sourcekit-lsp".to_string(),
                managed_cache_path: None,
            })
            .collect(),
    )
}

pub(super) fn sourcekit_beside_swift(swift: &Path) -> Option<PathBuf> {
    let candidate = swift.with_file_name(executable_name("sourcekit-lsp"));
    candidate.is_file().then_some(candidate)
}

pub(super) fn managed_sql_commands() -> Vec<ManagedLspCommand> {
    let executable = executable_name("sqls");
    let mut commands = managed_binary_commands_no_args(
        &[
            vec!["sqls".to_string(), executable.clone()],
            vec!["sqls".to_string(), "bin".to_string(), executable],
        ],
        "sqls",
    );

    if command_exists("sqls") {
        if let Some(path) = resolve_command_path("sqls") {
            commands.push(ManagedLspCommand {
                command: path.to_string_lossy().to_string(),
                args: Vec::new(),
                tool_origin: "managed".to_string(),
                tool_source: "system-path".to_string(),
                tool_label: "sqls".to_string(),
                managed_cache_path: path.parent().map(|p| p.to_string_lossy().to_string()),
            });
        }
    }

    dedupe(commands)
}

pub(super) fn managed_markdown_commands() -> Vec<ManagedLspCommand> {
    let executable = executable_name("marksman");
    let mut commands = Vec::new();

    for root in managed_tool_roots() {
        for relative_path in &[
            vec!["marksman".to_string(), executable.clone()],
            vec![
                "marksman".to_string(),
                "bin".to_string(),
                executable.clone(),
            ],
        ] {
            let candidate = relative_path
                .iter()
                .fold(root.clone(), |path, segment| path.join(segment));
            if candidate.is_file() {
                let tool_root = root.join(relative_path.first().cloned().unwrap_or_default());
                commands.push(ManagedLspCommand {
                    command: candidate.to_string_lossy().to_string(),
                    args: vec!["server".to_string()],
                    tool_origin: "managed".to_string(),
                    tool_source: managed_root_source(&root).to_string(),
                    tool_label: "marksman".to_string(),
                    managed_cache_path: Some(tool_root.to_string_lossy().to_string()),
                });
            }
        }
    }

    if command_exists("marksman") {
        if let Some(path) = resolve_command_path("marksman") {
            commands.push(ManagedLspCommand {
                command: path.to_string_lossy().to_string(),
                args: vec!["server".to_string()],
                tool_origin: "managed".to_string(),
                tool_source: "system-path".to_string(),
                tool_label: "marksman".to_string(),
                managed_cache_path: path.parent().map(|p| p.to_string_lossy().to_string()),
            });
        }
    }

    dedupe(commands)
}

pub(super) fn managed_csharp_commands() -> Vec<ManagedLspCommand> {
    let mut commands: Vec<ManagedLspCommand> = Vec::new();

    let csharp_ls_path = find_in_path_or_dotnet_tools("csharp-ls");
    if let Some(path) = csharp_ls_path {
        commands.push(ManagedLspCommand {
            command: path,
            args: vec![],
            tool_origin: "managed".to_string(),
            tool_source: "system".to_string(),
            tool_label: "csharp-ls".to_string(),
            managed_cache_path: None,
        });
    }

    if commands.is_empty() {
        let bundled = managed_binary_commands_no_args(
            &[
                vec!["csharp-ls".to_string(), executable_name("csharp-ls")],
                vec![
                    "csharp-ls".to_string(),
                    "bin".to_string(),
                    executable_name("csharp-ls"),
                ],
            ],
            "csharp-ls",
        );
        commands.extend(bundled);
    }

    if commands.is_empty() || cfg!(windows) {
        let executable = executable_name("CodePapr.CSharp.Analyzer");
        let bundled_commands = managed_binary_commands(
            &[
                vec!["csharp-analyzer".to_string(), executable.clone()],
                vec!["csharp-analyzer".to_string(), "bin".to_string(), executable],
            ],
            "Roslyn sidecar",
        );
        commands.extend(bundled_commands);
    }

    if cfg!(debug_assertions) && command_exists(dotnet_binary()) {
        if let Some(project_path) = csharp_analyzer_project_path() {
            commands.push(ManagedLspCommand {
                command: "dotnet".to_string(),
                args: vec![
                    "run".to_string(),
                    "--project".to_string(),
                    project_path.to_string_lossy().to_string(),
                    "--no-launch-profile".to_string(),
                    "--".to_string(),
                    "--stdio".to_string(),
                ],
                tool_origin: "managed".to_string(),
                tool_source: "source-sidecar".to_string(),
                tool_label: "Roslyn sidecar".to_string(),
                managed_cache_path: None,
            });
        }
    }

    if commands.is_empty() && command_exists("dotnet") {
        if let Some(project_path) = csharp_analyzer_project_path() {
            commands.push(ManagedLspCommand {
                command: "dotnet".to_string(),
                args: vec![
                    "run".to_string(),
                    "--project".to_string(),
                    project_path.to_string_lossy().to_string(),
                    "--no-launch-profile".to_string(),
                    "--".to_string(),
                    "--stdio".to_string(),
                ],
                tool_origin: "managed".to_string(),
                tool_source: "source-sidecar".to_string(),
                tool_label: "Roslyn sidecar".to_string(),
                managed_cache_path: None,
            });
        }
    }

    commands
}

pub(super) fn managed_java_commands(workspace: &Path) -> Vec<ManagedLspCommand> {
    let mut commands = Vec::new();
    for root in managed_tool_roots() {
        let java_root = root.join("java");
        let jdtls_root = java_root.join("jdtls");
        let Some(launcher_jar) = find_jdtls_launcher(&jdtls_root) else {
            continue;
        };
        let Some(configuration_dir) = jdtls_configuration_dir(&jdtls_root) else {
            continue;
        };

        let java_command = managed_java_executable(&java_root)
            .map(|path| path.to_string_lossy().to_string())
            .or_else(|| command_exists("java").then(|| "java".to_string()));
        let Some(java_command) = java_command else {
            continue;
        };

        let Ok(install_root) = managed_install_root() else {
            continue;
        };
        let runtime_root = install_root
            .join("java-workspaces")
            .join(workspace_hash(&launcher_jar))
            .join(workspace_hash(workspace));
        let workspace_data = runtime_root.join("data");
        let runtime_config = runtime_root.join("configuration");
        if fs::create_dir_all(&workspace_data).is_err()
            || fs::create_dir_all(&runtime_config).is_err()
        {
            continue;
        }
        // Equinox generates runtime state beside config.ini. Keep it in the
        // user cache so the packaged Java and JDTLS resources stay read-only.
        let Ok(config_ini) = fs::read(configuration_dir.join("config.ini")) else {
            continue;
        };
        let local_config_ini = runtime_config.join("config.ini");
        if fs::read(&local_config_ini).ok().as_ref() != Some(&config_ini)
            && fs::write(&local_config_ini, config_ini).is_err()
        {
            continue;
        }
        commands.push(ManagedLspCommand {
            command: java_command,
            args: vec![
                "-Declipse.application=org.eclipse.jdt.ls.core.id1".to_string(),
                "-Dosgi.bundles.defaultStartLevel=4".to_string(),
                "-Declipse.product=org.eclipse.jdt.ls.core.product".to_string(),
                "-Dlog.protocol=true".to_string(),
                "-Dlog.level=ALL".to_string(),
                "-DwatchParentProcess=false".to_string(),
                "-Xmx1G".to_string(),
                "--add-modules=ALL-SYSTEM".to_string(),
                "--add-opens".to_string(),
                "java.base/java.util=ALL-UNNAMED".to_string(),
                "--add-opens".to_string(),
                "java.base/java.lang=ALL-UNNAMED".to_string(),
                "-jar".to_string(),
                launcher_jar.to_string_lossy().to_string(),
                "-configuration".to_string(),
                runtime_config.to_string_lossy().to_string(),
                "-data".to_string(),
                workspace_data.to_string_lossy().to_string(),
            ],
            tool_origin: "managed".to_string(),
            tool_source: managed_root_source(&root).to_string(),
            tool_label: "JDTLS".to_string(),
            managed_cache_path: Some(java_root.to_string_lossy().to_string()),
        });
    }

    dedupe(commands)
}

pub(super) fn managed_clangd_commands() -> Vec<ManagedLspCommand> {
    let executable = executable_name("clangd");
    managed_binary_commands_no_args(
        &[
            vec!["clangd".to_string(), executable.clone()],
            vec!["clangd".to_string(), "bin".to_string(), executable],
        ],
        "clangd",
    )
}

fn managed_binary_commands(
    relative_paths: &[Vec<String>],
    tool_label: &str,
) -> Vec<ManagedLspCommand> {
    let mut commands = Vec::new();
    for root in managed_tool_roots() {
        for relative_path in relative_paths {
            let candidate = relative_path
                .iter()
                .fold(root.clone(), |path, segment| path.join(segment));
            if candidate.is_file() {
                let tool_root = root.join(relative_path.first().cloned().unwrap_or_default());
                commands.push(ManagedLspCommand {
                    command: candidate.to_string_lossy().to_string(),
                    args: vec!["--stdio".to_string()],
                    tool_origin: "managed".to_string(),
                    tool_source: managed_root_source(&root).to_string(),
                    tool_label: tool_label.to_string(),
                    managed_cache_path: Some(tool_root.to_string_lossy().to_string()),
                });
            }
        }
    }
    dedupe(commands)
}

fn managed_binary_commands_no_args(
    relative_paths: &[Vec<String>],
    tool_label: &str,
) -> Vec<ManagedLspCommand> {
    let mut commands = Vec::new();
    for root in managed_tool_roots() {
        for relative_path in relative_paths {
            let candidate = relative_path
                .iter()
                .fold(root.clone(), |path, segment| path.join(segment));
            if candidate.is_file() {
                let tool_root = root.join(relative_path.first().cloned().unwrap_or_default());
                commands.push(ManagedLspCommand {
                    command: candidate.to_string_lossy().to_string(),
                    args: Vec::new(),
                    tool_origin: "managed".to_string(),
                    tool_source: managed_root_source(&root).to_string(),
                    tool_label: tool_label.to_string(),
                    managed_cache_path: Some(tool_root.to_string_lossy().to_string()),
                });
            }
        }
    }
    dedupe(commands)
}
