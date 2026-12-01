use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use crate::memory_write_seq::{self, MemoryGeneration};
use crate::shared::{
    canonical_workspace, ensure_path_accessible, ensure_write_path_accessible,
    normalize_relative_path, relative_string, run_blocking_workspace_task,
    sanitize_workspace_path_input,
};

use super::diff::compute_line_change_summary;
use super::memory_write_lease::{MemoryWriteLease, MEMORY_WRITE_CANCELLED, MEMORY_WRITE_EXPIRED};
use super::read::{decode_bounded_memory_text, decode_text_bytes, detect_text_encoding, encode_text_with_encoding};
use super::types::WriteFileResult;
use super::{MAX_PROJECT_MEMORY_BYTES, MAX_WRITE_BYTES};

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(0);
const MEMORY_WRITE_CONFLICT: &str = "memory-write-conflict";
const MEMORY_PATH: &str = ".CodePapr/MEMORY.md";

fn check_memory_write_deadline(deadline_unix_ms: Option<i64>) -> Result<(), String> {
    if let Some(deadline) = deadline_unix_ms {
        if crate::shared::unix_millis()? >= deadline {
            return Err(MEMORY_WRITE_EXPIRED.to_string());
        }
    }
    Ok(())
}

fn is_memory_md_path(relative_path: &str) -> bool {
    let normalized = relative_path
        .replace('\\', "/")
        .trim_start_matches("./")
        .replace("//", "/")
        .trim_end_matches('/')
        .to_ascii_lowercase();
    normalized == ".codepapr/memory.md"
}

/// 不可预测的临时文件名后缀：pid + 自增计数可被工作区内的其它进程预判并
/// 预置符号链接（fs::write 跟随符号链接 → 写穿到任意文件）。混入熵来源：
/// 系统时间纳秒 + /dev/urandom 随机数（失败时降级时间戳）。
fn random_tmp_suffix() -> String {
    let mut entropy: u128 = 0;
    if let Ok(mut f) = fs::File::open("/dev/urandom") {
        use std::io::Read;
        let mut buf = [0u8; 16];
        if f.read_exact(&mut buf).is_ok() {
            entropy = u128::from_le_bytes(buf);
        }
    }
    if entropy == 0 {
        entropy = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
    }
    format!("{entropy:x}")
}

/// 写入临时文件且绝不同时打开符号链接（O_EXCL）：tmp 路径若已被预置为
/// symlink 或任意文件（预测性攻击），创建直接失败，不会写穿到其它路径。
pub(crate) fn write_tmp_file_exclusive(tmp: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    open_tmp_file_exclusive(tmp)?
        .write_all(bytes)
        .map_err(|err| format!("写入临时文件 {} 失败: {err}", tmp.display()))
}

fn open_tmp_file_exclusive(tmp: &Path) -> Result<fs::File, String> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    options
        .open(tmp)
        .map_err(|err| format!("写入临时文件 {} 失败: {err}", tmp.display()))
}

pub(crate) fn lock_memory_directory(workspace: &Path, directory: &Path) -> Result<fs::File, String> {
    lock_memory_directory_for_write(workspace, directory, None)
}

fn lock_memory_directory_for_write(workspace: &Path, directory: &Path, lease: Option<&MemoryWriteLease>) -> Result<fs::File, String> {
    match fs::create_dir(directory) {
        Ok(()) => {}
        Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(err) => return Err(format!("Could not create project memory directory: {err}")),
    }
    memory_directory_lock(workspace, directory, true, lease)?.ok_or("Project memory lock was not created".into())
}

pub(crate) fn lock_existing_memory_directory(workspace: &Path, directory: &Path) -> Result<Option<fs::File>, String> {
    memory_directory_lock(workspace, directory, false, None)
}

