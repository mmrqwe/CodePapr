use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

use base64::Engine;
use serde::Serialize;

use crate::memory_write_seq::{self, MemoryGeneration};
use crate::shared::{
    canonical_workspace, parse_workspace_path_input, path_is_same_or_child, relative_string,
    resolve_existing_path, run_blocking_workspace_task, PathLocationInput,
};

use super::types::{ReadFileResult, ReadImageFileResult, ReadWindow};
use super::{
    DEFAULT_ANCHORED_CONTEXT_LINES, DEFAULT_MAX_READ_BYTES, MAX_PROJECT_MEMORY_BYTES,
    MAX_RANGE_SOURCE_BYTES, MAX_READ_BYTES, MAX_READ_CONTEXT_LINES,
};

/// Read a full project memory document, returning None only for a missing path.
/// A partial read must never be used as the base for prompts or conditional writes.
pub async fn read_memory_file(
    workspace_path: String,
    audit_log: bool,
    for_editor: bool,
) -> Result<Option<String>, String> {
    run_blocking_workspace_task(move || read_memory_file_impl(&workspace_path, audit_log, for_editor))
        .await
}

pub(crate) fn read_memory_file_impl(
    workspace_path: &str,
    audit_log: bool,
    for_editor: bool,
) -> Result<Option<String>, String> {
    let workspace = canonical_workspace(workspace_path)?;
    let Some(target) = locate_memory_file(&workspace, audit_log)? else { return Ok(None) };
    // Older builds could write an oversized file. The editor needs its full
    // contents for a conditional repair, while prompts and the audit log stay bounded.
    let max_bytes = if for_editor && !audit_log { MAX_READ_BYTES } else { MAX_PROJECT_MEMORY_BYTES };
    read_memory_text(&workspace, &target, max_bytes).map(Some)
}

#[derive(Debug, Serialize)]
pub struct MemoryFileSnapshot {
    pub content: Option<String>,
    pub revision: String,
}

pub async fn read_memory_file_snapshot(
    workspace_path: String,
    for_editor: bool,
) -> Result<MemoryFileSnapshot, String> {
    run_blocking_workspace_task(move || read_memory_file_snapshot_impl(&workspace_path, for_editor)).await
}

