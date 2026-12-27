use std::{fs, path::Path};

/// Do not follow nested symlinks or count the same tool through a cycle. On Windows
/// the directory entry already contains its type and length. Calling Path::is_dir
/// here would open another metadata query for every file of the .NET SDK.
pub(super) fn directory_size(path: &Path) -> u64 {
    let Ok(meta) = path.metadata() else {
        return 0;
    };
    if meta.is_file() {
        return meta.len();
    }
    if !meta.is_dir() {
        return 0;
    }
    let mut total = 0u64;
    let mut stack = vec![path.to_path_buf()];
    let mut visited = 0;
    while let Some(dir) = stack.pop() {
        let Ok(entries) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            visited += 1;
            if visited > 200_000 {
                return total;
            }
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            if kind.is_dir() {
                stack.push(entry.path());
            } else if kind.is_file() {
                if let Ok(meta) = entry.metadata() {
                    total = total.saturating_add(meta.len());
                }
            }
        }
    }
    total
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_reflect_changes_within_an_existing_runtime() {
        let root = crate::test_helpers::TestWorkspace::new("lsp-inventory");
        let bin = root.path.join("工具").join("bin");
        fs::create_dir_all(&bin).unwrap();
        let file = bin.join("tool");
        assert_eq!(directory_size(&file), 0);
        fs::write(&file, b"old").unwrap();
        assert_eq!(directory_size(&file), 3);
        assert_eq!(directory_size(&root.path), 3);
        fs::write(&file, b"longer").unwrap();
        fs::write(root.path.join("second"), b"new").unwrap();
        assert_eq!(directory_size(&root.path), 9);
        fs::remove_file(file).unwrap();
        assert_eq!(directory_size(&root.path), 3);
    }

    #[test]
    #[cfg(any(unix, windows))]
    fn directory_aliases_do_not_double_count_pack_contents() {
        #[cfg(unix)]
        use std::os::unix::fs::symlink;
        #[cfg(windows)]
        use std::os::windows::fs::symlink_dir as symlink;
        let root = crate::test_helpers::TestWorkspace::new("lsp-inventory");
        let bin = root.path.join("bin");
        fs::create_dir(&bin).unwrap();
        fs::write(bin.join("tool"), b"abc").unwrap();
        if let Err(e) = symlink(&bin, root.path.join("alias")) {
            if cfg!(windows) && e.raw_os_error() == Some(1314) {
                return;
            }
            panic!("{e}");
        }
        assert_eq!(directory_size(&root.path), 3);
    }
}
