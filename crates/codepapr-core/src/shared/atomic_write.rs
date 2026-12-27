//! Publish only complete writes. Keep the temporary file on the target
//! volume so a failed write, sync, validation or rename leaves the old file intact.
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

/// 写入临时文件且绝不同时打开符号链接（O_EXCL）：tmp 路径若已被预置为
/// symlink 或任意文件（预测性攻击），创建直接失败，不会写穿到其它路径。
pub(crate) fn write_tmp_file_exclusive(
    tmp: &Path,
    write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> std::io::Result<()> {
    write_exclusive(tmp, &mut fs::OpenOptions::new(), write).map(drop)
}

fn write_exclusive(
    tmp: &Path,
    options: &mut fs::OpenOptions,
    write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
) -> std::io::Result<fs::File> {
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW);
    }
    let mut file = options.open(tmp)?;
    if let Err(err) = write(&mut file) {
        if same_file(&file, tmp) {
            let _ = fs::remove_file(tmp);
        }
        return Err(err);
    }
    Ok(file)
}

// A sync tool may move a temporary file and reuse its name while the writer
// is waiting to publish. Never assume the path still names the open file.
fn same_file(file: &fs::File, path: &Path) -> bool {
    let (Ok(held), Ok(current)) = (file.metadata(), fs::symlink_metadata(path)) else {
        return false;
    };
    if !current.is_file() || current.len() != held.len() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        (held.dev(), held.ino()) == (current.dev(), current.ino())
    }
    #[cfg(not(unix))]
    {
        held.created().ok() == current.created().ok()
            && held.modified().ok() == current.modified().ok()
    }
}

/// A matching filename alone is not enough: users can have .cp-*.tmp files.
/// A separate handle detects an active publisher, including another host.
pub(crate) fn is_staging(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    if name.len() != 24
        || !name.starts_with(".cp-")
        || !name.ends_with(".tmp")
        || !name.as_bytes()[4..20].iter().all(u8::is_ascii_hexdigit)
    {
        return false;
    }
    if !fs::symlink_metadata(path).is_ok_and(|meta| meta.is_file()) {
        return false;
    }
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    options.open(path).is_ok_and(locked)
}

fn locked(file: fs::File) -> bool {
    matches!(file.try_lock_shared(), Err(fs::TryLockError::WouldBlock))
}

#[cfg(unix)]
fn replacement_permissions(target: &Path) -> std::io::Result<Option<fs::Permissions>> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    // rename() only requires a writable parent. Check the actual file without
    // truncating it, including ACLs and group access. Never copy privilege bits.
    let file = match fs::OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(target)
    {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error),
    };
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.permissions().readonly() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    Ok(Some(fs::Permissions::from_mode(
        metadata.permissions().mode() & 0o777,
    )))
}

/// Reading follows a file link, but renaming over it replaces the link itself.
/// Only inspect the last component. Linked workspaces and parent directories are valid.
pub(crate) fn reject_file_symlink(target: &Path) -> Result<(), String> {
    match fs::symlink_metadata(target) {
        Ok(meta) if meta.is_symlink() => Err(format!(
            "写入目标 {} 是符号链接，请指定实际文件路径",
            target.display()
        )),
        Ok(meta) if !meta.is_file() => Err(format!("写入目标 {} 不是普通文件", target.display())),
        Ok(_) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("无法检查写入目标 {}: {error}", target.display())),
    }
}

pub(crate) struct StagedFile<'a> {
    target: &'a Path,
    tmp: PathBuf,
    file: fs::File,
    published: bool,
}

impl<'a> StagedFile<'a> {
    pub(crate) fn new(target: &'a Path, bytes: &[u8]) -> Result<Self, String> {
        Self::prepare(target, None, None, |file| file.write_all(bytes))
    }

    pub(crate) fn from_git_blob(
        target: &'a Path,
        bytes: &[u8],
        executable: bool,
        saved: Option<&fs::Permissions>,
    ) -> Result<Self, String> {
        Self::prepare(target, Some(executable), saved, |file| {
            file.write_all(bytes)
        })
    }