pub(crate) fn read_memory_file_snapshot_impl(workspace_path: &str, for_editor: bool) -> Result<MemoryFileSnapshot, String> {
    let workspace = canonical_workspace(workspace_path)?;
    // Legacy seeding takes the writer lock itself. Resolve it before opening
    // an existing lock for the snapshot.
    locate_memory_file(&workspace, false)?;
    let directory = workspace.join(".CodePapr");
    let target = directory.join("MEMORY.md");
    let max_bytes = if for_editor { MAX_READ_BYTES } else { MAX_PROJECT_MEMORY_BYTES };
    let read_bytes = || match fs::symlink_metadata(&target) {
        Ok(metadata) if metadata.is_file() => read_memory_bytes(&workspace, &target, max_bytes).map(Some),
        Ok(_) => Err("Invalid project memory file".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(format!("Could not access project memory file: {err}")),
    };
    let read_locked = |mut lock: fs::File| -> Result<_, String> {
        let generation = memory_write_seq::current(&mut lock)
            .map_err(|err| format!("Could not read project memory generation: {err}"))?;
        Ok((read_bytes()?, generation))
    };
    let try_lock = || super::write::lock_existing_memory_directory(&workspace, &directory);
    let (bytes, generation) = if let Some(lock) = try_lock()? {
        read_locked(lock)?
    } else {
        let bytes = read_bytes()?;
        // A first writer creates the lock. Recheck after reading so old
        // projects and missing memory can be snapshotted without creating it.
        if let Some(lock) = try_lock()? {
            read_locked(lock)?
        } else {
            (bytes, MemoryGeneration::default())
        }
    };
    let revision = memory_write_seq::revision(&workspace, generation, bytes.as_deref());
    let content = bytes.map(|bytes| decode_memory_text(bytes, max_bytes)).transpose()?;
    Ok(MemoryFileSnapshot { content, revision })
}

fn locate_memory_file(workspace: &Path, audit_log: bool) -> Result<Option<PathBuf>, String> {
    let (directories, name): (&[&str], _) = if audit_log {
        (&[".CodePapr", "logs"], "memory-curator.log")
    } else {
        (&[".CodePapr"], "MEMORY.md")
    };
    let mut target = workspace.to_path_buf();
    for part in directories {
        target.push(part);
        match fs::symlink_metadata(&target) {
            Ok(metadata) if metadata.is_dir() => {}
            Ok(_) => return Err("Invalid project memory directory".into()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(format!("Could not access project memory directory: {err}")),
        }
    }
    target.push(name);
    let mut metadata = fs::symlink_metadata(&target);
    if !audit_log
        && matches!(&metadata, Err(err) if err.kind() == std::io::ErrorKind::NotFound)
        && crate::db::migrate_existing_legacy_project_memory(workspace)?
    {
        metadata = fs::symlink_metadata(&target);
    }
    match metadata {
        Ok(metadata) if metadata.is_file() => {}
        Ok(_) => return Err("Invalid project memory file".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("Could not access project memory file: {err}")),
    }
    Ok(Some(target))
}

/// Read the memory document without attempting a database migration.
pub(crate) fn read_bounded_memory_text(workspace: &std::path::Path, target: &std::path::Path) -> Result<String, String> {
    read_memory_text(workspace, target, MAX_PROJECT_MEMORY_BYTES)
}

fn read_memory_text(workspace: &std::path::Path, target: &std::path::Path, max_bytes: usize) -> Result<String, String> {
    decode_memory_text(read_memory_bytes(workspace, target, max_bytes)?, max_bytes)
}

fn read_memory_bytes(workspace: &Path, target: &Path, max_bytes: usize) -> Result<Vec<u8>, String> {
    let metadata = fs::symlink_metadata(target)
        .map_err(|err| format!("Could not access project memory file: {err}"))?;
    if !metadata.is_file() {
        return Err("Invalid project memory file".into());
    }
    let target = fs::canonicalize(target)
        .map_err(|err| format!("Could not resolve project memory file: {err}"))?;
    if !path_is_same_or_child(&target, workspace) {
        return Err("Project memory is outside the workspace".into());
    }
    let file =
        fs::File::open(&target).map_err(|err| format!("Could not open project memory file: {err}"))?;
    let mut bytes = Vec::new();
    file.take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|err| format!("Could not read project memory file: {err}"))?;
    Ok(bytes)
}

pub(crate) fn decode_bounded_memory_text(bytes: Vec<u8>) -> Result<String, String> {
    decode_memory_text(bytes, MAX_PROJECT_MEMORY_BYTES)
}

fn decode_memory_text(bytes: Vec<u8>, max_bytes: usize) -> Result<String, String> {
    if bytes.len() > max_bytes {
        return Err(format!("Project memory exceeds {max_bytes} bytes"));
    }
    let text = decode_text_bytes(bytes)?;
    if text.len() > max_bytes {
        return Err(format!("Decoded project memory exceeds {max_bytes} bytes"));
    }
    Ok(text)
}

pub async fn read_text_file(
    workspace_path: String,
    relative_path: String,
    max_bytes: Option<usize>,
    start_line: Option<usize>,
    end_line: Option<usize>,
    around_line: Option<usize>,
    context_lines: Option<usize>,
) -> Result<ReadFileResult, String> {
    run_blocking_workspace_task(move || {
        read_text_file_impl(
            workspace_path,
            relative_path,
            max_bytes,
            start_line,
            end_line,
            around_line,
            context_lines,
        )
    })
    .await
}

pub(crate) fn read_text_file_impl(
    workspace_path: String,
    relative_path: String,
    max_bytes: Option<usize>,
    start_line: Option<usize>,
    end_line: Option<usize>,
    around_line: Option<usize>,
    context_lines: Option<usize>,
) -> Result<ReadFileResult, String> {
    let max_bytes = clamp_read_bytes(max_bytes);
    let path_input = parse_workspace_path_input(Some(&relative_path));
    let (workspace, target) = resolve_existing_path(&workspace_path, Some(&path_input.path))?;
    if !target.is_file() {
        return Err("读取文本需要传入文件路径".to_string());
    }

    let has_requested_window = start_line.is_some()
        || end_line.is_some()
        || around_line.is_some()
        || path_input.line.is_some();
    let source_byte_limit = if has_requested_window {
        MAX_RANGE_SOURCE_BYTES
    } else {
        max_bytes
    };

    let mut file = fs::File::open(&target)
        .map_err(|err| format!("无法打开文件 {}: {err}", target.display()))?;
    let mut buffer = Vec::new();
    std::io::Read::by_ref(&mut file)
        .take((source_byte_limit + 1) as u64)
        .read_to_end(&mut buffer)
        .map_err(|err| format!("读取文件失败: {err}"))?;

    let mut truncated_by_bytes = buffer.len() > source_byte_limit;

    // Read the full buffer; take exactly source_byte_limit bytes for decoding
    if truncated_by_bytes {
        buffer.truncate(source_byte_limit);
    }

    let mut content = decode_read_buffer(buffer, truncated_by_bytes)?;
    if !has_requested_window && content.len() > max_bytes {
        content.truncate(content.floor_char_boundary(max_bytes));
        truncated_by_bytes = true;
    }

    let window = compute_read_window(
        line_ends(&content).count(),
        start_line,
        end_line,
        around_line,
        context_lines,
        &path_input,
    )?;
    if window.truncated_by_range || content.len() > max_bytes {
        let selected = slice_content_by_window(&content, &window);
        truncated_by_bytes |= selected.len() > max_bytes;
        content = selected[..selected.floor_char_boundary(max_bytes)].to_owned();
    }

    Ok(ReadFileResult {
        path: relative_string(&workspace, &target),
        bytes: content.len(),
        content,
        start_line: window.start_line,
        end_line: window.end_line,
        total_lines: window.total_lines,
        truncated_by_range: window.truncated_by_range,
        truncated_by_bytes,
        location_line: window.location_line,
        location_column: window.location_column,
    })
}

fn clamp_read_bytes(max_bytes: Option<usize>) -> usize {
    max_bytes
        .unwrap_or(DEFAULT_MAX_READ_BYTES)
        .clamp(1_000, MAX_READ_BYTES)
}

/// Byte offsets immediately after each logical line. Count CRLF as one
/// terminator and preserve the exact bytes of mixed or blank lines.
fn line_ends(content: &str) -> impl Iterator<Item = usize> + Clone + '_ {
    let tail = (!content.is_empty() && !content.ends_with(['\r', '\n'])).then_some(content.len());
    content
        .match_indices(['\r', '\n'])
        .filter_map(move |(i, sep)| {
            (sep == "\n" || content.as_bytes().get(i + 1) != Some(&b'\n')).then_some(i + 1)
        })
        .chain(tail)
}

