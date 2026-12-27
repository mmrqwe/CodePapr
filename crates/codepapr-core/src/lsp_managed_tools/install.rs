use super::archive::{install_archive, install_single_binary};
use super::commands::{
    managed_csharp_commands, managed_markdown_commands, managed_sql_commands,
    managed_swift_commands,
};
use super::downloads::{
    managed_clangd_download, managed_java_download, managed_marksman_url, managed_sqls_download,
};
use super::process::run_command_with_timeout;
use super::{
    app_data_root, command_exists, dotnet_binary, emit_progress, ensure_executable,
    executable_name, find_in_path_or_dotnet_tools, find_jdtls_launcher, find_managed_tool,
    managed_install_root, managed_java_executable, ArchiveKind, ManagedLspProgress,
    JDTLS_DOWNLOAD_URL, MANAGED_COMMAND_TIMEOUT,
};
use std::{
    fs,
    path::{Path, PathBuf},
    time::Duration,
};

pub(super) fn ensure_java_support(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let install_root = managed_install_root()?;
        let java_root = install_root.join("java");
        let jdtls_root = java_root.join("jdtls");
        let jre_root = java_root.join("jre");

        emit_progress(
            reporter,
            "checking",
            "Java LSP",
            String::new(),
            Some(&java_root),
        );

        if find_jdtls_launcher(&jdtls_root).is_none() {
            install_archive(
                JDTLS_DOWNLOAD_URL,
                ArchiveKind::TarGz,
                &jdtls_root,
                "jdtls",
                "JDTLS",
                reporter,
            )?;
        }

        if managed_java_executable(&java_root).is_none() {
            let (url, archive_kind) = managed_java_download()?;
            install_archive(
                &url,
                archive_kind,
                &jre_root,
                "jre",
                "Temurin JRE",
                reporter,
            )?;
            let java_executable = managed_java_executable(&java_root).ok_or_else(|| {
                "托管 Java runtime 安装完成，但未找到 java 可执行文件".to_string()
            })?;
            ensure_executable(&java_executable)?;
        }

        Ok(())
    })();

    if let Err(err) = &result {
        let cache_path = managed_install_root().ok().map(|root| root.join("java"));
        emit_progress(
            reporter,
            "failed",
            "Java LSP",
            err.clone(),
            cache_path.as_deref(),
        );
    }

    result
}

pub(super) fn ensure_csharp_support(
    workspace: &Path,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let cache_path = managed_csharp_commands()
        .first()
        .and_then(|command| command.managed_cache_path.as_ref().map(PathBuf::from))
        .or_else(app_data_root);

    let has_csproj = std::fs::read_dir(workspace)
        .map(|entries| {
            entries.filter_map(|e| e.ok()).any(|entry| {
                entry
                    .path()
                    .extension()
                    .is_some_and(|ext| ext == "csproj" || ext == "sln")
            })
        })
        .unwrap_or(false);

    if has_csproj {
        let assets = workspace.join("obj").join("project.assets.json");
        if !assets.is_file() {
            emit_progress(
                reporter,
                "checking",
                "NuGet restore",
                "正在恢复 NuGet 包...".to_string(),
                cache_path.as_deref(),
            );
            // 必须走 run_command_with_timeout：裸 .output() 无超时，
            // dotnet 挂起（网络/nuget 源异常）会永久楔死 LSP 启动链路。
            let restore = run_command_with_timeout(
                dotnet_binary(),
                &["restore"],
                workspace,
                MANAGED_COMMAND_TIMEOUT,
            );
            match restore {
                Ok(output) if output.status_code == Some(0) && !output.timed_out => {
                    emit_progress(
                        reporter,
                        "ready",
                        "NuGet restore",
                        "NuGet 包恢复完成".to_string(),
                        cache_path.as_deref(),
                    );
                }
                Ok(output) => {
                    let msg = format!("dotnet restore 失败: {}", output.stderr.trim());
                    emit_progress(
                        reporter,
                        "failed",
                        "NuGet restore",
                        msg,
                        cache_path.as_deref(),
                    );
                }
                Err(e) => {
                    emit_progress(
                        reporter,
                        "failed",
                        "NuGet restore",
                        format!("无法运行 dotnet restore: {e}"),
                        cache_path.as_deref(),
                    );
                }
            }
        }
    }

    let has_csharp_ls = find_in_path_or_dotnet_tools("csharp-ls").is_some();

    if has_csharp_ls
        || (cfg!(windows) && find_managed_tool(&["csharp-ls", "csharp-ls.exe"]).is_some())
    {
        return Ok(());
    }

    if command_exists(dotnet_binary()) {
        emit_progress(
            reporter,
            "checking",
            "csharp-ls",
            "正在安装 csharp-ls...".to_string(),
            cache_path.as_deref(),
        );

        // 同样必须有超时：tool install/update 依赖网络（nuget.org），
        // 受限网络下裸阻塞调用可永久卡死 LSP 启动链路。
        let install_output = run_command_with_timeout(
            dotnet_binary(),
            &["tool", "install", "--global", "csharp-ls"],
            workspace,
            MANAGED_COMMAND_TIMEOUT,
        );

        let install_succeeded = install_output
            .as_ref()
            .is_ok_and(|o| o.status_code == Some(0) && !o.timed_out);
        let already_installed = install_output
            .as_ref()
            .is_ok_and(|o| o.stderr.contains("already installed"));

        if already_installed {
            let _ = run_command_with_timeout(
                dotnet_binary(),
                &["tool", "update", "--global", "csharp-ls"],
                workspace,
                MANAGED_COMMAND_TIMEOUT,
            );
        }

        if install_succeeded || already_installed {
            crate::lsp::refresh_expanded_path();
        }

        if find_in_path_or_dotnet_tools("csharp-ls").is_some() {
            emit_progress(
                reporter,
                "ready",
                "csharp-ls",
                String::new(),
                cache_path.as_deref(),
            );
            return Ok(());
        }
    }

    if !managed_csharp_commands().is_empty() {
        return Ok(());
    }

    let err =
        "C# 语言服务不可用，请安装 .NET SDK 或 dotnet tool install --global csharp-ls".to_string();
    emit_progress(
        reporter,
        "failed",
        "C# analyzer",
        err.clone(),
        cache_path.as_deref(),
    );
    Err(err)
}

