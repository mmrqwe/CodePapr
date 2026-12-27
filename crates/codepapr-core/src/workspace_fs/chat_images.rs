//! 聊天引用图片的持久化。
//!
//! 用户消息的图片 base64 体积大（单张最高约 8MB），直接进 DB 会让
//! project.sqlite 膨胀、全量读写变慢。因此发送时写为 `.CodePapr/chat-images/`
//! 下的文件，消息只持久化路径引用（messages.extras.imagePaths），前端加载
//! 消息后调用 load_chat_images 回填预览。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use base64::Engine;
use serde::Serialize;

use crate::shared::{canonical_workspace, path_is_same_or_child, run_blocking_workspace_task};

const PROJECT_STORAGE_DIR: &str = ".CodePapr";
const CHAT_IMAGES_DIR: &str = "chat-images";
/// 单张图片落盘上限（原始字节）。前端附件上限为 8MB，此处留余量。
const MAX_CHAT_IMAGE_BYTES: usize = 16_000_000;
/// 单次批量读取路径上限：防止超大数组触发无界扫描。
const MAX_BATCH_PATHS: usize = 128;
/// 文件名冲突时的最大重试次数（名字含纳秒时间戳+计数，冲突极罕见）。
const MAX_NAME_RETRIES: usize = 8;

static FILENAME_COUNTER: AtomicU64 = AtomicU64::new(0);

fn media_type_to_extension(media_type: &str) -> Option<&'static str> {
    match media_type {
        "image/png" => Some("png"),
        "image/jpeg" => Some("jpg"),
        "image/webp" => Some("webp"),
        "image/gif" => Some("gif"),
        "image/bmp" => Some("bmp"),
        "image/svg+xml" => Some("svg"),
        _ => None,
    }
}

fn extension_to_media_type(extension: &str) -> Option<&'static str> {
    match extension {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        "bmp" => Some("image/bmp"),
        "svg" => Some("image/svg+xml"),
        _ => None,
    }
}

fn chat_images_dir(workspace: &Path) -> PathBuf {
    workspace.join(PROJECT_STORAGE_DIR).join(CHAT_IMAGES_DIR)
}

fn prepare_chat_images_dir(workspace: &Path) -> Result<PathBuf, String> {
    let mut dir = workspace.to_path_buf();
    for name in [PROJECT_STORAGE_DIR, CHAT_IMAGES_DIR] {
        dir.push(name);
        match fs::create_dir(&dir) {
            Ok(()) => {}
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(err) => return Err(format!("创建聊天图片目录失败: {err}")),
        }
        // Validate each parent before creating its child. Loading can only
        // resolve references inside this project, including after a move.
        dir = fs::canonicalize(&dir).map_err(|err| format!("无法访问聊天图片目录: {err}"))?;
        if !dir.is_dir() || !path_is_same_or_child(&dir, workspace) {
            return Err("聊天图片目录必须位于当前项目内".into());
        }
    }
    Ok(dir)
}

/// 相对工作区的规范化引用形式（落库用），与 save/load 两侧保持一致。
fn relative_image_path(file_name: &str) -> String {
    format!("{PROJECT_STORAGE_DIR}/{CHAT_IMAGES_DIR}/{file_name}")
}