pub(super) fn text_lines(content: &str) -> impl Iterator<Item = &str> + Clone {
    let mut start = 0;
    line_ends(content).map(move |end| {
        let line = &content[start..end];
        start = end;
        line.trim_end_matches(['\r', '\n'])
    })
}

fn clamp_line_number(value: Option<usize>, fallback: usize) -> usize {
    value.filter(|line| *line > 0).unwrap_or(fallback)
}

fn compute_read_window(
    total_lines: usize,
    start_line: Option<usize>,
    end_line: Option<usize>,
    around_line: Option<usize>,
    context_lines: Option<usize>,
    hint: &PathLocationInput,
) -> Result<ReadWindow, String> {
    if total_lines == 0 {
        return Ok(ReadWindow {
            start_line: 0,
            end_line: 0,
            total_lines: 0,
            truncated_by_range: false,
            location_line: hint.line,
            location_column: hint.column,
        });
    }

    let effective_around_line = around_line.or(hint.line);
    let context_lines = context_lines
        .unwrap_or(DEFAULT_ANCHORED_CONTEXT_LINES)
        .min(MAX_READ_CONTEXT_LINES);

    let (start_line, end_line) =
        if let Some(center) = effective_around_line.filter(|line| *line > 0) {
            let center = center.min(total_lines);
            (
                center.saturating_sub(context_lines).max(1),
                (center + context_lines).min(total_lines),
            )
        } else if start_line.is_some() || end_line.is_some() {
            let start_line = clamp_line_number(start_line, 1).min(total_lines);
            let end_line = clamp_line_number(end_line, total_lines).min(total_lines);
            if end_line < start_line {
                return Err("endLine 不能小于 startLine".to_string());
            }
            (start_line, end_line)
        } else {
            (1, total_lines)
        };

    Ok(ReadWindow {
        start_line,
        end_line,
        total_lines,
        truncated_by_range: start_line != 1 || end_line != total_lines,
        location_line: effective_around_line
            .map(|line| line.min(total_lines))
            .or(hint.line),
        location_column: hint.column,
    })
}

