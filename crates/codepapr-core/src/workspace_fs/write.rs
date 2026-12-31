use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{atomic::{AtomicBool, Ordering}, Arc};
use std::time::Duration;

use crate::memory_write_seq::{self, MemoryGeneration};
pub(crate) use crate::shared::atomic_write::reject_file_symlink;
pub(super) use crate::shared::atomic_write::write_tmp_file_exclusive;
use crate::shared::atomic_write::StagedFile;
use crate::shared::{
    canonical_workspace, ensure_path_accessible, ensure_write_path_accessible,
    normalize_relative_path, relative_string, run_blocking_workspace_task,
    sanitize_workspace_path_input,
};

use super::diff::compute_line_change_summary;
use super::memory_write_lease::{MemoryWriteLease, MEMORY_WRITE_CANCELLED, MEMORY_WRITE_EXPIRED};
use super::read::{decode_bounded_memory_text, decode_for_write, encode_text_with_encoding};
use super::types::WriteFileResult;
use super::{MAX_PROJECT_MEMORY_BYTES, MAX_READ_BYTES, MAX_WRITE_BYTES};

const MEMORY_WRITE_CONFLICT: &str = "memory-write-conflict";
const FILE_WRITE_CONFLICT: &str = "FILE_WRITE_CONFLICT: 文件已改变，请重新读取后再操作";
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

pub(crate) fn lock_memory_directory(workspace: &Path, directory: &Path) -> Result<fs::File, String> {
    lock_memory_directory_for_write(workspace, directory, None)
}

fn lock_memory_directory_for_write(workspace: &Path, directory: &Path, lease: Option<&MemoryWriteLease>) -> Result<fs::File, String> {
    memory_directory_lock(workspace, directory, true, lease)?.ok_or("Project memory lock was not created".into())
}

pub(crate) fn lock_existing_memory_directory(workspace: &Path, directory: &Path) -> Result<Option<fs::File>, String> {
    memory_directory_lock(workspace, directory, false, None)
}

/// Keep locks on stable siblings. Locking the destination itself would stop
/// coordinating as soon as it was replaced. Never follow a linked lock file.
pub(crate) fn open_write_lock(workspace: &Path, directory: &Path, name: &str, create: bool) -> Result<Option<fs::File>, String> {
    if create {
        match fs::create_dir(directory) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(format!("Could not create project lock directory: {err}")),
        }
    }
    let metadata = match fs::symlink_metadata(directory) {
        Ok(metadata) => metadata,
        Err(err) if !create && err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Could not access project lock directory: {err}")),
    };
    if !metadata.is_dir() {
        return Err("Invalid project lock directory".into());
    }
    let resolved = fs::canonicalize(directory).map_err(|err| err.to_string())?;
    if !crate::shared::path_is_same_or_child(&resolved, workspace) {
        return Err("Project lock directory is outside the workspace".into());
    }
    let lock_path = resolved.join(name);
    match fs::symlink_metadata(&lock_path) {
        Ok(meta) if !meta.is_file() => {
            return Err(format!("Invalid project lock file: {name}"));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
        Err(err) => return Err(format!("Could not access {name}: {err}")),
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
        Err(err) => return Err(format!("Could not open {name}: {err}")),
    };
    let metadata = lock.metadata().map_err(|err| err.to_string())?;
    if !metadata.is_file() {
        return Err(format!("Invalid project lock file: {name}"));
    }
    Ok(Some(lock))
}

pub(crate) fn lock_file_publication(workspace: &Path) -> Result<fs::File, String> {
    lock_file_publication_until(workspace, None)
}

fn check_write_active(cancel: Option<&AtomicBool>) -> Result<(), String> {
    if cancel.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return Err("已取消".into());
    }
    Ok(())
}

