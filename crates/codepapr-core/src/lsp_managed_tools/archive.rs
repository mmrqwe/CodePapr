use super::{
    emit_progress, ensure_executable, executable_name, monotonic_nanos, ArchiveKind,
    ManagedLspProgress, MANAGED_DOWNLOAD_TIMEOUT, MAX_EXTRACTED_ENTRIES, MAX_EXTRACTED_TOTAL_BYTES,
    MAX_MANAGED_DOWNLOAD_BYTES,
};
use flate2::read::GzDecoder;
use reqwest::blocking::Client;
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tar::Archive;
use xz2::read::XzDecoder;
use zip::ZipArchive;

pub(super) fn install_archive(
    url: &str,
    archive_kind: ArchiveKind,
    destination: &Path,
    label: &str,
    tool_label: &str,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| format!("无法确定 {label} 安装目录"))?;
    fs::create_dir_all(parent).map_err(|err| format!("创建 {label} 安装目录失败: {err}"))?;

    let unique = format!("{}-{}", std::process::id(), monotonic_nanos());
    let archive_path = parent.join(format!(".{label}-{unique}.download"));
    let stage_root = parent.join(format!(".{label}-{unique}.stage"));

    let install_result = (|| {
        emit_progress(
            reporter,
            "downloading",
            tool_label,
            String::new(),
            Some(destination),
        );
        download_to_file(url, &archive_path)?;
        // 解压前强校验：哈希不匹配直接中止（临时文件由下方统一清理）。
        let verification = crate::download_verification::verify_download(url, &archive_path)
            .map_err(|err| format!("{label} 下载校验失败，已中止安装: {err}"))?;
        log_verification(tool_label, url, &verification);
        fs::create_dir_all(&stage_root)
            .map_err(|err| format!("创建 {label} 暂存目录失败: {err}"))?;
        emit_progress(
            reporter,
            "extracting",
            tool_label,
            String::new(),
            Some(destination),
        );
        extract_archive(&archive_path, archive_kind, &stage_root)?;
        let extracted_root = select_extracted_root(&stage_root)?;
        if destination.exists() {
            fs::remove_dir_all(destination)
                .map_err(|err| format!("清理旧的 {label} 目录失败: {err}"))?;
        }
        if extracted_root == stage_root {
            fs::rename(&stage_root, destination)
                .map_err(|err| format!("写入 {label} 目录失败: {err}"))?;
        } else {
            fs::rename(&extracted_root, destination)
                .map_err(|err| format!("写入 {label} 目录失败: {err}"))?;
            let _ = fs::remove_dir_all(&stage_root);
        }
        write_install_manifest(destination, tool_label, url, &verification);
        emit_progress(
            reporter,
            "ready",
            tool_label,
            String::new(),
            Some(destination),
        );
        Ok(())
    })();

    let _ = fs::remove_file(&archive_path);
    let _ = fs::remove_dir_all(&stage_root);
    install_result
}

/// 下载单个二进制文件（marksman 等无压缩包发布的工具），同样执行强校验。
pub(super) fn install_single_binary(
    url: &str,
    destination_root: &Path,
    binary_name: &str,
    tool_label: &str,
    reporter: Option<&dyn Fn(ManagedLspProgress)>,
) -> Result<(), String> {
    fs::create_dir_all(destination_root)
        .map_err(|err| format!("创建 {tool_label} 安装目录失败: {err}"))?;

    let unique = format!("{}-{}", std::process::id(), monotonic_nanos());
    let download_path = destination_root.join(format!(".{binary_name}-{unique}.download"));

    let install_result = (|| {
        emit_progress(
            reporter,
            "downloading",
            tool_label,
            String::new(),
            Some(destination_root),
        );
        download_to_file(url, &download_path)?;
        let verification = crate::download_verification::verify_download(url, &download_path)
            .map_err(|err| format!("{tool_label} 下载校验失败，已中止安装: {err}"))?;
        log_verification(tool_label, url, &verification);

        let bin_dir = destination_root.join("bin");
        fs::create_dir_all(&bin_dir)
            .map_err(|err| format!("创建 {tool_label} bin 目录失败: {err}"))?;
        let dest = bin_dir.join(executable_name(binary_name));
        if dest.exists() {
            fs::remove_file(&dest)
                .map_err(|err| format!("清理旧的 {tool_label} 二进制失败: {err}"))?;
        }
        fs::rename(&download_path, &dest)
            .map_err(|err| format!("写入 {tool_label} 二进制失败: {err}"))?;
        ensure_executable(&dest)?;
        write_install_manifest(destination_root, tool_label, url, &verification);
        emit_progress(
            reporter,
            "ready",
            tool_label,
            String::new(),
            Some(destination_root),
        );
        Ok(())
    })();

    let _ = fs::remove_file(&download_path);
    install_result
}