fn slice_content_by_window<'a>(content: &'a str, window: &ReadWindow) -> &'a str {
    if !window.truncated_by_range {
        return content;
    }
    let mut ends = line_ends(content);
    let start = window.start_line.checked_sub(2)
        .and_then(|skip| ends.nth(skip))
        .unwrap_or(0);
    let end = ends.nth(window.end_line - window.start_line).unwrap_or(content.len());
    &content[start..end]
}

// ── Artifact 回读（PR2：history_read_artifact 的 Rust 实现）────────────────
//
// 只读接口，供模型/UI 按需取回已外置的大工具输出。安全约束：
// - artifactId 必须是 `.CodePapr/tool-output/` 内的相对路径（禁止 `..`/绝对路径）；
// - 只读，不写入任何内容；
// - 字节/字符上限钳制，绝不把完整大文件整体注入未来上下文。

const ARTIFACT_DIR: &str = ".CodePapr/tool-output";
/// 单次回读的字符上限（offset/limit 语义，`truncated` 标记是否还有更多内容）。
const MAX_ARTIFACT_READ_CHARS: usize = 200_000;
/// 整文件读取的字节硬上限（超出部分不读；artifact 是工具输出，正常远小于此）。
const MAX_ARTIFACT_SOURCE_BYTES: usize = 5_000_000;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReadResult {
    pub(crate) artifact_id: String,
    pub(crate) content: String,
    pub(crate) total_chars: usize,
    pub(crate) truncated: bool,
}

pub async fn read_artifact(
    workspace_path: String,
    artifact_id: String,
    offset_chars: Option<usize>,
    limit_chars: Option<usize>,
) -> Result<ArtifactReadResult, String> {
    run_blocking_workspace_task(move || {
        read_artifact_impl(workspace_path, artifact_id, offset_chars, limit_chars)
    })
    .await
}

pub(crate) fn read_artifact_impl(
    workspace_path: String,
    artifact_id: String,
    offset_chars: Option<usize>,
    limit_chars: Option<usize>,
) -> Result<ArtifactReadResult, String> {
    // 路径约束：相对路径、无 `..` 段、必须位于 ARTIFACT_DIR 内
    let normalized = artifact_id.replace('\\', "/");
    if normalized.starts_with('/')
        || normalized.split('/').any(|segment| segment == ".." || segment.is_empty())
    {
        return Err("artifact 路径非法".to_string());
    }
    let dir_prefix = format!("{ARTIFACT_DIR}/");
    if !normalized.starts_with(&dir_prefix) || normalized.len() <= dir_prefix.len() {
        return Err(format!("artifact 必须位于 {ARTIFACT_DIR}/ 目录内"));
    }

    let path_input = parse_workspace_path_input(Some(&normalized));
    let (workspace, target) = resolve_existing_path(&workspace_path, Some(&path_input.path))?;
    if !target.is_file() {
        return Err("artifact 不存在".to_string());
    }

    let mut file = fs::File::open(&target)
        .map_err(|err| format!("无法打开 artifact {}: {err}", target.display()))?;
    let mut buffer = Vec::new();
    std::io::Read::by_ref(&mut file)
        .take((MAX_ARTIFACT_SOURCE_BYTES + 1) as u64)
        .read_to_end(&mut buffer)
        .map_err(|err| format!("读取 artifact 失败: {err}"))?;
    let clipped = buffer.len() > MAX_ARTIFACT_SOURCE_BYTES;
    buffer.truncate(MAX_ARTIFACT_SOURCE_BYTES);
    let content = decode_read_buffer(buffer, clipped)?;
    let total_chars = content.chars().count();

    let offset = offset_chars.unwrap_or(0).min(total_chars);
    let limit = limit_chars
        .unwrap_or(MAX_ARTIFACT_READ_CHARS)
        .clamp(1, MAX_ARTIFACT_READ_CHARS);
    let selected: String = content.chars().skip(offset).take(limit).collect();
    let truncated = offset + limit < total_chars;

    Ok(ArtifactReadResult {
        artifact_id: relative_string(&workspace, &target),
        content: selected,
        total_chars,
        truncated,
    })
}