fn memory_directory_lock(workspace: &Path, directory: &Path, create: bool, lease: Option<&MemoryWriteLease>) -> Result<Option<fs::File>, String> {
    let metadata = match fs::symlink_metadata(directory) {
        Ok(metadata) => metadata,
        Err(err) if !create && err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Could not access project memory directory: {err}")),
    };
    if !metadata.is_dir() {
        return Err("Invalid project memory directory".into());
    }
    let resolved = fs::canonicalize(directory).map_err(|err| err.to_string())?;
    if !crate::shared::path_is_same_or_child(&resolved, workspace) {
        return Err("Project memory directory is outside the workspace".into());
    }
    // A stable sibling lock serializes compare-and-replace across desktop and CLI hosts.
    // Locking MEMORY.md itself would stop coordinating as soon as it was replaced.
    let lock_path = resolved.join("memory-write.lock");
    match fs::symlink_metadata(&lock_path) {
        Ok(meta) if !meta.is_file() => {
            return Err("Invalid project memory lock file".into());
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("Could not access project memory lock: {err}")),
    }
    let mut options = fs::OpenOptions::new();
    options.read(true).write(create).create(create).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let lock = match options.open(lock_path) {
        Ok(lock) => lock,
        Err(err) if !create && err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Could not open project memory lock: {err}")),
    };
    let metadata = lock.metadata().map_err(|err| err.to_string())?;
    if !metadata.is_file() {
        return Err("Invalid project memory lock file".into());
    }
    if let Some(lease) = lease {
        // An abandoned pre-compaction write should release the blocking
        // worker even if another process still owns the file lock.
        loop {
            lease.check_active()?;
            match lock.try_lock() {
                Ok(()) => return Ok(Some(lock)),
                Err(fs::TryLockError::WouldBlock) => std::thread::sleep(Duration::from_millis(10)),
                Err(fs::TryLockError::Error(err)) => return Err(format!("Could not lock project memory: {err}")),
            }
        }
    }
    let locked = if create { lock.lock() } else { lock.lock_shared() };
    locked.map_err(|err| format!("Could not lock project memory: {err}"))?;
    Ok(Some(lock))
}

fn stage_file(target: &Path, bytes: &[u8], sync: bool) -> Result<PathBuf, String> {
    let sequence = TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp = target.with_extension(format!(
        "{}.{}.{}.{}.tmp",
        target
            .extension()
            .and_then(|ext| ext.to_str())
            .unwrap_or(""),
        std::process::id(),
        sequence,
        random_tmp_suffix()
    ));
    let mut staged = open_tmp_file_exclusive(&tmp)?;
    let written = staged.write_all(bytes).and_then(|()| {
        if sync {
            staged.sync_all()
        } else {
            Ok(())
        }
    });
    drop(staged);
    if let Err(err) = written {
        let _ = fs::remove_file(&tmp);
        return Err(format!("写入临时文件 {} 失败: {err}", tmp.display()));
    }
    Ok(tmp)
}

