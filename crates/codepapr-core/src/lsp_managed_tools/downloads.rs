use super::{ArchiveKind, CLANGD_VERSION, JAVA_RUNTIME_VERSION, MARKSMAN_VERSION, SQLS_VERSION};
use crate::download_verification::NODE_RUNTIME_VERSION;

pub(super) fn managed_sqls_download() -> Result<(String, ArchiveKind), String> {
    // sqls 官方仅提供 x86_64 构建：macOS ARM 经 Rosetta 运行；Linux ARM 无可用构建。
    let os = if cfg!(target_os = "macos") {
        "darwin"
    } else if cfg!(target_os = "linux") {
        if cfg!(target_arch = "aarch64") {
            return Err("sqls 官方未提供 Linux ARM64 构建，请手动安装 sqls".to_string());
        }
        "linux"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        return Err("当前平台不支持 sqls 下载".to_string());
    };
    Ok((
        format!(
            "https://github.com/sqls-server/sqls/releases/download/v{SQLS_VERSION}/sqls-{os}-{SQLS_VERSION}.zip"
        ),
        ArchiveKind::Zip,
    ))
}

pub(super) fn managed_marksman_url() -> Result<String, String> {
    // marksman 自 2024-12 起以裸二进制发布（无压缩包）；linux 用 musl 静态构建，
    // 兼容任意发行版。macOS 为 universal binary。URL 与锁定清单一一对应。
    let name = if cfg!(target_os = "macos") {
        "marksman-macos".to_string()
    } else if cfg!(target_os = "linux") {
        let arch = if cfg!(target_arch = "aarch64") {
            "arm64"
        } else {
            "x64"
        };
        format!("marksman-linux-musl-{arch}")
    } else if cfg!(target_os = "windows") {
        "marksman.exe".to_string()
    } else {
        return Err("当前平台不支持 marksman 下载".to_string());
    };
    Ok(format!(
        "https://github.com/artempyanykh/marksman/releases/download/{MARKSMAN_VERSION}/{name}"
    ))
}

pub(super) fn managed_java_download() -> Result<(String, ArchiveKind), String> {
    let os = if cfg!(target_os = "macos") {
        "mac"
    } else if cfg!(target_os = "linux") {
        "linux"
    } else if cfg!(target_os = "windows") {
        "windows"
    } else {
        return Err("当前平台暂不支持托管 Java runtime 下载".to_string());
    };

    let arch = if cfg!(target_arch = "aarch64") {
        "aarch64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        return Err("当前架构暂不支持托管 Java runtime 下载".to_string());
    };

    let archive_kind = if cfg!(target_os = "windows") {
        ArchiveKind::Zip
    } else {
        ArchiveKind::TarGz
    };

    Ok((
        format!(
            "https://api.adoptium.net/v3/binary/latest/{JAVA_RUNTIME_VERSION}/ga/{os}/{arch}/jre/hotspot/normal/eclipse"
        ),
        archive_kind,
    ))
}

pub(super) fn managed_clangd_download() -> Result<(String, ArchiveKind), String> {
    let platform = if cfg!(target_os = "macos") {
        "mac"
    } else if cfg!(target_os = "linux") {
        if !cfg!(target_arch = "x86_64") {
            return Err("当前 Linux 架构暂不支持托管 clangd 下载".to_string());
        }
        "linux"
    } else if cfg!(target_os = "windows") {
        if !cfg!(target_arch = "x86_64") {
            return Err("当前 Windows 架构暂不支持托管 clangd 下载".to_string());
        }
        "windows"
    } else {
        return Err("当前平台暂不支持托管 clangd 下载".to_string());
    };

    Ok((
        format!(
            "https://github.com/clangd/clangd/releases/download/{CLANGD_VERSION}/clangd-{platform}-{CLANGD_VERSION}.zip"
        ),
        ArchiveKind::Zip,
    ))
}

pub(super) fn managed_node_download() -> Result<(String, ArchiveKind), String> {
    let (platform, archive_kind) = if cfg!(target_os = "macos") {
        ("darwin", ArchiveKind::TarGz)
    } else if cfg!(target_os = "linux") {
        ("linux", ArchiveKind::TarXz)
    } else if cfg!(target_os = "windows") {
        ("win", ArchiveKind::Zip)
    } else {
        return Err("当前平台暂不支持托管 Node.js runtime 下载".to_string());
    };

    let arch = if cfg!(target_arch = "aarch64") {
        "arm64"
    } else if cfg!(target_arch = "x86_64") {
        "x64"
    } else {
        return Err("当前架构暂不支持托管 Node.js runtime 下载".to_string());
    };

    let extension = match archive_kind {
        ArchiveKind::TarGz => "tar.gz",
        ArchiveKind::TarXz => "tar.xz",
        ArchiveKind::Zip => "zip",
    };

    Ok((
        format!(
            "https://nodejs.org/dist/{NODE_RUNTIME_VERSION}/node-{NODE_RUNTIME_VERSION}-{platform}-{arch}.{extension}"
        ),
        archive_kind,
    ))
}