fn is_probably_binary_content(bytes: &[u8]) -> bool {
    if bytes.contains(&0) {
        return true;
    }

    let suspicious = bytes
        .iter()
        .filter(|&&byte| matches!(byte, 0x01..=0x08 | 0x0B | 0x0C | 0x0E..=0x1F))
        .count();

    suspicious > 0 && suspicious * 100 > bytes.len().max(1)
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BatchFileRead {
    pub(crate) path: String,
    pub(crate) content: String,
    pub(crate) bytes: usize,
    pub(crate) truncated: bool,
    pub(crate) digest: String,
}

pub async fn read_text_files_batch(
    workspace_path: String,
    relative_paths: Vec<String>,
    max_bytes: Option<usize>,
) -> Result<Vec<BatchFileRead>, String> {
    read_graph_sources(workspace_path, relative_paths, max_bytes, false).await
}

/// The digest is over the exact bytes read for this result. On cache hits we
/// can verify them without decoding or sending the source text across IPC.
pub async fn read_graph_sources(
    workspace_path: String,
    relative_paths: Vec<String>,
    max_bytes: Option<usize>,
    digest_only: bool,
) -> Result<Vec<BatchFileRead>, String> {
    use sha2::{Digest, Sha256};
    run_blocking_workspace_task(move || {
        let max_bytes = clamp_read_bytes(max_bytes);
        let mut results = Vec::with_capacity(relative_paths.len());
        for rp in &relative_paths {
            let path_input = parse_workspace_path_input(Some(rp));
            let (workspace, target) = match resolve_existing_path(&workspace_path, Some(&path_input.path)) {
                Ok(v) => v,
                Err(_) => continue,
            };
            if !target.is_file() {
                continue;
            }
            let mut file = match fs::File::open(&target) {
                Ok(f) => f,
                Err(_) => continue,
            };
            let mut buffer = Vec::new();
            if std::io::Read::by_ref(&mut file)
                .take((max_bytes + 1) as u64)
                .read_to_end(&mut buffer)
                .is_err()
            {
                continue;
            }
            let clipped = buffer.len() > max_bytes;
            buffer.truncate(max_bytes);
            let digest = hex::encode(Sha256::digest(&buffer));
            let path = relative_string(&workspace, &target);
            if digest_only {
                results.push(BatchFileRead {
                    path,
                    content: String::new(),
                    bytes: buffer.len(),
                    truncated: clipped,
                    digest,
                });
                continue;
            }
            let mut content = match decode_read_buffer(buffer, clipped) {
                Ok(c) => c,
                Err(_) => continue,
            };
            let truncated = clipped || content.len() > max_bytes;
            content.truncate(content.floor_char_boundary(max_bytes));
            let bytes = content.len();
            results.push(BatchFileRead {
                path,
                content,
                bytes,
                truncated,
                digest,
            });
        }
        Ok(results)
    })
    .await
}

const DEFAULT_MAX_READ_IMAGE_BYTES: usize = 5_000_000;
const MAX_READ_IMAGE_BYTES: usize = 25_000_000;

const IMAGE_EXTENSIONS: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("webp", "image/webp"),
    ("gif", "image/gif"),
    ("bmp", "image/bmp"),
    ("svg", "image/svg+xml"),
    ("ico", "image/x-icon"),
    ("avif", "image/avif"),
    ("jfif", "image/jpeg"),
    ("tiff", "image/tiff"),
    ("tif", "image/tiff"),
];

