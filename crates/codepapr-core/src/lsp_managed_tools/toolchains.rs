use super::archive::install_archive;
use super::commands::{managed_go_commands, managed_rust_commands};
use super::downloads::managed_node_download;
use super::process::{
    format_command_failure, run_command_with_timeout, run_command_with_timeout_owned,
    run_prepared_command_with_timeout,
};
use super::{
    app_data_root, bundled_node_package_installed, bundled_node_package_root, command_exists,
    emit_progress, ensure_executable, executable_name, managed_install_root,
    managed_node_runtime_from_roots, managed_node_runtime_in_root, managed_tool_roots,
    resolve_command_path, ManagedLspProgress, ManagedNodeRuntime, MANAGED_COMMAND_TIMEOUT,
};
use crate::shell::process_tree::background_command;
use std::{
    env, fs,
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) fn ensure_node_lsp_support(
    tool_label: &str,
    package_names: &[&str],
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let install_root = managed_install_root()?;
        let package_root = bundled_node_package_root(&install_root);
        emit_progress(
            reporter,
            "checking",
            tool_label,
            String::new(),
            Some(&package_root),
        );

        let mut managed_runtime = managed_node_runtime_from_roots(&managed_tool_roots());
        if managed_runtime.is_none() && (!command_exists("node") || !command_exists(npm_command()))
        {
            ensure_managed_node_runtime(reporter)?;
            managed_runtime = managed_node_runtime_from_roots(&managed_tool_roots());
        }

        if !command_exists("node") && managed_runtime.is_none() {
            return Err("缺少 Node.js runtime，不能启动托管 Node LSP".to_string());
        }

        // Keep all dependencies in one Node resolution tree. A TypeScript
        // installation from an unrelated root cannot satisfy this server.
        if managed_tool_roots().iter().any(|root| {
            package_names
                .iter()
                .all(|name| bundled_node_package_installed(root, name))
        }) {
            return Ok(());
        }
        let missing = package_names
            .iter()
            .copied()
            .filter(|name| !bundled_node_package_installed(&install_root, name))
            .collect::<Vec<_>>();
        if missing.is_empty() {
            return Ok(());
        }

        emit_progress(
            reporter,
            "downloading",
            tool_label,
            format!("正在安装 {}", missing.join(", ")),
            Some(&package_root),
        );
        run_node_package_install(&package_root, &missing, managed_runtime.as_ref())?;

        let still_missing = package_names
            .iter()
            .copied()
            .filter(|package_name| !bundled_node_package_installed(&install_root, package_name))
            .collect::<Vec<_>>();
        if !still_missing.is_empty() {
            return Err(format!(
                "npm install 已结束，但仍缺少托管 LSP 包: {}",
                still_missing.join(", ")
            ));
        }

        emit_progress(
            reporter,
            "ready",
            tool_label,
            String::new(),
            Some(&package_root),
        );
        Ok(())
    })();

    if let Err(err) = &result {
        let cache_path = managed_install_root()
            .ok()
            .map(|root| bundled_node_package_root(&root));
        emit_progress(
            reporter,
            "failed",
            tool_label,
            err.clone(),
            cache_path.as_deref(),
        );
    }

    result
}

fn ensure_managed_node_runtime(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let install_root = managed_install_root()?;
        let node_root = install_root.join("node-runtime");
        emit_progress(
            reporter,
            "checking",
            "Node.js runtime",
            String::new(),
            Some(&node_root),
        );

        if let Some(runtime) = managed_node_runtime_in_root(&install_root) {
            return ensure_executable(&runtime.command);
        }

        let (url, archive_kind) = managed_node_download()?;
        install_archive(
            &url,
            archive_kind,
            &node_root,
            "node-runtime",
            "Node.js runtime",
            reporter,
        )?;
        let runtime = managed_node_runtime_in_root(&install_root)
            .ok_or_else(|| "托管 Node.js runtime 安装完成，但未找到 node 可执行文件".to_string())?;
        ensure_executable(&runtime.command)
    })();

    if let Err(err) = &result {
        let cache_path = managed_install_root()
            .ok()
            .map(|root| root.join("node-runtime"));
        emit_progress(
            reporter,
            "failed",
            "Node.js runtime",
            err.clone(),
            cache_path.as_deref(),
        );
    }

    result
}

pub(super) fn ensure_rust_support(
    workspace: &Path,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let commands = managed_rust_commands(workspace);
        let cache_path = commands
            .first()
            .and_then(|command| command.managed_cache_path.as_ref().map(PathBuf::from))
            .or_else(app_data_root);
        emit_progress(
            reporter,
            "checking",
            "rust-analyzer",
            String::new(),
            cache_path.as_deref(),
        );

        if !commands.is_empty() {
            return Ok(());
        }

        if !command_exists("rustup") {
            return Err("缺少 rustup，不能自动安装 rust-analyzer".to_string());
        }

        emit_progress(
            reporter,
            "downloading",
            "rust-analyzer",
            "正在安装 rustup component rust-analyzer".to_string(),
            cache_path.as_deref(),
        );
        let output = run_command_with_timeout(
            "rustup",
            &["component", "add", "rust-analyzer"],
            &env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
            MANAGED_COMMAND_TIMEOUT,
        )?;
        if output.status_code != Some(0) {
            return Err(format_command_failure(
                "rustup component add rust-analyzer",
                &output,
            ));
        }
        crate::lsp::refresh_expanded_path();

        if !managed_rust_commands(workspace).is_empty() {
            emit_progress(
                reporter,
                "ready",
                "rust-analyzer",
                String::new(),
                cache_path.as_deref(),
            );
            return Ok(());
        }

        Err("rust-analyzer 安装完成，但未能定位可执行文件".to_string())
    })();

    if let Err(err) = &result {
        emit_progress(
            reporter,
            "failed",
            "rust-analyzer",
            err.clone(),
            app_data_root().as_deref(),
        );
    }

    result
}

