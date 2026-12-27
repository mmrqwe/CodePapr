use ignore::WalkBuilder;
use std::collections::HashSet;
use std::path::{Path, PathBuf};

const MAX_FILESIZE: u64 = 100 * 1024 * 1024;

/// libgit2 的仓库相对路径 API（`index.add_path` / `tree.get_path`）只按
/// `/` 解析树条目。Windows 上 `collect_files` 返回的相对路径含 `\`，直接
/// 传入会匹配失败：快照悄悄漏掉文件、恢复时 `get_path` 误判"不在目标树"
/// 而把刚恢复的文件删掉。交给 git2 前统一转成正斜杠。
/// 仅 Windows 需要转换：POSIX 上 `\` 是合法文件名字符而非分隔符。
pub fn git_relative_path(relative: &Path) -> PathBuf {
    if cfg!(windows) {
        PathBuf::from(relative.to_string_lossy().replace('\\', "/"))
    } else {
        relative.to_path_buf()
    }
}

pub struct IgnoreResolver {
    workspace: PathBuf,
}

pub(super) fn index_path(bytes: &[u8]) -> Result<&Path, String> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        Ok(Path::new(std::ffi::OsStr::from_bytes(bytes)))
    }
    #[cfg(not(unix))]
    {
        Ok(Path::new(
            std::str::from_utf8(bytes).map_err(|e| e.to_string())?,
        ))
    }
}

// Parent rules and shadow defaults may hide previously tracked files after
// a project moves. Retry only missing index entries under the workspace's
// own ignore rules. Ancestor directories are not eligible as files.
fn tracked_shadow_files(
    root: &Path,
    mut tracked: WalkBuilder,
    seen: &HashSet<PathBuf>,
) -> Result<Option<ignore::Walk>, String> {
    let index = root.join(".CodePapr/git/.git/index");
    if !index.try_exists().map_err(|e| e.to_string())? {
        return Ok(None);
    }
    let index = git2::Index::open(&index).map_err(|e| e.to_string())?;
    let mut paths = HashSet::new();
    let mut dirs = HashSet::new();
    for entry in index.iter() {
        let path = index_path(&entry.path)?;
        if seen.contains(path) {
            continue;
        }
        let absolute = root.join(path);
        for parent in absolute.ancestors().skip(1) {
            if !parent.starts_with(root) || !dirs.insert(parent.to_owned()) {
                break;
            }
        }
        paths.insert(absolute);
    }
    if paths.is_empty() {
        return Ok(None);
    }
    tracked.parents(false).filter_entry(move |entry| {
        visible_entry(entry)
            && if entry.file_type().is_some_and(|kind| kind.is_dir()) {
                dirs.contains(entry.path())
            } else {
                paths.contains(entry.path())
            }
    });
    Ok(Some(tracked.build()))
}

fn visible_entry(entry: &ignore::DirEntry) -> bool {
    entry.depth() == 0
        || !matches!(
            entry.file_name().to_str(),
            Some(name) if name.eq_ignore_ascii_case(".git")
                || name.eq_ignore_ascii_case(".CodePapr")
                || name.eq_ignore_ascii_case(".codepapr_git_backup")
        )
}

#[derive(PartialEq)]
enum WalkMode {
    First,
    All,
    Checkpoint,
    Strict,
}

impl IgnoreResolver {
    pub fn new(workspace: &Path) -> Self {
        Self {
            workspace: workspace.to_path_buf(),
        }
    }

    pub fn collect_files(&self) -> Vec<PathBuf> {
        self.walk(MAX_FILESIZE, WalkMode::All).unwrap_or_default()
    }

    pub(super) fn has_files(&self) -> Result<bool, String> {
        self.walk(MAX_FILESIZE, WalkMode::First)
            .map(|files| !files.is_empty())
    }

    pub(super) fn checkpoint_files(&self) -> Result<Vec<PathBuf>, String> {
        self.walk(MAX_FILESIZE, WalkMode::Checkpoint)
    }

    /// Backup before a hard reset. Files over [`MAX_FILESIZE`] are not silently
    /// omitted: the reset is refused so undo still has the bytes.
    pub fn collect_files_for_backup(&self) -> Result<Vec<PathBuf>, String> {
        self.walk(MAX_FILESIZE, WalkMode::Strict)
            .map_err(|err| format!("备份快照不完整：{err}，已拒绝执行 reset"))
    }

    pub(crate) fn collect_files_for_stage(
        &self,
        include: impl Fn(&Path) -> Result<bool, String>,
    ) -> Result<Vec<PathBuf>, String> {
        self.walk_filtered(MAX_FILESIZE, WalkMode::Strict, include)
            .map_err(|err| format!("无法暂存全部文件：{err}"))
    }