    fn prepare(
        target: &'a Path,
        _git_executable: Option<bool>,
        _saved: Option<&fs::Permissions>,
        write: impl FnOnce(&mut fs::File) -> std::io::Result<()>,
    ) -> Result<Self, String> {
        // Do not append to the basename: a valid long Windows filename can
        // already use most of the available characters in a path component.
        let tmp = target.with_file_name(format!(".cp-{:016x}.tmp", rand::random::<u64>()));
        let mut options = fs::OpenOptions::new();
        #[cfg(unix)]
        let permissions = replacement_permissions(target)
            .map_err(|err| format!("无法写入原文件 {}: {err}", target.display()))?
            .or_else(|| {
                // A branch switch can remove a file before rollback. The
                // original permissions are available only in that transaction.
                use std::os::unix::fs::PermissionsExt;
                _saved.map(|p| fs::Permissions::from_mode(p.mode() & 0o777))
            });
        #[cfg(unix)]
        if permissions.is_some() {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let lock = write_exclusive(&tmp, &mut options, |file| {
            // Keep unpublished contents out of workspace snapshots and Git
            // until the rename. The OS releases this on an abnormal exit too.
            file.lock()?;
            write(file)?;
            #[cfg(unix)]
            if let Some(permissions) = permissions {
                file.set_permissions(permissions)?;
            }
            // Git stores only the executable flag. Preserve the other access
            // restrictions (including umask on a new file) before publication.
            #[cfg(unix)]
            if let Some(executable) = _git_executable {
                use std::os::unix::fs::PermissionsExt;
                let old = file.metadata()?.permissions().mode() & 0o777;
                if (old & 0o100 != 0) != executable {
                    let mode = if executable {
                        old | ((old & 0o444) >> 2)
                    } else {
                        old & !0o111
                    };
                    file.set_permissions(fs::Permissions::from_mode(mode))?;
                }
            }
            // A delayed allocation failure can surface only when flushing.
            file.sync_all()
        })
        .map_err(|err| format!("写入临时文件 {} 失败: {err}", tmp.display()))?;
        Ok(Self {
            target,
            tmp,
            file: lock,
            published: false,
        })
    }

    fn owns_temporary_file(&self) -> bool {
        // Windows can reuse the creation time of a recently moved file. The
        // exclusive lock stays with our handle, even on a same-size rename.
        same_file(&self.file, &self.tmp)
            && (!cfg!(windows) || fs::File::open(&self.tmp).is_ok_and(locked))
    }

    pub(crate) fn check_target(&self) -> Result<(), String> {
        if !self.owns_temporary_file() {
            return Err(format!(
                "临时文件已变化，已中止写入 {}",
                self.target.display()
            ));
        }
        reject_file_symlink(self.target)
    }

    pub(crate) fn publish(mut self) -> Result<(), String> {
        self.check_target()?;
        fs::rename(&self.tmp, self.target)
            .map_err(|err| format!("写入文件 {} 失败: {err}", self.target.display()))?;
        self.published = true;
        Ok(())
    }
}

impl Drop for StagedFile<'_> {
    fn drop(&mut self) {
        if !self.published && self.owns_temporary_file() {
            let _ = fs::remove_file(&self.tmp);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shared::write_file_rejecting_symlink;
    use crate::test_helpers::TestWorkspace;

    #[test]
    fn moved_staging_file_cannot_publish_or_remove_the_file_reusing_its_name() {
        for publish in [true, false] {
            let ws = TestWorkspace::new("stage-reused");
            let file = ws.file_path("notes.txt");
            fs::write(&file, "old").unwrap();
            let staged = StagedFile::new(&file, b"draft").unwrap();
            let tmp = staged.tmp.clone();
            fs::rename(&tmp, ws.file_path("moved")).unwrap();
            fs::write(&tmp, "other").unwrap();
            if publish {
                assert!(staged.publish().is_err());
            } else {
                drop(staged);
            }
            assert_eq!(fs::read(&file).unwrap(), b"old");
            assert_eq!(fs::read(tmp).unwrap(), b"other");
            assert_eq!(fs::read(ws.file_path("moved")).unwrap(), b"draft");
        }
    }

    #[test]
    fn checkpoints_and_stage_all_exclude_only_live_unpublished_files() {
        use crate::git_operations::stage::git_stage_impl;
        use crate::snapshot::SnapshotEngine;
        let ws = TestWorkspace::new("stage-live");
        let engine = SnapshotEngine::new(&ws.path);
        assert!(engine.ensure().ready);
        let user_file = ws.file_path(".cp-0123456789abcdef.tmp");
        fs::write(&user_file, "user file").unwrap();
        let path = ws.file_path("notes.txt");
        let staged = StagedFile::new(&path, b"not yet saved").unwrap();
        let tmp = staged.tmp.strip_prefix(&ws.path).unwrap().to_path_buf();
        assert!(is_staging(&staged.tmp));
        assert!(!is_staging(&user_file));
        engine.create("checkpoint").unwrap();
        let repo = git2::Repository::open(ws.file_path(".CodePapr/git")).unwrap();
        let tree = repo.head().unwrap().peel_to_tree().unwrap();
        assert!(tree.get_path(&tmp).is_err());
        assert!(tree
            .get_path(Path::new(user_file.file_name().unwrap()))
            .is_ok());
        fs::write(&user_file, "user edit").unwrap();
        assert!(git_stage_impl(&ws.path, true, &[]).ok);
        let index = repo.index().unwrap();
        assert!(index.get_path(&tmp, 0).is_none());
        let user = index
            .get_path(Path::new(user_file.file_name().unwrap()), 0)
            .unwrap();
        assert_eq!(repo.find_blob(user.id).unwrap().content(), b"user edit");
        staged.publish().unwrap();
        assert!(!ws.path.join(tmp).exists());
        assert_eq!(fs::read(path).unwrap(), b"not yet saved");
    }

    #[test]
    fn failed_or_abandoned_staging_keeps_the_previous_file_and_removes_temporary_data() {
        let ws = TestWorkspace::new("stage-failed");
        let path = ws.file_path("notes.txt");
        fs::write(&path, "previous").unwrap();
        let result = StagedFile::prepare(&path, None, None, |file| {
            file.write_all(b"partial")?;
            Err(std::io::Error::other("out of space"))
        });
        assert!(result.is_err());
        let staged = StagedFile::new(&path, b"not published").unwrap();
        drop(staged);
        assert_eq!(fs::read(&path).unwrap(), b"previous");
        assert_eq!(fs::read_dir(&ws.path).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn a_locked_destination_never_gets_truncated_before_replacement() {
        use std::os::windows::fs::OpenOptionsExt;
        let ws = TestWorkspace::new("stage-sharing");
        let path = ws.file_path("notes.txt");
        fs::write(&path, "previous").unwrap();
        // Allow direct writes and reads, but not a rename over this open file.
        let held = fs::OpenOptions::new()
            .read(true)
            .share_mode(3)
            .open(&path)
            .unwrap();
        assert!(write_file_rejecting_symlink(&path, &ws.path, b"next").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"previous");
        assert_eq!(fs::read_dir(&ws.path).unwrap().count(), 1);
        drop(held);
        write_file_rejecting_symlink(&path, &ws.path, b"next").unwrap();
        assert_eq!(fs::read(&path).unwrap(), b"next");
    }

    #[cfg(unix)]
    #[test]
    fn a_shared_binary_write_preserves_private_mode_and_rejects_a_readonly_target() {
        use std::os::unix::fs::PermissionsExt;
        let ws = TestWorkspace::new("stage-mode");
        let base = ws.path.canonicalize().unwrap();
        let path = base.join("data");
        fs::write(&path, "old").unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        write_file_rejecting_symlink(&path, &base, b"new").unwrap();
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
        fs::set_permissions(&path, fs::Permissions::from_mode(0o444)).unwrap();
        assert!(write_file_rejecting_symlink(&path, &base, b"other").is_err());
        assert_eq!(fs::read(&path).unwrap(), b"new");
    }
}