pub(super) fn ensure_swift_support(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    emit_progress(reporter, "checking", "sourcekit-lsp", String::new(), None);
    if !managed_swift_commands().is_empty() {
        return Ok(());
    }
    Err("sourcekit-lsp 不可用。macOS 请安装 Xcode，Windows 或 Linux 请安装 Swift 工具链并将其 bin 目录加入 PATH。".to_string())
}

pub(super) fn ensure_sql_support(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let cache_path = managed_sql_commands()
            .first()
            .and_then(|c| c.managed_cache_path.as_ref().map(PathBuf::from))
            .or_else(app_data_root);
        emit_progress(
            reporter,
            "checking",
            "sqls",
            String::new(),
            cache_path.as_deref(),
        );

        if sqls_command_works() || !managed_sql_commands().is_empty() {
            return Ok(());
        }

        let install_root = managed_install_root()?;
        let sqls_root = install_root.join("sqls");
        let (url, archive_kind) = managed_sqls_download()?;
        install_archive(&url, archive_kind, &sqls_root, "sqls", "sqls", reporter)?;

        let bin_dir = sqls_root.join("bin");
        fs::create_dir_all(&bin_dir).map_err(|e| format!("创建 sqls bin 目录失败: {e}"))?;
        if let Some(binary) = find_extracted_binary(&sqls_root, "sqls") {
            let dest = bin_dir.join(executable_name("sqls"));
            fs::rename(&binary, &dest).map_err(|e| format!("移动 sqls 失败: {e}"))?;
            ensure_executable(&dest)?;
        }

        if sqls_command_works() || !managed_sql_commands().is_empty() {
            return Ok(());
        }

        Err("sqls 安装完成但不可用".to_string())
    })();

    if let Err(err) = &result {
        emit_progress(
            reporter,
            "failed",
            "sqls",
            err.clone(),
            app_data_root().as_deref(),
        );
    }
    result
}

pub(super) fn ensure_markdown_support(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let cache_path = managed_markdown_commands()
            .first()
            .and_then(|c| c.managed_cache_path.as_ref().map(PathBuf::from))
            .or_else(app_data_root);
        emit_progress(
            reporter,
            "checking",
            "marksman",
            String::new(),
            cache_path.as_deref(),
        );

        if marksman_command_works() || !managed_markdown_commands().is_empty() {
            return Ok(());
        }

        let install_root = managed_install_root()?;
        let marksman_root = install_root.join("marksman");
        let url = managed_marksman_url()?;
        install_single_binary(&url, &marksman_root, "marksman", "marksman", reporter)?;

        if marksman_command_works() || !managed_markdown_commands().is_empty() {
            return Ok(());
        }

        Err("marksman 安装完成但不可用".to_string())
    })();

    if let Err(err) = &result {
        emit_progress(
            reporter,
            "failed",
            "marksman",
            err.clone(),
            app_data_root().as_deref(),
        );
    }
    result
}

fn find_extracted_binary(root: &Path, name: &str) -> Option<PathBuf> {
    let exe = executable_name(name);
    let mut stack = vec![root.to_path_buf()];
    while let Some(dir) = stack.pop() {
        if let Ok(entries) = std::fs::read_dir(&dir) {
            for entry in entries.filter_map(|e| e.ok()) {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else if path
                    .file_name()
                    .map(|n| n.to_string_lossy() == exe.as_str())
                    .unwrap_or(false)
                {
                    return Some(path);
                }
            }
        }
    }
    None
}

fn sqls_command_works() -> bool {
    command_exists("sqls")
        && run_command_with_timeout(
            "sqls",
            &["--version"],
            &std::env::current_dir().unwrap_or_default(),
            Duration::from_secs(10),
        )
        .map(|o| o.status_code == Some(0))
        .unwrap_or(false)
}

fn marksman_command_works() -> bool {
    command_exists("marksman")
        && run_command_with_timeout(
            "marksman",
            &["--version"],
            &std::env::current_dir().unwrap_or_default(),
            Duration::from_secs(10),
        )
        .map(|o| o.status_code == Some(0))
        .unwrap_or(false)
}

pub(super) fn ensure_clangd_support(
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let result: Result<(), String> = (|| {
        let install_root = managed_install_root()?;
        let clangd_root = install_root.join("clangd");
        let executable = clangd_root.join("bin").join(executable_name("clangd"));
        emit_progress(
            reporter,
            "checking",
            "clangd",
            String::new(),
            Some(&clangd_root),
        );
        if executable.is_file() {
            return Ok(());
        }

        let (url, archive_kind) = managed_clangd_download()?;
        install_archive(
            &url,
            archive_kind,
            &clangd_root,
            "clangd",
            "clangd",
            reporter,
        )?;
        let executable = clangd_root.join("bin").join(executable_name("clangd"));
        if !executable.is_file() {
            return Err("托管 clangd 安装完成，但未找到 clangd 可执行文件".to_string());
        }
        ensure_executable(&executable)
    })();

    if let Err(err) = &result {
        let cache_path = managed_install_root().ok().map(|root| root.join("clangd"));
        emit_progress(
            reporter,
            "failed",
            "clangd",
            err.clone(),
            cache_path.as_deref(),
        );
    }

    result
}