    fn walk(&self, max_filesize: u64, mode: WalkMode) -> Result<Vec<PathBuf>, String> {
        self.walk_filtered(max_filesize, mode, |_| Ok(true))
    }

    fn walk_filtered(
        &self,
        max_filesize: u64,
        mode: WalkMode,
        include: impl Fn(&Path) -> Result<bool, String>,
    ) -> Result<Vec<PathBuf>, String> {
        let strict = mode != WalkMode::All;
        let mut builder = WalkBuilder::new(&self.workspace);
        builder
            .hidden(false)
            .require_git(false)
            .parents(true)
            .git_ignore(true)
            .git_exclude(true)
            .git_global(true)
            .ignore(true)
            .follow_links(false)
            .filter_entry(visible_entry);
        let exclude = self.workspace.join(".CodePapr/git/.git/info/exclude");
        let mut tracked = None;
        if exclude.try_exists().map_err(|e| e.to_string())? {
            builder.current_dir(&self.workspace);
            tracked = Some((builder.clone(), HashSet::new()));
            if let Some(error) = builder.add_ignore(exclude) {
                return Err(error.to_string());
            }
        }

        let mut files = Vec::new();
        let mut oversized_count = 0usize;
        let mut sample = Vec::new();
        let mut entries = builder.build();
        loop {
            let Some(entry) = entries.next() else {
                // The frequent has_files probe exits at the first file, without
                // opening or traversing the entire index.
                let Some((extra, seen)) = tracked.take() else {
                    break;
                };
                let Some(extra) = tracked_shadow_files(&self.workspace, extra, &seen)? else {
                    break;
                };
                entries = extra;
                continue;
            };
            let entry = match entry {
                Ok(entry) => entry,
                Err(err) if strict => return Err(format!("遍历文件失败：{err}")),
                Err(_) => continue,
            };
            let Some(ft) = entry.file_type() else {
                continue;
            };
            if !ft.is_file() || ft.is_symlink() {
                continue;
            }
            let Ok(relative) = entry.path().strip_prefix(&self.workspace) else {
                continue;
            };
            if crate::shared::atomic_write::is_staging(entry.path()) {
                // A previously tracked file is never silently removed from
                // a checkpoint, even if a different application locked it.
                let index = self.workspace.join(".CodePapr/git/.git/index");
                if !index.try_exists().map_err(|e| e.to_string())?
                    || git2::Index::open(&index)
                        .map_err(|e| e.to_string())?
                        .get_path(&git_relative_path(relative), 0)
                        .is_none()
                {
                    continue;
                }
            }
            if relative
                .components()
                .any(|c| c == std::path::Component::ParentDir)
            {
                continue;
            }
            // A staged or oversized file skipped below is already accounted
            // for. The fallback must neither re-read it nor count it twice.
            if let Some((_, seen)) = &mut tracked {
                seen.insert(relative.to_owned());
            }
            if !include(relative)? {
                continue;
            }
            let len = match entry.metadata() {
                Ok(meta) => meta.len(),
                Err(err) if strict => {
                    return Err(format!("无法读取 {} 的大小（{err}）", relative.display()));
                }
                Err(_) => continue,
            };
            if len > max_filesize {
                if mode == WalkMode::Strict {
                    oversized_count += 1;
                    if sample.len() < 5 {
                        sample.push(relative.display().to_string());
                    }
                }
                continue;
            }
            files.push(relative.to_path_buf());
            if mode == WalkMode::First {
                break;
            }
        }
        if oversized_count > 0 {
            return Err(format!(
                "{oversized_count} 个文件超过 {max_filesize} 字节（{}）",
                sample.join(", ")
            ));
        }
        Ok(files)
    }
}

#[cfg(test)]
mod parent_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn backup_refuses_files_over_the_limit() {
        let workspace =
            std::env::temp_dir().join(format!("codepapr-backup-limit-{}", std::process::id()));
        let _ = fs::remove_dir_all(&workspace);
        fs::create_dir_all(&workspace).unwrap();
        fs::write(workspace.join("small.txt"), b"ok").unwrap();
        fs::write(workspace.join("big.bin"), vec![0u8; 32]).unwrap();

        let resolver = IgnoreResolver::new(&workspace);
        let err = resolver
            .walk(8, WalkMode::Strict)
            .expect_err("oversize file must fail the backup");
        assert!(err.contains("超过 8 字节"), "{err}");
        let files = resolver.walk(8, WalkMode::All).unwrap();
        assert!(files.iter().any(|path| path.ends_with("small.txt")));
        assert!(files.iter().all(|path| !path.ends_with("big.bin")));
        let _ = fs::remove_dir_all(&workspace);
    }
}