fn log_verification(
    tool_label: &str,
    url: &str,
    outcome: &crate::download_verification::VerificationOutcome,
) {
    match outcome {
        crate::download_verification::VerificationOutcome::Verified { .. } => {
            eprintln!("[managed-lsp] {tool_label} {}", outcome.description());
        }
        _ => {
            eprintln!(
                "[managed-lsp] 警告: {tool_label} {url} {}",
                outcome.description()
            );
        }
    }
}

/// 记录安装来源与校验信息，便于事后审计（版本、来源、哈希、安装时间）。
fn write_install_manifest(
    install_root: &Path,
    tool_label: &str,
    url: &str,
    outcome: &crate::download_verification::VerificationOutcome,
) {
    let (verified, source, sha256) = match outcome {
        crate::download_verification::VerificationOutcome::Verified { source, .. } => {
            (true, source.to_string(), String::new())
        }
        crate::download_verification::VerificationOutcome::NoChecksumSource { computed_sha256 } => {
            (false, String::new(), computed_sha256.clone())
        }
        crate::download_verification::VerificationOutcome::ChecksumUnavailable {
            computed_sha256,
            ..
        } => (false, String::new(), computed_sha256.clone()),
    };
    let manifest = serde_json::json!({
        "tool": tool_label,
        "url": url,
        "verified": verified,
        "verificationSource": source,
        "sha256": sha256,
        "installedAt": std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0),
    });
    let path = install_root.join(".codepapr-install-manifest.json");
    let _ = fs::write(
        path,
        serde_json::to_vec_pretty(&manifest).unwrap_or_default(),
    );
}

fn download_to_file(url: &str, target: &Path) -> Result<(), String> {
    let client = Client::builder()
        .timeout(MANAGED_DOWNLOAD_TIMEOUT)
        .user_agent("CodePapr/0.1")
        .redirect(reqwest::redirect::Policy::limited(10))
        .build()
        .map_err(|err| format!("初始化托管 LSP 下载客户端失败: {err}"))?;

    let mut response = client
        .get(url)
        .send()
        .map_err(|err| format!("下载托管 LSP 资源失败: {err}"))?;
    let status = response.status();
    if !status.is_success() {
        return Err(format!("下载托管 LSP 资源失败: HTTP {status}"));
    }

    if let Some(length) = response.content_length() {
        if length > MAX_MANAGED_DOWNLOAD_BYTES as u64 {
            return Err(format!(
                "托管 LSP 下载体积超过上限 {MAX_MANAGED_DOWNLOAD_BYTES} bytes"
            ));
        }
    }

    let mut file =
        fs::File::create(target).map_err(|err| format!("创建托管 LSP 下载文件失败: {err}"))?;
    let mut downloaded = 0_usize;
    let mut buffer = [0_u8; 16 * 1024];
    loop {
        let read = response
            .read(&mut buffer)
            .map_err(|err| format!("读取托管 LSP 下载响应失败: {err}"))?;
        if read == 0 {
            break;
        }

        downloaded += read;
        if downloaded > MAX_MANAGED_DOWNLOAD_BYTES {
            return Err(format!(
                "托管 LSP 下载体积超过上限 {MAX_MANAGED_DOWNLOAD_BYTES} bytes"
            ));
        }

        file.write_all(&buffer[..read])
            .map_err(|err| format!("写入托管 LSP 下载文件失败: {err}"))?;
    }

    Ok(())
}

pub(super) fn extract_archive(
    archive_path: &Path,
    archive_kind: ArchiveKind,
    destination: &Path,
) -> Result<(), String> {
    match archive_kind {
        ArchiveKind::TarGz => extract_tar_gz(archive_path, destination),
        ArchiveKind::TarXz => extract_tar_xz(archive_path, destination),
        ArchiveKind::Zip => extract_zip(archive_path, destination),
    }
}

fn extract_tar_gz(archive_path: &Path, destination: &Path) -> Result<(), String> {
    let archive_file =
        fs::File::open(archive_path).map_err(|err| format!("打开 tar.gz 归档失败: {err}"))?;
    let decoder = GzDecoder::new(archive_file);
    extract_tar_entries(Archive::new(decoder), archive_path, destination)
}