pub(super) fn ensure_go_support(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let cache_path = managed_go_commands()
            .first()
            .and_then(|command| command.managed_cache_path.as_ref().map(PathBuf::from))
            .or_else(app_data_root);
        emit_progress(
            reporter,
            "checking",
            "gopls",
            String::new(),
            cache_path.as_deref(),
        );

        if gopls_command_works() || !managed_go_commands().is_empty() {
            return Ok(());
        }

        if let Some(go_path) = resolve_command_path("go") {
            let dest_dir = managed_install_root()?.join("gopls").join("bin");
            fs::create_dir_all(&dest_dir)
                .map_err(|err| format!("创建 gopls 托管目录失败: {err}"))?;
            emit_progress(
                reporter,
                "downloading",
                "gopls",
                "正在通过 go install 安装 gopls".to_string(),
                Some(&dest_dir),
            );
            let go_path = go_path.to_string_lossy();
            let mut go = background_command(go_path.as_ref());
            go.env("GOBIN", &dest_dir);
            let install_output = run_prepared_command_with_timeout(
                go,
                go_path.as_ref(),
                &["install", "golang.org/x/tools/gopls@latest"],
                &dest_dir,
                MANAGED_COMMAND_TIMEOUT,
            )?;
            if install_output.status_code != Some(0) {
                return Err(format_command_failure("go install gopls", &install_output));
            }

            if dest_dir.join(executable_name("gopls")).is_file() {
                emit_progress(reporter, "ready", "gopls", String::new(), Some(&dest_dir));
                return Ok(());
            }
            return Err("gopls 安装完成，但托管目录中找不到可执行文件".to_string());
        }

        Err(
            "gopls 不可用，请安装 Go 工具链后运行 go install golang.org/x/tools/gopls@latest"
                .to_string(),
        )
    })();

    if let Err(err) = &result {
        emit_progress(
            reporter,
            "failed",
            "gopls",
            err.clone(),
            app_data_root().as_deref(),
        );
    }

    result
}

fn gopls_command_works() -> bool {
    if !command_exists("gopls") {
        return false;
    }

    run_command_with_timeout(
        "gopls",
        &["version"],
        &env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        Duration::from_secs(10),
    )
    .map(|output| output.status_code == Some(0))
    .unwrap_or(false)
}

fn npm_command() -> &'static str {
    if cfg!(windows) {
        "npm.cmd"
    } else {
        "npm"
    }
}

fn run_node_package_install(
    root: &Path,
    package_names: &[&str],
    managed_runtime: Option<&ManagedNodeRuntime>,
) -> Result<(), String> {
    if package_names.is_empty() {
        return Ok(());
    }

    fs::create_dir_all(root).map_err(|err| format!("创建托管 Node 包目录失败: {err}"))?;
    let package_json = root.join("package.json");
    if !package_json.is_file() {
        fs::write(
            &package_json,
            r#"{"name":"codepapr-managed-node-packages","private":true}"#,
        )
        .map_err(|err| format!("写入托管 Node package.json 失败: {err}"))?;
    }

    if let Some(runtime) = managed_runtime {
        if let Some(npm_cli) = &runtime.npm_cli {
            let mut args = vec![
                npm_cli.to_string_lossy().to_string(),
                "install".to_string(),
                "--no-audit".to_string(),
                "--no-fund".to_string(),
                "--omit=dev".to_string(),
            ];
            args.extend(package_names.iter().map(|name| (*name).to_string()));
            let output = run_command_with_timeout_owned(
                &runtime.command.to_string_lossy(),
                &args,
                root,
                MANAGED_COMMAND_TIMEOUT,
            )?;
            if output.status_code != Some(0) {
                return Err(format_command_failure("node npm-cli.js install", &output));
            }
            return Ok(());
        }
    }

    if !command_exists(npm_command()) {
        return Err("缺少 npm，不能安装托管 Node LSP 包".to_string());
    }

    let mut args = vec![
        "install".to_string(),
        "--no-audit".to_string(),
        "--no-fund".to_string(),
        "--omit=dev".to_string(),
    ];
    args.extend(package_names.iter().map(|name| (*name).to_string()));
    let output =
        run_command_with_timeout_owned(npm_command(), &args, root, MANAGED_COMMAND_TIMEOUT)?;
    if output.status_code != Some(0) {
        return Err(format_command_failure("npm install", &output));
    }

    Ok(())
}
