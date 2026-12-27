//! Apply only the paths displayed in the preview. A forced checkout can unlink
//! a file long after checking it, or overwrite a save made during the checkout.
use crate::shared::atomic_write::StagedFile;
use git2::{ObjectType, Oid, Repository, Tree};
use std::fs;
use std::io::ErrorKind;
use std::path::{Component, Path};

pub(crate) fn validate(path: &Path, mode: Option<i32>) -> Result<(), String> {
    for part in path.components() {
        let Component::Normal(name) = part else {
            return Err(format!("无效的快照路径：{}", path.display()));
        };
        let name = name.to_string_lossy();
        if [".git", ".CodePapr", ".codepapr_git_backup"]
            .iter()
            .any(|s| name.eq_ignore_ascii_case(s))
            || (cfg!(windows) && (name.contains(':') || name.ends_with([' ', '.'])))
        {
            return Err(format!("不能恢复受保护的路径：{}", path.display()));
        }
    }
    if mode.is_some_and(|mode| !matches!(mode, 0o100644 | 0o100755)) {
        return Err(format!("仅支持恢复普通文件：{}", path.display()));
    }
    Ok(())
}

fn parents(workspace: &Path, path: &Path, create: bool) -> Result<(), String> {
    let mut current = workspace.to_path_buf();
    for component in path.parent().ok_or("无效的快照路径")? {
        current.push(component);
        match fs::symlink_metadata(&current) {
            Ok(meta) if meta.is_dir() => {}
            Err(e) if create && e.kind() == ErrorKind::NotFound => {
                fs::create_dir(&current).map_err(|e| e.to_string())?;
            }
            _ => return Err(format!("目录已变动：{}", current.display())),
        }
    }
    Ok(())
}

fn verify(path: &Path, original: Option<Oid>) -> Result<(), String> {
    let unchanged = match (fs::symlink_metadata(path), original) {
        (Ok(meta), Some(oid)) if meta.is_file() => {
            Oid::hash_file(ObjectType::Blob, path).map_err(|e| e.to_string())? == oid
        }
        (Err(e), None) if e.kind() == ErrorKind::NotFound => true,
        _ => false,
    };
    if unchanged {
        Ok(())
    } else {
        Err(format!(
            "文件在恢复期间发生变化，已保留：{}",
            path.display()
        ))
    }
}

pub(crate) fn apply<'a>(
    repo: &Repository,
    workspace: &Path,
    before: &Tree<'_>,
    target: &Tree<'_>,
    deleted: impl IntoIterator<Item = &'a Path>,
    written: impl IntoIterator<Item = &'a Path>,
) -> Result<(), String> {
    // Remove each backed-up file only once. Never sweep again after writing:
    // an editor may already have recreated the same path.
    for path in deleted {
        let Some(entry) = before
            .get_path(path)
            .ok()
            .filter(|entry| entry.kind() == Some(ObjectType::Blob))
        else {
            // A staged deletion can be entirely absent from the worktree.
            continue;
        };
        parents(workspace, path, false)?;
        let abs = workspace.join(path);
        verify(&abs, Some(entry.id()))?;
        fs::remove_file(&abs).map_err(|e| format!("删除 {} 失败：{e}", path.display()))?;
        for parent in path.ancestors().skip(1) {
            if parent.as_os_str().is_empty() || fs::remove_dir(workspace.join(parent)).is_err() {
                break;
            }
        }
    }
    for path in written {
        write(repo, workspace, before, target, path, None)?;
    }
    Ok(())
}

pub(crate) fn write(
    repo: &Repository,
    workspace: &Path,
    before: &Tree<'_>,
    target: &Tree<'_>,
    path: &Path,
    saved: Option<&fs::Permissions>,
) -> Result<(), String> {
    let new = target.get_path(path).map_err(|e| e.to_string())?;
    let old = before
        .get_path(path)
        .ok()
        .filter(|entry| entry.kind() == Some(ObjectType::Blob));
    if old
        .as_ref()
        .is_some_and(|entry| entry.id() == new.id() && entry.filemode() == new.filemode())
    {
        // The selection may include changes confined to the staging area.
        return Ok(());
    }
    parents(workspace, path, true)?;
    let abs = workspace.join(path);
    if old.is_none() && fs::symlink_metadata(&abs).is_ok_and(|m| m.is_dir()) {
        // A directory-to-file conversion is safe only if nothing was left
        // behind by the exact deletions above. Never recursively remove.
        fs::remove_dir(&abs).map_err(|e| format!("无法替换目录 {}：{e}", path.display()))?;
    }
    let blob = repo
        .find_blob(new.id())
        .map_err(|e| format!("读取 {} 失败：{e}", path.display()))?;
    let staged =
        StagedFile::from_git_blob(&abs, blob.content(), new.filemode() == 0o100755, saved)?;
    parents(workspace, path, false)?;
    verify(&abs, old.map(|entry| entry.id()))?;
    staged.publish()
}