fn lock_file_publication_until(workspace: &Path, cancel: Option<&AtomicBool>) -> Result<fs::File, String> {
    let lock = open_write_lock(workspace, &workspace.join(".CodePapr"), "file-write.lock", true)?
        .ok_or("Could not open project file lock")?;
    let start = std::time::Instant::now();
    loop {
        check_write_active(cancel)?;
        match lock.try_lock() {
            Ok(()) => return Ok(lock),
            Err(fs::TryLockError::WouldBlock) if start.elapsed() < Duration::from_secs(5) => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => return Err(format!("Could not lock project file writes: {err}")),
        }
    }
}

fn memory_directory_lock(workspace: &Path, directory: &Path, create: bool, lease: Option<&MemoryWriteLease>) -> Result<Option<fs::File>, String> {
    let Some(lock) = open_write_lock(workspace, directory, "memory-write.lock", create)? else {
        return Ok(None);
    };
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

fn replace_staged_file(
    staged: StagedFile<'_>,
    memory_lock: Option<&mut fs::File>,
    deadline_unix_ms: Option<i64>,
    lease: Option<&MemoryWriteLease>,
) -> Result<Option<MemoryGeneration>, String> {
    check_memory_write_deadline(deadline_unix_ms)?;
    if memory_lock.is_some() {
        staged.check_target()?;
    }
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
    staged.publish()?;
    Ok(generation)
}

pub(crate) fn restore_project_memory_bytes(
    target: &Path,
    bytes: &[u8],
    memory_lock: &mut fs::File,
) -> Result<(), String> {
    let staged = StagedFile::new(target, bytes)?;
    replace_staged_file(staged, Some(memory_lock), None, None).map(|_| ())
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

/// A missing expectation at the RPC level calls write_text_file instead.
/// Here None means the user approved creating a file that did not exist.
pub async fn write_text_file_if_unchanged(
    workspace_path: String,
    relative_path: String,
    content: String,
    expected: Option<String>,
) -> Result<WriteFileResult, String> {
    run_blocking_workspace_task(move || {
        write_text_file_if_unchanged_impl(workspace_path, relative_path, content, expected.as_deref(), None)
    }).await
}

pub(crate) fn write_text_file_if_unchanged_impl(
    workspace_path: String,
    relative_path: String,
    content: String,
    expected: Option<&str>,
    cancel: Option<&AtomicBool>,
) -> Result<WriteFileResult, String> {
    write_text_file_checked(
        workspace_path, relative_path, content, ExpectedOriginal::File(expected),
        WriteControl { cancel, ..Default::default() },
    )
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
            ExpectedOriginal::Memory(expected_memory.as_deref()),
            WriteControl { expected_memory_revision, deadline_unix_ms, lease: lease.as_deref(), cancel: None },
        )
    })
    .await
}

pub(crate) fn write_text_file_impl(
    workspace_path: String,
    relative_path: String,
    content: String,
) -> Result<WriteFileResult, String> {
    write_text_file_checked(workspace_path, relative_path, content, ExpectedOriginal::Any, WriteControl::default())
}

#[cfg(any(feature = "full", all(test, unix)))]
pub(crate) fn write_patch_file(
    workspace_path: &str,
    relative_path: &str,
    content: &str,
    expected: Option<&str>,
) -> Result<WriteFileResult, String> {
    write_patch_file_if_active(workspace_path, relative_path, content, expected, None)
}

#[cfg(any(feature = "full", all(test, unix)))]
pub(crate) fn write_patch_file_if_active(
    workspace_path: &str,
    relative_path: &str,
    content: &str,
    expected: Option<&str>,
    cancel: Option<&AtomicBool>,
) -> Result<WriteFileResult, String> {
    write_text_file_checked(
        workspace_path.to_owned(),
        relative_path.to_owned(),
        content.to_owned(),
        ExpectedOriginal::Patch(expected),
        WriteControl { cancel, ..Default::default() },
    )
}