fn detect_media_type(path: &std::path::Path) -> Option<&'static str> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    IMAGE_EXTENSIONS
        .iter()
        .find(|(e, _)| *e == ext)
        .map(|(_, mt)| *mt)
}

pub async fn read_image_file(
    workspace_path: String,
    relative_path: String,
    max_bytes: Option<usize>,
) -> Result<ReadImageFileResult, String> {
    run_blocking_workspace_task(move || {
        read_image_file_impl(workspace_path, relative_path, max_bytes)
    })
    .await
}

pub(crate) fn read_image_file_impl(
    workspace_path: String,
    relative_path: String,
    max_bytes: Option<usize>,
) -> Result<ReadImageFileResult, String> {
    let max_bytes = max_bytes
        .unwrap_or(DEFAULT_MAX_READ_IMAGE_BYTES)
        .clamp(1_000, MAX_READ_IMAGE_BYTES);

    let path_input = parse_workspace_path_input(Some(&relative_path));
    let (workspace, target) = resolve_existing_path(&workspace_path, Some(&path_input.path))?;
    if !target.is_file() {
        return Err("read_image 需要传入文件路径".to_string());
    }

    let media_type = detect_media_type(&target)
        .ok_or_else(|| "不支持的文件格式，仅支持 PNG、JPEG、WebP、GIF、BMP、SVG、ICO、AVIF、TIFF".to_string())?
        .to_string();

    let metadata = fs::metadata(&target)
        .map_err(|err| format!("无法读取文件信息: {err}"))?;
    let file_size = metadata.len() as usize;

    if file_size > max_bytes {
        return Err(format!(
            "图片文件过大（{} bytes），超过限制（{} bytes）",
            file_size, max_bytes
        ));
    }

    let mut file = fs::File::open(&target)
        .map_err(|err| format!("无法打开文件 {}: {err}", target.display()))?;
    let mut buffer = Vec::with_capacity(file_size);
    file.read_to_end(&mut buffer)
        .map_err(|err| format!("读取文件失败: {err}"))?;

    let data = base64::engine::general_purpose::STANDARD.encode(&buffer);

    Ok(ReadImageFileResult {
        path: relative_string(&workspace, &target),
        media_type,
        data,
        bytes: file_size,
    })
}

/// 文本编码探测结果。写入时按原编码回写，避免编辑导致静默转码/BOM 丢失。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum TextEncoding {
    Utf8,
    Utf8Bom,
    Utf16LeBom,
    Utf16BeBom,
    /// 无 BOM，启发式识别
    Utf16Le,
    Utf16Be,
    /// GBK/GB2312 超集
    Gb18030,
}

impl TextEncoding {
    pub(crate) fn label(self) -> &'static str {
        match self {
            TextEncoding::Utf8 => "utf-8",
            TextEncoding::Utf8Bom => "utf-8-bom",
            TextEncoding::Utf16LeBom | TextEncoding::Utf16Le => "utf-16le",
            TextEncoding::Utf16BeBom | TextEncoding::Utf16Be => "utf-16be",
            TextEncoding::Gb18030 => "gb18030",
        }
    }
}

/// 探测字节序列的文本编码；二进制内容返回 None。
pub(crate) fn detect_text_encoding(bytes: &[u8]) -> Option<TextEncoding> {
    detect_encoding(bytes, false)
}

fn detect_encoding(bytes: &[u8], clipped: bool) -> Option<TextEncoding> {
    if bytes.starts_with(b"\xef\xbb\xbf") {
        return Some(TextEncoding::Utf8Bom);
    }
    // UTF-16 BOM 必须在二进制检测之前（UTF-16 内容含 NUL 字节）
    if bytes.starts_with(b"\xff\xfe") {
        return Some(TextEncoding::Utf16LeBom);
    }
    if bytes.starts_with(b"\xfe\xff") {
        return Some(TextEncoding::Utf16BeBom);
    }
    if let Some(encoding) = detect_utf16_without_bom(bytes) {
        return Some(encoding);
    }
    if is_probably_binary_content(bytes) {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(_) => Some(TextEncoding::Utf8),
        Err(err) => {
            // 仅尾部不完整序列（按字节上限截断导致）仍视为 UTF-8，
            // 避免落入 GB18030 兜底在截断点产生乱码
            if clipped && err.error_len().is_none() {
                return Some(TextEncoding::Utf8);
            }
            Some(TextEncoding::Gb18030)
        }
    }
}