fn unique_file_name(extension: &str) -> String {
    let counter = FILENAME_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("{nanos:x}-{counter:x}.{extension}")
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SaveChatImageResult {
    /// 工作区相对路径（.CodePapr/chat-images/<name>），持久化进 messages.extras。
    pub(crate) path: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ChatImageEntry {
    pub(crate) path: String,
    pub(crate) media_type: String,
    pub(crate) data: String,
}

#[derive(Debug, Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LoadChatImagesResult {
    /// 成功读到的图片；缺失/非法/超限的路径不出现在结果中，
    /// 前端按剩余内容展示（图片位缺失，不影响其它消息）。
    pub(crate) images: Vec<ChatImageEntry>,
    /// Number of input paths consumed, including missing or invalid files.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) next_index: Option<usize>,
}

pub async fn save_chat_image(
    workspace_path: String,
    media_type: String,
    data_base64: String,
) -> Result<SaveChatImageResult, String> {
    run_blocking_workspace_task(move || {
        save_chat_image_impl(workspace_path, media_type, data_base64)
    })
    .await
}

pub(crate) fn save_chat_image_impl(
    workspace_path: String,
    media_type: String,
    data_base64: String,
) -> Result<SaveChatImageResult, String> {
    let extension = media_type_to_extension(&media_type)
        .ok_or_else(|| format!("不支持的图片类型: {media_type}"))?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|err| format!("图片数据不是合法 base64: {err}"))?;
    if bytes.is_empty() {
        return Err("图片数据不能为空".to_string());
    }
    if bytes.len() > MAX_CHAT_IMAGE_BYTES {
        return Err(format!(
            "图片过大（{} bytes），超过上限 {} bytes",
            bytes.len(),
            MAX_CHAT_IMAGE_BYTES
        ));
    }

    let workspace = canonical_workspace(&workspace_path)?;
    let dir = prepare_chat_images_dir(&workspace)?;

    // 只在同名文件冲突时换名重试。
    for _ in 0..MAX_NAME_RETRIES {
        let name = unique_file_name(extension);
        let target = dir.join(&name);
        match super::write::write_tmp_file_exclusive(&target, |file| {
            file.write_all(&bytes)?;
            file.sync_all()
        }) {
            Ok(()) => {
                return Ok(SaveChatImageResult {
                    path: relative_image_path(&name),
                });
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("保存图片失败: {err}")),
        }
    }
    Err("保存图片失败: 无法分配唯一的图片文件名".into())
}

pub async fn load_chat_images(
    workspace_path: String,
    paths: Vec<String>,
) -> Result<LoadChatImagesResult, String> {
    run_blocking_workspace_task(move || load_chat_images_impl(workspace_path, paths)).await
}

/// Bound the total decoded bytes before base64 and JSON serialization. Older
/// callers omit the budget and still receive the entire requested batch.
pub async fn load_chat_image_page(
    workspace_path: String,
    paths: Vec<String>,
    max_bytes: Option<usize>,
) -> Result<LoadChatImagesResult, String> {
    let Some(budget) = max_bytes else {
        return load_chat_images(workspace_path, paths).await;
    };
    if budget == 0 {
        return Err("maxBytes must be positive".into());
    }
    run_blocking_workspace_task(move || {
        read_image_page(workspace_path, paths, budget.min(MAX_CHAT_IMAGE_BYTES))
    })
    .await
}

pub(crate) fn load_chat_images_impl(
    workspace_path: String,
    paths: Vec<String>,
) -> Result<LoadChatImagesResult, String> {
    read_image_page(workspace_path, paths, usize::MAX)
}