fn replace_staged_file(
    tmp: &Path,
    target: &Path,
    memory_lock: Option<&mut fs::File>,
    deadline_unix_ms: Option<i64>,
    lease: Option<&MemoryWriteLease>,
) -> Result<Option<MemoryGeneration>, String> {
    let replace = || -> Result<Option<MemoryGeneration>, String> {
        check_memory_write_deadline(deadline_unix_ms)?;
        if let Some(lease) = lease {
            // Cancellation and commit race here, before touching the generation.
            lease.claim_commit()?;
        }
        let generation = if let Some(lock) = memory_lock {
            // Publish before the rename. A guard must leave a trusted commit in
            // place even if this host exits immediately after the rename.
            Some(memory_write_seq::note_trusted_memory_write(lock)
                .map_err(|err| format!("Could not record project memory generation: {err}"))?)
        } else {
            None
        };
        check_memory_write_deadline(deadline_unix_ms)?;
        fs::rename(tmp, target)
            .map_err(|err| format!("写入文件 {} 失败: {err}", target.display()))?;
        Ok(generation)
    };
    let result = replace();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

pub(crate) fn restore_project_memory_bytes(
    target: &Path,
    bytes: &[u8],
    memory_lock: &mut fs::File,
) -> Result<(), String> {
    let tmp = stage_file(target, bytes, true)?;
    replace_staged_file(&tmp, target, Some(memory_lock), None, None).map(|_| ())
}

pub async fn write_text_file(
    workspace_path: String,
    relative_path: String,
    content: String,
) -> Result<WriteFileResult, String> {
    run_blocking_workspace_task(move || {
        write_text_file_impl(workspace_path, relative_path, content)
    })
    .await
}

pub async fn write_text_file_if_memory_unchanged(
    workspace_path: String,
    relative_path: String,
    content: String,
    expected_memory: Option<String>,
    deadline_unix_ms: Option<i64>,
) -> Result<WriteFileResult, String> {
    write_text_file_if_memory_version_matches(
        workspace_path, relative_path, content, expected_memory, None, deadline_unix_ms,
    ).await
}

pub async fn write_text_file_if_memory_version_matches(
    workspace_path: String,
    relative_path: String,
    content: String,
    expected_memory: Option<String>,
    expected_memory_revision: Option<String>,
    deadline_unix_ms: Option<i64>,
) -> Result<WriteFileResult, String> {
    write_text_file_with_memory_lease(
        workspace_path, relative_path, content, expected_memory, expected_memory_revision, deadline_unix_ms, None,
    ).await
}

pub async fn write_text_file_with_memory_lease(
    workspace_path: String,
    relative_path: String,
    content: String,
    expected_memory: Option<String>,
    expected_memory_revision: Option<String>,
    deadline_unix_ms: Option<i64>,
    lease: Option<Arc<MemoryWriteLease>>,
) -> Result<WriteFileResult, String> {
    run_blocking_workspace_task(move || {
        write_text_file_checked(
            workspace_path,
            relative_path,
            content,
            Some(expected_memory),
            expected_memory_revision,
            deadline_unix_ms,
            lease.as_deref(),
        )
    })
    .await
}

pub(crate) fn write_text_file_impl(
    workspace_path: String,
    relative_path: String,
    content: String,
) -> Result<WriteFileResult, String> {
    write_text_file_checked(workspace_path, relative_path, content, None, None, None, None)
}

pub(crate) fn seed_absent_project_memory(workspace: &Path, content: String) -> Result<(), String> {
    let workspace = workspace.to_str().ok_or("Invalid project memory path")?;
    match write_text_file_checked(workspace.into(), MEMORY_PATH.into(), content, Some(None), None, None, None) {
        Ok(_) => Ok(()),
        Err(err) if err == MEMORY_WRITE_CONFLICT => Ok(()),
        Err(err) => Err(err),
    }
}

fn write_text_file_checked(
    workspace_path: String,
    relative_path: String,
    content: String,
    expected_memory: Option<Option<String>>,
    expected_memory_revision: Option<String>,
    deadline_unix_ms: Option<i64>,
    lease: Option<&MemoryWriteLease>,
) -> Result<WriteFileResult, String> {
    if content.len() > MAX_WRITE_BYTES {
        return Err(format!("写入内容超过上限 {MAX_WRITE_BYTES} bytes"));
    }

    let workspace = canonical_workspace(&workspace_path)?;
    let raw = sanitize_workspace_path_input(Some(&relative_path));
    if raw.is_empty() || raw == "." {
        return Err("写入文件路径不能为空".to_string());
    }

    let target = {
        let raw_path = PathBuf::from(&raw);
        if raw_path.is_absolute() {
            raw_path
        } else {
            workspace.join(normalize_relative_path(Some(&raw))?)
        }
    };
    let rel = relative_string(&workspace, &target);
    if let Some(lease) = lease {
        if expected_memory_revision.is_none() || rel != MEMORY_PATH {
            return Err(MEMORY_WRITE_CANCELLED.into());
        }
        lease.start(&workspace, deadline_unix_ms)?;
        lease.check_active()?;
    }
    if expected_memory_revision.is_some() && rel != MEMORY_PATH {
        return Err("Conditional memory revision requires .CodePapr/MEMORY.md".into());
    }
    let is_memory = is_memory_md_path(&rel);
    if is_memory && content.len() > MAX_PROJECT_MEMORY_BYTES {
        return Err(format!("Decoded project memory exceeds {MAX_PROJECT_MEMORY_BYTES} bytes"));
    }
    let parent = target
        .parent()
        .ok_or_else(|| "无法确定目标文件目录".to_string())?;
    let mut memory_lock = if is_memory {
        let lock = lock_memory_directory_for_write(&workspace, parent, lease)?;
        check_memory_write_deadline(deadline_unix_ms)?;
        if let Some(lease) = lease {
            lease.check_active()?;
        }
        match fs::symlink_metadata(&target) {
            Ok(meta) if !meta.is_file() => {
                return Err("Invalid project memory file".into());
            }
            Ok(_) => {}
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(format!("Could not access project memory file: {err}")),
        }
        Some(lock)
    } else if expected_memory.is_some() {
        return Err("Conditional memory write requires .CodePapr/MEMORY.md".to_string());
    } else {
        ensure_write_path_accessible(&workspace, &target)?;
        None
    };
    let existed_before = target.exists();
    // 原文件内容与编码：变更摘要需要解码后的文本；编码用于按原编码回写，
    // 避免编辑 GBK/UTF-16/BOM 文件时静默转码
    let mut expected_bytes = None;
    let (previous_content, original_encoding) = match fs::read(&target) {
        Ok(bytes) => {
            let encoding = detect_text_encoding(&bytes);
            if expected_memory.is_some() {
                expected_bytes = Some(bytes.clone());
            }
            let decoded = decode_text_bytes(bytes);
            if let Some(expected) = &expected_memory {
                if decoded.as_ref().ok() != expected.as_ref() || decoded.is_err() {
                    return Err(MEMORY_WRITE_CONFLICT.to_string());
                }
            }
            (decoded.ok(), encoding)
        }
        Err(err) => {
            if let Some(expected) = &expected_memory {
                if err.kind() != std::io::ErrorKind::NotFound {
                    return Err(format!("Could not read existing project memory: {err}"));
                }
                if expected.is_some() {
                    return Err(MEMORY_WRITE_CONFLICT.to_string());
                }
            }
            (None, None)
        }
    };
    if let Some(expected_revision) = expected_memory_revision {
        let lock = memory_lock.as_mut().ok_or("Conditional memory revision requires .CodePapr/MEMORY.md")?;
        let generation = memory_write_seq::current(lock)
            .map_err(|err| format!("Could not read project memory generation: {err}"))?;
        if expected_revision != memory_write_seq::revision(&workspace, generation, expected_bytes.as_deref()) {
            return Err(MEMORY_WRITE_CONFLICT.to_string());
        }
    }
    fs::create_dir_all(parent).map_err(|err| format!("创建目录失败: {err}"))?;
    let canonical_parent =
        fs::canonicalize(parent).map_err(|err| format!("无法访问目标目录: {err}"))?;
    let canonical_destination = if target.exists() {
        fs::canonicalize(&target).map_err(|err| format!("无法访问目标文件: {err}"))?
    } else {
        canonical_parent
    };
    if is_memory {
        if !crate::shared::path_is_same_or_child(&canonical_destination, &workspace) {
            return Err("Project memory is outside the workspace".into());
        }
    } else {
        ensure_path_accessible(&workspace, &canonical_destination)?;
    }

    let (bytes_to_write, encoding_label) = match original_encoding {
        Some(encoding) => {
            let encoded = encode_text_with_encoding(&content, encoding);
            if is_memory {
                decode_bounded_memory_text(encoded.clone())?;
            }
            (encoded, Some(encoding.label().to_string()))
        }
        None => (content.as_bytes().to_vec(), None),
    };

    let tmp = stage_file(&target, &bytes_to_write, is_memory)?;
    if expected_memory.is_some() {
        let result = match (expected_bytes, fs::read(&target)) {
            (Some(before), Ok(after)) if before == after => Ok(()),
            (None, Err(after)) if after.kind() == std::io::ErrorKind::NotFound => Ok(()),
            (_, Err(err)) if err.kind() != std::io::ErrorKind::NotFound => {
                Err(format!("Could not recheck project memory: {err}"))
            }
            _ => Err(MEMORY_WRITE_CONFLICT.to_string()),
        };
        if let Err(err) = result {
            let _ = fs::remove_file(&tmp);
            return Err(err);
        }
    }
    let generation = replace_staged_file(&tmp, &target, memory_lock.as_mut(), deadline_unix_ms, lease)?;
    let written_revision = generation.map(|generation| memory_write_seq::revision(&workspace, generation, Some(&bytes_to_write)));

    Ok(WriteFileResult {
        path: rel,
        bytes: bytes_to_write.len(),
        encoding: encoding_label,
        change: compute_line_change_summary(existed_before, previous_content.as_deref(), &content),
        written_revision,
    })
}

pub async fn delete_workspace_file(
    workspace_path: String,
    relative_path: String,
) -> Result<bool, String> {
    run_blocking_workspace_task(move || {
        let workspace = canonical_workspace(&workspace_path)?;
        let raw = sanitize_workspace_path_input(Some(&relative_path));
        if raw.is_empty() || raw == "." {
            return Err("删除文件路径不能为空".to_string());
        }

        let target = {
            let raw_path = PathBuf::from(&raw);
            if raw_path.is_absolute() {
                raw_path
            } else {
                workspace.join(normalize_relative_path(Some(&raw))?)
            }
        };
        if !target.exists() {
            return Ok(false);
        }

        ensure_path_accessible(&workspace, &fs::canonicalize(&target).map_err(|err| format!("无法访问目标文件: {err}"))?)?;
        if !target.is_file() {
            return Err("仅支持删除文件".to_string());
        }

        fs::remove_file(&target).map_err(|err| format!("删除文件 {} 失败: {err}", target.display()))?;
        Ok(true)
    }).await
}

pub async fn delete_workspace_dir(
    workspace_path: String,
    relative_path: String,
) -> Result<bool, String> {
    run_blocking_workspace_task(move || {
        let workspace = canonical_workspace(&workspace_path)?;
        let raw = sanitize_workspace_path_input(Some(&relative_path));
        if raw.is_empty() || raw == "." {
            return Err("删除目录路径不能为空".to_string());
        }

        let target = {
            let raw_path = PathBuf::from(&raw);
            if raw_path.is_absolute() {
                raw_path
            } else {
                workspace.join(normalize_relative_path(Some(&raw))?)
            }
        };
        if !target.exists() {
            return Ok(false);
        }
        if !target.is_dir() {
            return Err("仅支持删除目录".to_string());
        }

        let canonical_target =
            fs::canonicalize(&target).map_err(|err| format!("无法访问目标目录: {err}"))?;
        ensure_path_accessible(&workspace, &canonical_target)?;

        fs::remove_dir_all(&target)
            .map_err(|err| format!("删除目录 {} 失败: {err}", target.display()))?;
        Ok(true)
    }).await
}
