use crate::snapshot::ignore_resolver::git_relative_path;
use git2::{Index, Tree};
use std::fs;
use std::path::{Path, PathBuf};

/// Undo should leave unrelated new files and files exposed by an ignore-rule
/// change alone. A path that blocks the requested file/directory conversion
/// still belongs in the preview and backup.
pub(super) fn keep_on_undo(index: &Index, target: &Tree<'_>, path: &Path) -> bool {
    index.get_path(path, 0).is_none()
        && target.get_path(path).is_err()
        && !path
            .ancestors()
            .skip(1)
            .filter(|p| !p.as_os_str().is_empty())
            .any(|p| {
                target
                    .get_path(p)
                    .is_ok_and(|entry| entry.kind() == Some(git2::ObjectType::Blob))
            })
}

/// A checkout can replace an ancestor file with a directory or a whole
/// directory with one file. Neither may discard entries omitted by the walker.
pub(crate) fn check_unbacked(
    workspace: &Path,
    before: &Tree<'_>,
    path: &Path,
) -> Result<(), String> {
    let check_file = |relative: &Path, kind: fs::FileType| {
        let backed = |p: &Path| {
            before
                .get_path(&git_relative_path(p))
                .is_ok_and(|entry| entry.kind() == Some(git2::ObjectType::Blob))
        };
        // On a case-insensitive volume the name on disk can differ from the
        // requested spelling. Verify the actual file is in the backup too.
        let actual = || {
            let root = dunce::canonicalize(workspace).ok()?;
            let resolved = dunce::canonicalize(workspace.join(relative)).ok()?;
            Some(backed(resolved.strip_prefix(root).ok()?))
        };
        if kind.is_file() && (backed(relative) || actual() == Some(true)) {
            Ok(())
        } else {
            Err(format!(
                "无法覆盖未备份的文件 {}，请先移走该文件再重试",
                relative.display()
            ))
        }
    };
    let check_error = |e| format!("无法检查未备份文件 {}：{e}", path.display());
    let mut relative = PathBuf::new();
    for part in path {
        relative.push(part);
        match fs::symlink_metadata(workspace.join(&relative)) {
            Ok(meta) if meta.is_dir() && !meta.is_symlink() => {}
            Ok(meta) => return check_file(&relative, meta.file_type()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(check_error(e)),
        }
    }
    // Do not apply ignore rules or follow links when checking a directory
    // about to be replaced. Every file below it must have a backup.
    let mut pending = vec![relative];
    while let Some(dir) = pending.pop() {
        for entry in fs::read_dir(workspace.join(&dir)).map_err(check_error)? {
            let entry = entry.map_err(check_error)?;
            let child = dir.join(entry.file_name());
            let kind = entry.file_type().map_err(check_error)?;
            if kind.is_dir() && !kind.is_symlink() {
                pending.push(child);
            } else {
                check_file(&child, kind)?;
            }
        }
    }
    Ok(())
}