fn read_image_page(
    workspace_path: String,
    paths: Vec<String>,
    budget: usize,
) -> Result<LoadChatImagesResult, String> {
    if paths.len() > MAX_BATCH_PATHS {
        return Err(format!("单次读取路径过多（上限 {MAX_BATCH_PATHS}）"));
    }
    let workspace = canonical_workspace(&workspace_path)?;
    let base_dir = chat_images_dir(&workspace);

    let mut images = Vec::new();
    let mut remaining = budget;
    let mut next_index = None;
    let single_limit = budget.min(MAX_CHAT_IMAGE_BYTES);
    for (index, raw) in paths.into_iter().enumerate() {
        let name = raw.trim();
        // 只接受 chat-images 目录下的直接文件名：拒绝绝对路径、目录分隔符、
        // 穿越（..）。兼容存量的 ".CodePapr/chat-images/" 与裸 "chat-images/" 前缀。
        let file_name = name
            .strip_prefix(&format!("{PROJECT_STORAGE_DIR}/{CHAT_IMAGES_DIR}/"))
            .or_else(|| name.strip_prefix(&format!("{CHAT_IMAGES_DIR}/")))
            .filter(|candidate| {
                !candidate.is_empty()
                    && !candidate.contains('/')
                    && !candidate.contains('\\')
                    && !candidate.contains("..")
            });
        let Some(file_name) = file_name else { continue };

        let extension = Path::new(file_name)
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase());
        let Some(media_type) = extension.as_deref().and_then(extension_to_media_type) else {
            continue;
        };

        let target = base_dir.join(file_name);
        // 拒绝符号链接，且规范化后必须仍在工作区内（纵深防御）。
        let Ok(meta) = fs::symlink_metadata(&target) else {
            continue;
        };
        // A file larger than an empty page cannot fit on retry. Skip it
        // like a missing file so every continuation makes forward progress.
        if !meta.is_file() || meta.len() == 0 || meta.len() > single_limit as u64 {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&target) else {
            continue;
        };
        if !path_is_same_or_child(&canonical, &workspace) {
            continue;
        }
        if meta.len() > remaining as u64 {
            next_index = Some(index);
            break;
        }
        let Ok(file) = fs::File::open(canonical) else {
            continue;
        };
        // Size can change after stat. Read at most one extra byte, never
        // return a truncated image, and retry growth on a fresh page.
        let mut data = Vec::with_capacity(meta.len() as usize + 1);
        let mut reader = file.take(remaining.min(single_limit) as u64 + 1);
        if reader.read_to_end(&mut data).is_err() || data.is_empty() || data.len() > single_limit {
            continue;
        }
        if data.len() > remaining {
            next_index = Some(index);
            break;
        }
        remaining -= data.len();

        images.push(ChatImageEntry {
            path: relative_image_path(file_name),
            media_type: media_type.to_string(),
            data: base64::engine::general_purpose::STANDARD.encode(&data),
        });
    }

    Ok(LoadChatImagesResult { images, next_index })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::TestWorkspace;

    fn png_base64(payload: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(payload)
    }

    #[cfg(any(unix, windows))]
    #[test]
    fn image_save_never_publishes_an_unreadable_reference_outside_the_project() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir as symlink;

        for redirected in [PROJECT_STORAGE_DIR, ".CodePapr/chat-images"] {
            let fixture = TestWorkspace::new("chat-linked-folder");
            let project = fixture.file_path("project");
            let other = fixture.file_path("other");
            fs::create_dir(&other).unwrap();
            let link = project.join(redirected);
            fs::create_dir_all(link.parent().unwrap()).unwrap();
            if let Err(err) = symlink(&other, &link) {
                #[cfg(windows)]
                if err.raw_os_error() == Some(1314) {
                    return;
                }
                panic!("could not prepare linked directory: {err}");
            }
            let result = save_chat_image_impl(
                project.to_string_lossy().into_owned(),
                "image/png".into(),
                png_base64(b"synthetic"),
            );
            assert!(result.is_err(), "{redirected}: {result:?}");
            assert_eq!(fs::read_dir(&other).unwrap().count(), 0);
        }
    }

    #[test]
    fn save_and_load_chat_image_roundtrip() {
        let workspace = TestWorkspace::new("chat-image-roundtrip");
        let ws = workspace.workspace_arg();
        let data = png_base64(b"fake-png-bytes");

        let saved = save_chat_image_impl(ws.clone(), "image/png".to_string(), data.clone())
            .expect("save should succeed");
        assert!(saved.path.starts_with(".CodePapr/chat-images/"));
        assert!(workspace.file_path(&saved.path).exists());

        let loaded = load_chat_images_impl(ws, vec![saved.path.clone()]).expect("load");
        assert_eq!(loaded.images.len(), 1);
        assert_eq!(loaded.images[0].path, saved.path);
        assert_eq!(loaded.images[0].media_type, "image/png");
        assert_eq!(loaded.images[0].data, data);
    }

    #[test]
    fn save_chat_image_rejects_unknown_media_type_and_empty_data() {
        let workspace = TestWorkspace::new("chat-image-reject");
        let ws = workspace.workspace_arg();

        let err = save_chat_image_impl(ws.clone(), "application/pdf".to_string(), png_base64(b"x"))
            .expect_err("unknown media type must fail");
        assert!(err.contains("不支持的图片类型"), "got: {err}");

        let err = save_chat_image_impl(ws, "image/png".to_string(), String::new())
            .expect_err("empty data must fail");
        assert!(err.contains("为空") || err.contains("base64"), "got: {err}");
    }

    #[test]
    fn load_chat_images_skips_traversal_and_unknown_paths() {
        let workspace = TestWorkspace::new("chat-image-traversal");
        let ws = workspace.workspace_arg();
        let data = png_base64(b"legit");
        let saved = save_chat_image_impl(ws.clone(), "image/png".to_string(), data)
            .expect("save should succeed");

        let loaded = load_chat_images_impl(
            ws,
            vec![
                saved.path.clone(),
                "../evil.png".to_string(),
                "../../etc/passwd".to_string(),
                ".CodePapr/chat-images/../secret.png".to_string(),
                "/etc/passwd".to_string(),
                ".CodePapr/chat-images/missing.png".to_string(),
            ],
        )
        .expect("load should succeed with skips");
        assert_eq!(loaded.images.len(), 1);
        assert_eq!(loaded.images[0].path, saved.path);
    }

    #[test]
    fn image_pages_count_skips_and_never_slice_images_or_repeat_the_same_path() {
        let fixture = TestWorkspace::new("image-pages");
        let ws = fixture.workspace_arg();
        let dir = fixture.file_path(".CodePapr/chat-images");
        fs::create_dir_all(&dir).unwrap();
        for (name, len) in [("large", 10), ("a", 4), ("b", 5), ("empty", 0), ("c", 2)] {
            fs::write(dir.join(format!("{name}.png")), vec![1; len]).unwrap();
        }
        let paths: Vec<_> = ["large", "a", "b", "missing", "empty", "c"]
            .map(|name| format!(".CodePapr/chat-images/{name}.png"))
            .into();
        let first = read_image_page(ws.clone(), paths.clone(), 9).unwrap();
        assert_eq!(first.next_index, Some(5));
        assert_eq!(first.images.len(), 2);
        assert_eq!(first.images[0].data, png_base64(&[1; 4]));
        assert_eq!(first.images[1].data, png_base64(&[1; 5]));
        let rest = paths[5..].to_vec();
        let next = read_image_page(ws.clone(), rest.clone(), 9).unwrap();
        assert_eq!(next.images[0].path, paths[5]);
        assert_eq!(next.next_index, None);
        // The next item can grow after the first page was published.
        fs::write(dir.join("c.png"), [1; 10]).unwrap();
        let skipped = read_image_page(ws.clone(), rest, 9).unwrap();
        assert!(skipped.images.is_empty());
        assert_eq!(skipped.next_index, None);
        let legacy = load_chat_images_impl(ws, paths).unwrap();
        assert_eq!(legacy.images.len(), 4);
        assert!(serde_json::to_value(legacy)
            .unwrap()
            .get("nextIndex")
            .is_none());
    }

    #[test]
    fn load_chat_images_enforces_batch_limit() {
        let workspace = TestWorkspace::new("chat-image-batch");
        let ws = workspace.workspace_arg();
        let paths: Vec<String> = (0..MAX_BATCH_PATHS + 1)
            .map(|i| format!(".CodePapr/chat-images/f{i}.png"))
            .collect();
        let err = load_chat_images_impl(ws, paths).expect_err("batch limit must fail");
        assert!(err.contains("过多"), "got: {err}");
    }
}