fn extract_tar_xz(archive_path: &Path, destination: &Path) -> Result<(), String> {
    let archive_file =
        fs::File::open(archive_path).map_err(|err| format!("打开 tar.xz 归档失败: {err}"))?;
    let decoder = XzDecoder::new(archive_file);
    extract_tar_entries(Archive::new(decoder), archive_path, destination)
}

/// 逐条目解压 tar 归档，施加安全限制：
/// - `unpack_in` 保证路径与符号链接/硬链接目标不逃逸出目标目录；
/// - 条目总数与解压后总体积受限，防止解压炸弹。
fn extract_tar_entries<R: Read>(
    mut archive: Archive<R>,
    archive_path: &Path,
    destination: &Path,
) -> Result<(), String> {
    let mut entry_count = 0_usize;
    let mut total_bytes = 0_u64;

    let entries = archive
        .entries()
        .map_err(|err| format!("读取 tar 归档条目失败 ({}): {err}", archive_path.display()))?;
    for entry in entries {
        let mut entry = entry
            .map_err(|err| format!("读取 tar 归档条目失败 ({}): {err}", archive_path.display()))?;

        entry_count += 1;
        if entry_count > MAX_EXTRACTED_ENTRIES {
            return Err(format!(
                "tar 归档条目数超过上限 {MAX_EXTRACTED_ENTRIES} ({})",
                archive_path.display()
            ));
        }
        let size = entry.header().size().unwrap_or(0);
        total_bytes = total_bytes.saturating_add(size);
        if total_bytes > MAX_EXTRACTED_TOTAL_BYTES {
            return Err(format!(
                "tar 归档解压体积超过上限 {MAX_EXTRACTED_TOTAL_BYTES} bytes ({})",
                archive_path.display()
            ));
        }

        let unpacked = entry
            .unpack_in(destination)
            .map_err(|err| format!("解压 tar 归档条目失败 ({}): {err}", archive_path.display()))?;
        if !unpacked {
            return Err(format!(
                "tar 归档包含非法路径条目，已拒绝解压 ({})",
                archive_path.display()
            ));
        }
    }

    Ok(())
}

pub(super) fn extract_zip(archive_path: &Path, destination: &Path) -> Result<(), String> {
    let archive_file =
        fs::File::open(archive_path).map_err(|err| format!("打开 zip 归档失败: {err}"))?;
    let mut archive =
        ZipArchive::new(archive_file).map_err(|err| format!("解析 zip 归档失败: {err}"))?;

    let mut entry_count = 0_usize;
    let mut total_bytes = 0_u64;

    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|err| format!("读取 zip 条目失败: {err}"))?;

        entry_count += 1;
        if entry_count > MAX_EXTRACTED_ENTRIES {
            return Err(format!(
                "zip 归档条目数超过上限 {MAX_EXTRACTED_ENTRIES} ({})",
                archive_path.display()
            ));
        }
        total_bytes = total_bytes.saturating_add(entry.size());
        if total_bytes > MAX_EXTRACTED_TOTAL_BYTES {
            return Err(format!(
                "zip 归档解压体积超过上限 {MAX_EXTRACTED_TOTAL_BYTES} bytes ({})",
                archive_path.display()
            ));
        }

        // enclosed_name 拒绝绝对路径与 `..` 组件；非法条目直接报错而非跳过。
        let Some(entry_path) = entry.enclosed_name().map(|path| path.to_path_buf()) else {
            return Err(format!(
                "zip 归档包含非法路径条目，已拒绝解压 ({})",
                archive_path.display()
            ));
        };
        let target = destination.join(entry_path);
        if entry.is_dir() {
            fs::create_dir_all(&target).map_err(|err| format!("创建 zip 目录失败: {err}"))?;
            continue;
        }

        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|err| format!("创建 zip 父目录失败: {err}"))?;
        }

        let mut file =
            fs::File::create(&target).map_err(|err| format!("创建 zip 文件失败: {err}"))?;
        std::io::copy(&mut entry, &mut file).map_err(|err| format!("写入 zip 文件失败: {err}"))?;

        #[cfg(unix)]
        if let Some(mode) = entry.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&target, fs::Permissions::from_mode(mode));
        }
    }

    Ok(())
}

fn select_extracted_root(stage_root: &Path) -> Result<PathBuf, String> {
    let entries = fs::read_dir(stage_root)
        .map_err(|err| format!("读取托管 LSP 暂存目录失败: {err}"))?
        .filter_map(|entry| entry.ok())
        .collect::<Vec<_>>();
    if entries.len() == 1 {
        let path = entries[0].path();
        if path.is_dir() {
            return Ok(path);
        }
    }
    Ok(stage_root.to_path_buf())
}