pub(crate) fn seed_absent_project_memory(workspace: &Path, content: String) -> Result<(), String> {
    let workspace = workspace.to_str().ok_or("Invalid project memory path")?;
    match write_text_file_checked(workspace.into(), MEMORY_PATH.into(), content, ExpectedOriginal::Memory(None), WriteControl::default()) {
        Ok(_) => Ok(()),
        Err(err) if err == MEMORY_WRITE_CONFLICT => Ok(()),
        Err(err) => Err(err),
    }
}

/// Never treat an unreadable or partial original as a newly created file.
/// Check both metadata and the actual read in case the file grows mid-read.
fn read_original(path: &Path) -> std::io::Result<Vec<u8>> {
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        // A path may change into a FIFO or link after the initial check.
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    let file = options.open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() {
        return Err(std::io::ErrorKind::InvalidInput.into());
    }
    let too_large = || std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("原文件超过读取上限 {MAX_READ_BYTES} bytes，无法安全覆盖"),
    );
    if metadata.len() > MAX_READ_BYTES as u64 {
        return Err(too_large());
    }
    let mut bytes = Vec::with_capacity(metadata.len() as usize);
    file.take(MAX_READ_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    if bytes.len() > MAX_READ_BYTES {
        return Err(too_large());
    }
    Ok(bytes)
}