pub(crate) fn decode_text_bytes(bytes: Vec<u8>) -> Result<String, String> {
    decode_read_buffer(bytes, false)
}

fn decode_read_buffer(bytes: Vec<u8>, clipped: bool) -> Result<String, String> {
    if clipped {
        return decode_text_prefix(&bytes);
    }
    let encoding = detect_text_encoding(&bytes).ok_or(BINARY_INPUT)?;
    if encoding == TextEncoding::Utf8 {
        return String::from_utf8(bytes).map_err(|err| err.to_string());
    }
    decode_text_bytes_with_encoding(&bytes, encoding)
}

const BINARY_INPUT: &str = "文件包含二进制内容，拒绝作为文本读取";

/// Strip exactly one signature. Decoding the remaining bytes with automatic
/// BOM sniffing would consume a second U+FEFF that belongs to the text.
fn encoded_body(bytes: &[u8], encoding: TextEncoding) -> (&[u8], &'static encoding_rs::Encoding) {
    match encoding {
        TextEncoding::Utf8 => (bytes, encoding_rs::UTF_8),
        TextEncoding::Utf8Bom => (&bytes[3..], encoding_rs::UTF_8),
        TextEncoding::Utf16Le => (bytes, encoding_rs::UTF_16LE),
        TextEncoding::Utf16LeBom => (&bytes[2..], encoding_rs::UTF_16LE),
        TextEncoding::Utf16Be => (bytes, encoding_rs::UTF_16BE),
        TextEncoding::Utf16BeBom => (&bytes[2..], encoding_rs::UTF_16BE),
        TextEncoding::Gb18030 => (bytes, encoding_rs::GB18030),
    }
}

/// Only a known byte-limited prefix may omit an incomplete trailing character.
pub(crate) fn decode_text_prefix(bytes: &[u8]) -> Result<String, String> {
    decode_prefix_with_state(bytes).map(|(text, _)| text)
}

/// Streaming consumers may continue decoding after a clipped prefix.
pub(crate) fn decode_prefix_with_state(
    bytes: &[u8],
) -> Result<(String, encoding_rs::Decoder), String> {
    let encoding = detect_encoding(bytes, true).ok_or(BINARY_INPUT)?;
    let (body, codec) = encoded_body(bytes, encoding);
    let mut decoder = codec.new_decoder_without_bom_handling();
    let capacity = decoder
        .max_utf8_buffer_length(body.len())
        .ok_or(BINARY_INPUT)?;
    let mut text = String::with_capacity(capacity);
    let (_, read, errors) = decoder.decode_to_string(body, &mut text, false);
    if read != body.len() || (errors && encoding != TextEncoding::Gb18030) {
        return Err(BINARY_INPUT.into());
    }
    Ok((text, decoder))
}

/// Display may use a best-effort preview for unknown legacy encodings.
pub(crate) fn decode_text_bytes_with_encoding(
    bytes: &[u8],
    encoding: TextEncoding,
) -> Result<String, String> {
    let (body, codec) = encoded_body(bytes, encoding);
    let (decoded, errors) = codec.decode_without_bom_handling(body);
    if !errors {
        return Ok(decoded.into_owned());
    }
    if encoding == TextEncoding::Gb18030 {
        return Ok(String::from_utf8_lossy(body).into_owned());
    }
    Err(BINARY_INPUT.into())
}

