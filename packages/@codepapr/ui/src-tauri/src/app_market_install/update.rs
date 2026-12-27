//! Updates use a private sibling directory. Until the final rename succeeds
//! the previous version can be restored without copying a live SQLite database.
use std::ffi::OsString;
use std::fs;
use std::io;
use std::path::Path;

pub(super) fn prepare(target: &Path) -> Result<tempfile::TempDir, String> {
    let parent = target.parent().ok_or("无法确定应用目录父路径")?;
    fs::create_dir_all(parent).map_err(|err| format!("创建应用根目录失败: {err}"))?;
    let transaction = tempfile::Builder::new()
        .prefix(".papr-install-")
        .tempdir_in(parent)
        .map_err(|err| format!("创建安装临时目录失败: {err}"))?;
    fs::create_dir(transaction.path().join("next"))
        .map_err(|err| format!("创建临时安装目录失败: {err}"))?;
    Ok(transaction)
}

pub(super) fn publish(transaction: tempfile::TempDir, target: &Path) -> Result<(), String> {
    if let Err(err) = swap_staging(&transaction.path().join("next"), target) {
        if transaction
            .path()
            .join("previous")
            .try_exists()
            .unwrap_or(true)
        {
            // A locked file can also block rollback. Retain BOTH versions.
            return Err(format!(
                "{err}，已保留恢复目录 {}",
                transaction.keep().display()
            ));
        }
        return Err(err);
    }
    Ok(())
}

fn user_data(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name == "data" || name == "db.sqlite" || name.starts_with("db.sqlite-")
}

fn remove_entry(path: &Path) -> io::Result<()> {
    if path.symlink_metadata()?.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

pub(super) fn swap_staging(staging: &Path, target: &Path) -> Result<(), String> {
    publish_with(staging, target, |from, to| fs::rename(from, to))
}

pub(super) fn publish_with(
    staging: &Path,
    target: &Path,
    publish: impl FnOnce(&Path, &Path) -> io::Result<()>,
) -> Result<(), String> {
    if !staging.is_dir() {
        return Err("未找到待发布的安装目录".into());
    }
    if !target.try_exists().map_err(|err| err.to_string())? {
        return publish(staging, target).map_err(|err| format!("安装应用失败: {err}"));
    }
    if !target
        .symlink_metadata()
        .map_err(|err| err.to_string())?
        .is_dir()
    {
        return Err("原应用路径不是普通目录，已停止更新".into());
    }

    let previous = staging.with_file_name("previous");
    let mut preserved: Vec<OsString> = Vec::new();
    // Check every entry, including iteration errors. Never discard a directory
    // merely because its data could not be enumerated.
    let collect = || -> io::Result<Vec<OsString>> {
        let mut keep = Vec::new();
        for entry in fs::read_dir(target)? {
            let name = entry?.file_name();
            if user_data(&name.to_string_lossy()) {
                let seed = staging.join(&name);
                if seed.try_exists()? {
                    remove_entry(&seed)?;
                }
                keep.push(name);
            }
        }
        Ok(keep)
    };
    let keep = collect().map_err(|err| format!("无法核对已有应用数据: {err}"))?;
    fs::rename(target, &previous).map_err(|err| format!("无法保留旧版应用: {err}"))?;
    let result = (|| {
        for name in keep {
            fs::rename(previous.join(&name), staging.join(&name))?;
            preserved.push(name);
        }
        publish(staging, target)
    })();
    if let Err(err) = result {
        let restore = || -> io::Result<()> {
            for name in preserved.iter().rev() {
                fs::rename(staging.join(name), previous.join(name))?;
            }
            fs::rename(&previous, target)
        };
        return match restore() {
            Ok(()) => Err(format!("更新失败，已恢复上一版本: {err}")),
            Err(rollback) => Err(format!("更新失败: {err}，自动恢复失败: {rollback}")),
        };
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn final_rename_failure_restores_every_moved_entry() {
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("demo");
        let staging = dir.path().join("next");
        fs::create_dir_all(target.join("data")).unwrap();
        fs::write(target.join("data/notes"), "notes").unwrap();
        fs::write(target.join("DB.sqlite"), "database").unwrap();
        fs::write(target.join("db.sqlite-shm"), "memory").unwrap();
        fs::write(target.join("main.js"), "v1").unwrap();
        fs::create_dir_all(staging.join("data")).unwrap();
        fs::write(staging.join("data/notes"), "bundled").unwrap();
        fs::write(staging.join("main.js"), "v2").unwrap();

        let err = publish_with(&staging, &target, |from, _| {
            assert_eq!(fs::read(from.join("data/notes")).unwrap(), b"notes");
            assert_eq!(fs::read(from.join("main.js")).unwrap(), b"v2");
            Err(io::ErrorKind::PermissionDenied.into())
        })
        .unwrap_err();
        assert!(err.contains("已恢复"));
        for (file, value) in [
            ("main.js", "v1"),
            ("data/notes", "notes"),
            ("DB.sqlite", "database"),
            ("db.sqlite-shm", "memory"),
        ] {
            assert_eq!(fs::read_to_string(target.join(file)).unwrap(), value);
        }
        assert!(!dir.path().join("previous").exists());
    }
}