/// A conditional write with no expected text requires a missing file.
enum ExpectedOriginal<'a> {
    Any,
    Memory(Option<&'a str>),
    #[cfg(any(feature = "full", all(test, unix)))]
    Patch(Option<&'a str>),
    File(Option<&'a str>),
}

#[derive(Default)]
struct WriteControl<'a> {
    expected_memory_revision: Option<String>,
    deadline_unix_ms: Option<i64>,
    lease: Option<&'a MemoryWriteLease>,
    cancel: Option<&'a AtomicBool>,
}

fn write_text_file_checked(
    workspace_path: String,
    relative_path: String,
    content: String,
    condition: ExpectedOriginal<'_>,
    control: WriteControl<'_>,
) -> Result<WriteFileResult, String> {
    let WriteControl { expected_memory_revision, deadline_unix_ms, lease, cancel } = control;
    check_write_active(cancel)?;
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
    let (expected_original, conflict) = match condition {
        ExpectedOriginal::Any => (None, MEMORY_WRITE_CONFLICT),
        ExpectedOriginal::Memory(_) if !is_memory => {
            return Err("Conditional memory write requires .CodePapr/MEMORY.md".to_string());
        }
        ExpectedOriginal::Memory(text) => (Some(text), MEMORY_WRITE_CONFLICT),
        #[cfg(any(feature = "full", all(test, unix)))]
        ExpectedOriginal::Patch(text) => (Some(text), "文件内容已改变，已保留当前版本，请重新读取后再编辑"),
        ExpectedOriginal::File(text) => (Some(text), FILE_WRITE_CONFLICT),
    };
    let conditional_file = !is_memory && expected_original.is_some();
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
    } else {
        ensure_write_path_accessible(&workspace, &target)?;
        reject_file_symlink(&target)?;
        None
    };
    // 原文件内容与编码：变更摘要需要解码后的文本；编码用于按原编码回写，
    // 避免编辑 GBK/UTF-16/BOM 文件时静默转码
    let mut expected_bytes = None;
    let (previous_content, original_encoding) = match read_original(&target) {
        Ok(bytes) => {
            if expected_original.is_some() {
                expected_bytes = Some(bytes.clone());
            }
            let decoded = decode_for_write(bytes);
            if let Some(expected) = expected_original {
                if !matches!(&decoded, Ok((text, _)) if Some(text.as_str()) == expected) {
                    return Err(conflict.to_string());
                }
            }
            let (original, encoding) = decoded?;
            if original.len() > MAX_READ_BYTES {
                return Err(format!("原文件解码后超过读取上限 {MAX_READ_BYTES} bytes，无法安全覆盖"));
            }
            (Some(original), Some(encoding))
        }
        Err(err) => {
            if err.kind() != std::io::ErrorKind::NotFound {
                return Err(format!("无法读取原文件 {}: {err}", target.display()));
            }
            if expected_original.flatten().is_some() {
                return Err(conflict.to_string());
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
            let encoded = encode_text_with_encoding(&content, encoding)?;
            if is_memory {
                decode_bounded_memory_text(encoded.clone())?;
            }
            (encoded, Some(encoding.label().to_string()))
        }
        None => (content.as_bytes().to_vec(), None),
    };

    if bytes_to_write.len() > MAX_WRITE_BYTES {
        return Err(format!("编码后写入内容超过上限 {MAX_WRITE_BYTES} bytes"));
    }
    check_write_active(cancel)?;
    let staged = StagedFile::new(&target, &bytes_to_write)?;
    // Two desktop hosts can read the same version while preparing their
    // temporary files. Serialize only the final byte check and publication.
    let publication = conditional_file.then(|| lock_file_publication_until(&workspace, cancel)).transpose()?;
    if expected_original.is_some() {
        recheck_original(&target, expected_bytes, conflict)?;
    }
    check_write_active(cancel)?;
    let generation = replace_staged_file(staged, memory_lock.as_mut(), deadline_unix_ms, lease)?;
    drop(publication);
    let written_revision = generation.map(|generation| memory_write_seq::revision(&workspace, generation, Some(&bytes_to_write)));

    Ok(WriteFileResult {
        path: rel,
        bytes: bytes_to_write.len(),
        encoding: encoding_label,
        change: compute_line_change_summary(previous_content.is_some(), previous_content.as_deref(), &content),
        written_revision,
    })
}

fn recheck_original(target: &Path, expected: Option<Vec<u8>>, conflict: &str) -> Result<(), String> {
    match (expected, read_original(target)) {
        (Some(before), Ok(after)) if before == after => Ok(()),
        (None, Err(after)) if after.kind() == std::io::ErrorKind::NotFound => Ok(()),
        (_, Err(err)) if err.kind() != std::io::ErrorKind::NotFound => {
            Err(format!("无法复核原文件 {}: {err}", target.display()))
        }
        _ => Err(conflict.to_string()),
    }
}

pub async fn delete_workspace_file(
    workspace_path: String,
    relative_path: String,
) -> Result<bool, String> {
    delete_workspace_file_checked(workspace_path, relative_path, None).await
}

pub async fn delete_workspace_file_checked(
    workspace_path: String,
    relative_path: String,
    expected: Option<String>,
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
        if !target.try_exists().map_err(|err| format!("无法检查目标文件: {err}"))? {
            return if expected.is_some() { Err(FILE_WRITE_CONFLICT.into()) } else { Ok(false) };
        }

        ensure_path_accessible(&workspace, &fs::canonicalize(&target).map_err(|err| format!("无法访问目标文件: {err}"))?)?;
        if !target.is_file() {
            return Err("仅支持删除文件".to_string());
        }

        let _publication = if let Some(text) = expected {
            ensure_write_path_accessible(&workspace, &target)?;
            reject_file_symlink(&target)?;
            let bytes = read_original(&target).map_err(|err| format!("无法读取原文件: {err}"))?;
            if !matches!(decode_for_write(bytes.clone()), Ok((original, _)) if original == text) {
                return Err(FILE_WRITE_CONFLICT.into());
            }
            let lock = if is_memory_md_path(&relative_string(&workspace, &target)) {
                lock_memory_directory(&workspace, target.parent().ok_or("无法确定目标文件目录")?)?
            } else {
                lock_file_publication(&workspace)?
            };
            recheck_original(&target, Some(bytes), FILE_WRITE_CONFLICT)?;
            reject_file_symlink(&target)?;
            Some(lock)
        } else {
            None
        };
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
