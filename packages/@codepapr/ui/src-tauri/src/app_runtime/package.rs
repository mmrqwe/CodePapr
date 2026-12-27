use super::{app_dir_path, skip_app_export_entry};
use crate::app_market_install::AppData;
use std::{fs, io, path::Path};

// Snapshots and exports must agree on which files belong to the application.
// An unreadable entry is a failed package, not a successful partial copy.
fn visit_tree(
    root: &Path,
    relative: &Path,
    visit: &mut impl FnMut(&Path, &Path, bool) -> Result<(), String>,
) -> Result<(), String> {
    let dir = root.join(relative);
    let failed = |err: io::Error| format!("读取应用目录 {} 失败: {err}", dir.display());
    for entry in fs::read_dir(&dir).map_err(failed)? {
        let entry = entry.map_err(failed)?;
        let name = entry.file_name();
        if skip_app_export_entry(&name.to_string_lossy()) {
            continue;
        }
        let next = relative.join(name);
        let source = entry.path();
        let kind = entry.file_type().map_err(failed)?;
        if !kind.is_dir() && !kind.is_file() {
            // File aliases must obey the same origin and private-data rules as direct paths.
            let target = source.canonicalize().map_err(failed)?;
            let local_file = target.is_file()
                && target.strip_prefix(root).is_ok_and(|path| {
                    !path
                        .iter()
                        .any(|part| skip_app_export_entry(&part.to_string_lossy()))
                });
            if !local_file {
                return Err(format!("无法打包非常规应用文件 {}", next.display()));
            }
        }
        visit(&source, &next, kind.is_dir())?;
        if kind.is_dir() {
            visit_tree(root, &next, visit)?;
        }
    }
    Ok(())
}

fn prune_versions(versions: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(versions) else {
        return;
    };
    let mut dirs: Vec<_> = entries
        .flatten()
        .filter_map(|entry| {
            if !entry.file_type().ok()?.is_dir() {
                return None;
            }
            let name = entry.file_name();
            let stamp = name.to_str()?.parse::<u64>().ok()?;
            (stamp >= 1_000_000_000_000).then(|| (stamp, entry.path()))
        })
        .collect();
    dirs.sort_by_key(|(stamp, _)| *stamp);
    let extra = dirs.len().saturating_sub(keep);
    for (_, path) in dirs.into_iter().take(extra) {
        let _ = fs::remove_dir_all(path);
    }
}

pub(super) fn snapshot(workspace: &str, id: &str) -> Result<Option<String>, String> {
    let data = AppData::for_id(id);
    let _job = data.try_package_operation()?;
    let source = app_dir_path(workspace, id)?;
    if !source.join("index.html").is_file() && !source.join("manifest.json").is_file() {
        return Ok(None);
    }
    let failed = |err: io::Error| format!("创建应用快照失败: {err}");
    let root = source.canonicalize().map_err(failed)?;
    let versions = root.join(".versions");
    fs::create_dir_all(&versions).map_err(failed)?;
    if versions.canonicalize().map_err(failed)? != versions {
        return Err("快照目录不能是链接".into());
    }
    let staged = tempfile::tempdir_in(&versions).map_err(failed)?;
    visit_tree(&root, Path::new(""), &mut |file, relative, directory| {
        let dest = staged.path().join(relative);
        if directory {
            fs::create_dir(dest).map_err(failed)?;
        } else {
            fs::copy(file, dest)
                .map_err(|err| format!("复制 {} 失败: {err}", relative.display()))?;
        }
        Ok(())
    })?;
    let mut stamp = codepapr_core::shared::unix_millis()?;
    while versions
        .join(stamp.to_string())
        .try_exists()
        .map_err(failed)?
    {
        stamp += 1;
    }
    let dest = versions.join(stamp.to_string());
    fs::rename(staged.path(), &dest).map_err(failed)?;
    prune_versions(&versions, 5);
    Ok(Some(dest.to_string_lossy().into_owned()))
}

pub(super) fn export(workspace: &str, id: &str, dest: &Path) -> Result<(), String> {
    if !dest
        .extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("zip"))
    {
        return Err("导出路径必须以 .zip 结尾".into());
    }
    let data = AppData::for_id(id);
    let _job = data.try_package_operation()?;
    let root = app_dir_path(workspace, id)?
        .canonicalize()
        .map_err(|err| format!("无法打开应用目录: {err}"))?;
    let failed = |err: io::Error| format!("导出 zip 失败: {err}");
    let parent = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    fs::create_dir_all(parent).map_err(failed)?;
    let parent = parent.canonicalize().map_err(failed)?;
    let dest = parent.join(dest.file_name().ok_or("导出文件名无效")?);
    let existing = match dest.symlink_metadata() {
        Ok(info) if info.is_file() => Some(dest.canonicalize().map_err(failed)?),
        Ok(_) => return Err("导出目标必须是普通文件".into()),
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => return Err(failed(err)),
    };
    // Complete and sync the sibling archive before replacing any previous export.
    let staged = tempfile::NamedTempFile::new_in(&parent).map_err(failed)?;
    let staging_path = staged.path().to_owned();
    let mut zip = zip::ZipWriter::new(staged);
    let options = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    visit_tree(&root, Path::new(""), &mut |file, relative, directory| {
        if directory || file == staging_path || existing.as_deref() == Some(file) {
            return Ok(());
        }
        let name = relative
            .to_str()
            .ok_or("应用文件名不是有效的 UTF-8")?
            .replace(std::path::MAIN_SEPARATOR, "/");
        let read_failed = |err: io::Error| format!("读取 {name} 失败: {err}");
        let mut input = fs::File::open(file).map_err(read_failed)?;
        let large = input.metadata().map_err(read_failed)?.len() >= u32::MAX as u64;
        zip.start_file(&name, options.large_file(large))
            .map_err(|err| format!("写入 {name} 失败: {err}"))?;
        io::copy(&mut input, &mut zip).map_err(read_failed)?;
        Ok(())
    })?;
    let staged = zip
        .finish()
        .map_err(|err| format!("完成 zip 失败: {err}"))?;
    staged.as_file().sync_all().map_err(failed)?;
    staged.persist(&dest).map_err(|err| failed(err.error))?;
    Ok(())
}
