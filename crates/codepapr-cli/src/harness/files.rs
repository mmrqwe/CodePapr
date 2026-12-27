use serde_json::Value;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

fn parent(path: &Path) -> &Path {
    path.parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."))
}

fn resolved(path: &Path) -> io::Result<PathBuf> {
    match path.canonicalize() {
        Ok(path) => Ok(path),
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let name = path.file_name().ok_or(err)?;
            Ok(parent(path).canonicalize()?.join(name))
        }
        Err(err) => Err(err),
    }
}

/// Check for aliases before opening a trace or running the model.
pub fn validate(
    events: Option<&Path>,
    result: Option<&Path>,
    inputs: [Option<&Path>; 2],
) -> Result<(), String> {
    let mut outputs = Vec::new();
    for path in [events, result].into_iter().flatten() {
        let output = resolved(path).map_err(|err| format!("{}: {err}", path.display()))?;
        if output.is_dir() {
            return Err(format!("Output path is a directory: {}", path.display()));
        }
        let same_path = |other: &Path| {
            output == other
                || (cfg!(windows) && output.as_os_str().eq_ignore_ascii_case(other.as_os_str()))
        };
        if outputs.iter().any(|other: &PathBuf| same_path(other))
            || inputs
                .into_iter()
                .flatten()
                .filter_map(|p| resolved(p).ok())
                .any(|p| same_path(&p))
        {
            return Err(format!(
                "Conflicting run input or output paths: {}",
                path.display()
            ));
        }
        outputs.push(output);
    }
    Ok(())
}

/// A failed result write must not truncate the last successful document.
pub fn write_result(path: &Path, result: &Value) -> io::Result<()> {
    let mut temp = tempfile::NamedTempFile::new_in(parent(path))?;
    let mut writer = io::BufWriter::new(temp.as_file_mut());
    serde_json::to_writer_pretty(&mut writer, result)?;
    writer.flush()?;
    drop(writer);
    temp.persist(path).map_err(|err| err.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn output_paths_are_distinct_even_before_files_exist() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("result.json");
        let alias = dir.path().join("./result.json");
        assert!(validate(Some(&path), Some(&alias), [None; 2]).is_err());
        assert!(validate(None, Some(&path), [None, Some(&alias)]).is_err());
        assert!(!path.exists());
        write_result(&path, &json!({"value": 1})).unwrap();
        write_result(&path, &json!({"value": 2})).unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&std::fs::read(path).unwrap()).unwrap()["value"],
            2
        );
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