/// Never commit replacement characters or drop malformed trailing bytes
/// when rewriting a file that could only be displayed with a lossy decoder.
pub(super) fn decode_for_write(bytes: Vec<u8>) -> Result<(String, TextEncoding), String> {
    let encoding = detect_text_encoding(&bytes).ok_or(BINARY_INPUT)?;
    if encoding == TextEncoding::Utf8 {
        let text = String::from_utf8(bytes).map_err(|err| err.to_string())?;
        return Ok((text, encoding));
    }
    let (body, codec) = encoded_body(&bytes, encoding);
    let text = codec
        .decode_without_bom_handling_and_without_replacement(body)
        .ok_or("原文件包含无法无损解码的字节，无法安全覆盖")?;
    Ok((text.into_owned(), encoding))
}

/// 无 BOM UTF-16 启发式：NUL 字节集中出现在奇数位（LE）或偶数位（BE），
/// 且另一侧几乎没有 NUL。典型场景：Windows 工具生成的 ASCII 为主的 UTF-16 文件。
fn detect_utf16_without_bom(bytes: &[u8]) -> Option<TextEncoding> {
    if bytes.len() < 4 {
        return None;
    }

    let mut even_nuls = 0usize;
    let mut odd_nuls = 0usize;
    for (index, &byte) in bytes.iter().enumerate() {
        if byte == 0 {
            if index % 2 == 0 {
                even_nuls += 1;
            } else {
                odd_nuls += 1;
            }
        }
    }

    let (dominant, other, encoding) = if odd_nuls >= even_nuls {
        (odd_nuls, even_nuls, TextEncoding::Utf16Le)
    } else {
        (even_nuls, odd_nuls, TextEncoding::Utf16Be)
    };

    // 主导侧 NUL 占比需 >= 25%，且另一侧 NUL 极少，避免误判真正的二进制
    if dominant * 4 < bytes.len() || other * 3 > dominant {
        return None;
    }

    // 由实际解码器校验，预览可能正好截在代理对中间。
    Some(encoding)
}

/// 按指定编码回写文本内容（BOM 随编码变体保留/省略）。
pub(super) fn encode_text_with_encoding(
    content: &str,
    encoding: TextEncoding,
) -> Result<Vec<u8>, String> {
    let bytes = match encoding {
        TextEncoding::Utf8 => content.as_bytes().to_vec(),
        TextEncoding::Utf8Bom => {
            let mut out = Vec::with_capacity(3 + content.len());
            out.extend_from_slice(b"\xef\xbb\xbf");
            out.extend_from_slice(content.as_bytes());
            out
        }
        TextEncoding::Utf16LeBom | TextEncoding::Utf16Le => {
            let mut out = Vec::with_capacity(content.len() * 2 + 2);
            if encoding == TextEncoding::Utf16LeBom {
                out.extend_from_slice(b"\xff\xfe");
            }
            for unit in content.encode_utf16() {
                out.extend_from_slice(&unit.to_le_bytes());
            }
            out
        }
        TextEncoding::Utf16BeBom | TextEncoding::Utf16Be => {
            let mut out = Vec::with_capacity(content.len() * 2 + 2);
            if encoding == TextEncoding::Utf16BeBom {
                out.extend_from_slice(b"\xfe\xff");
            }
            for unit in content.encode_utf16() {
                out.extend_from_slice(&unit.to_be_bytes());
            }
            out
        }
        // encoding_rs 的 UTF-16 编码器被规范禁用（会输出 UTF-8），故手工编码；
        // GB18030 编码器可用且覆盖全部 Unicode
        TextEncoding::Gb18030 => encoding_rs::GB18030.encode(content).0.into_owned(),
    };
    // A shorter UTF-16 file can lose the NUL pattern that identified it.
    // GB18030 bytes may also be valid UTF-8 with a different meaning.
    if matches!(
        encoding,
        TextEncoding::Utf16Le | TextEncoding::Utf16Be | TextEncoding::Gb18030
    ) {
        let decoded = detect_text_encoding(&bytes).and_then(|detected| {
            let (body, codec) = encoded_body(&bytes, detected);
            codec.decode_without_bom_handling_and_without_replacement(body)
        });
        if decoded.as_deref() != Some(content) {
            return Err(format!(
                "以 {} 写入后无法无损读回，原文件已保留。请先转存为 UTF-8 或带 BOM 的 UTF-16",
                encoding.label()
            ));
        }
    }
    Ok(bytes)
}
