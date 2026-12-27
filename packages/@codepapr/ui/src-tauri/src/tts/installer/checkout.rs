//! A repair fetches a fresh tree before touching the installed copy. Only
//! missing files are published, so models, settings and the venv stay put.
use std::{fs, io, path::Path};

pub(super) fn complete(root: &Path) -> bool {
    root.join("api.py").is_file() && root.join("requirements.txt").is_file()
}

pub(super) fn publish(staged: &Path, target: &Path) -> io::Result<()> {
    if !complete(staged) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "Downloaded code is missing api.py or requirements.txt",
        ));
    }
    let mut added = Vec::new();
    let result = merge(staged, target, &mut added);
    if result.is_err() {
        for (src, dst) in added.into_iter().rev() {
            let _ = fs::rename(dst, src);
        }
    }
    result
}

fn merge(
    src: &Path,
    dst: &Path,
    added: &mut Vec<(std::path::PathBuf, std::path::PathBuf)>,
) -> io::Result<()> {
    let existing = match fs::symlink_metadata(dst) {
        Ok(metadata) => metadata,
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            fs::rename(src, dst)?;
            added.push((src.into(), dst.into()));
            return Ok(());
        }
        Err(err) => return Err(err),
    };
    let incoming = fs::symlink_metadata(src)?;
    if existing.is_file() && incoming.is_file() {
        return Ok(());
    }
    if !existing.is_dir()
        || !incoming.is_dir()
        || super::super::voice_storage::is_link(&existing)
        || super::super::voice_storage::is_link(&incoming)
    {
        return Err(io::Error::other(format!(
            "Cannot merge code into {}",
            dst.display()
        )));
    }
    for entry in fs::read_dir(src)? {
        let entry = entry?;
        let name = entry.file_name();
        let next = dst.join(&name);
        if name == ".git" && next.exists() {
            continue;
        }
        merge(&entry.path(), &next, added)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn interrupted_code_repair_keeps_models_and_local_settings() {
        let root = tempfile::tempdir().unwrap();
        let install = root.path().join("gpt-sovits");
        let stage = root.path().join("clone");
        let model = install.join("GPT_SoVITS/pretrained_models/s2G488k.pth");
        fs::create_dir_all(model.parent().unwrap()).unwrap();
        fs::create_dir(install.join(super::super::VENV_DIR_NAME)).unwrap();
        fs::write(&model, b"local model").unwrap();
        fs::write(install.join("config.py"), b"local configuration").unwrap();
        fs::create_dir_all(stage.join("GPT_SoVITS")).unwrap();
        fs::write(stage.join("config.py"), b"default configuration").unwrap();
        fs::write(stage.join("api.py"), b"api").unwrap();
        assert!(publish(&stage, &install).is_err());
        assert!(!install.join("api.py").exists());
        fs::write(stage.join("requirements.txt"), b"requirements").unwrap();
        fs::write(stage.join("GPT_SoVITS/new.py"), b"module").unwrap();
        publish(&stage, &install).unwrap();
        assert!(complete(&install));
        assert!(install.join("GPT_SoVITS/new.py").is_file());
        assert_eq!(fs::read(model).unwrap(), b"local model");
        assert!(install.join(super::super::VENV_DIR_NAME).is_dir());
        assert_eq!(
            fs::read(install.join("config.py")).unwrap(),
            b"local configuration"
        );
    }
}
