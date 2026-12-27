//! Workspace databases and SQLite journals must stay in the selected project.
use super::{PROJECT_DB_FILE, PROJECT_STORAGE_DIR};
use crate::workspace_fs::write::reject_file_symlink;
use std::fs;
use std::path::{Path, PathBuf};

pub(super) fn checked_db_path(workspace: &Path, create: bool) -> Result<PathBuf, String> {
    let directory = workspace.join(PROJECT_STORAGE_DIR);
    let path = directory.join(PROJECT_DB_FILE);
    if create {
        match fs::create_dir(&directory) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => {
                return Err(format!(
                    "创建项目状态目录 {} 失败: {e}",
                    directory.display()
                ))
            }
        }
    }
    match fs::symlink_metadata(&directory) {
        Ok(meta) if meta.is_dir() => {}
        Ok(_) => return Err("项目状态目录必须是项目内的普通目录".into()),
        Err(e) if !create && e.kind() == std::io::ErrorKind::NotFound => return Ok(path),
        Err(e) => return Err(format!("无法访问项目状态目录: {e}")),
    }
    // SQLite may open or unlink a stale journal even during the first read.
    reject_file_symlink(&path)?;
    for ext in ["sqlite-journal", "sqlite-wal", "sqlite-shm"] {
        let journal = path.with_extension(ext);
        let check = reject_file_symlink(&journal);
        #[cfg(windows)]
        let check = check.or_else(|err| recheck_removing_journal(&journal, err));
        check?;
    }
    Ok(path)
}

// The last SQLite handle may be closing a delete-pending journal. Windows
// briefly reports access denied before the name disappears. Only retry the
// same sidecar, never the database open or an already-started migration.
#[cfg(windows)]
fn recheck_removing_journal(path: &Path, first_error: String) -> Result<(), String> {
    use std::io::ErrorKind;

    match fs::symlink_metadata(path) {
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) if err.kind() == ErrorKind::PermissionDenied => {
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        _ => return Err(first_error),
    }
    reject_file_symlink(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::{inspect_project_schema, load_sessions, LEGACY_STATE_FILE};
    use crate::test_helpers::TestWorkspace;

    #[cfg(windows)]
    #[test]
    fn recheck_only_accepts_a_journal_after_pending_deletion_finishes() {
        let ws = TestWorkspace::new("project-journal-closing");
        let path = checked_db_path(&ws.path, true).unwrap();
        let journal = path.with_extension("sqlite-journal");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=DELETE; CREATE TABLE t(x); BEGIN; INSERT INTO t VALUES(1);",
        )
        .unwrap();
        let held = fs::File::open(&journal).unwrap();
        db.execute_batch("COMMIT").unwrap();

        // Filesystems that immediately unlink an open file skip the pending state.
        if let Err(error) = reject_file_symlink(&journal) {
            assert!(checked_db_path(&ws.path, false).is_err());
            drop(held);
            recheck_removing_journal(&journal, error).unwrap();
        } else {
            drop(held);
        }
        assert_eq!(checked_db_path(&ws.path, false).unwrap(), path);
        fs::create_dir(&journal).unwrap();
        assert!(checked_db_path(&ws.path, false).is_err());
    }

    #[test]
    fn journal_paths_must_be_regular_and_inspection_never_creates_the_storage_directory() {
        let ws = TestWorkspace::new("project-storage-paths");
        assert_eq!(inspect_project_schema(&ws.path).unwrap(), None);
        assert!(!ws.file_path(PROJECT_STORAGE_DIR).exists());
        let path = checked_db_path(&ws.path, true).unwrap();
        for ext in ["sqlite", "sqlite-journal", "sqlite-wal", "sqlite-shm"] {
            let dir = path.with_extension(ext);
            fs::create_dir(&dir).unwrap();
            assert!(inspect_project_schema(&ws.path).is_err());
            assert!(load_sessions(ws.workspace_arg()).is_err());
            assert!(dir.is_dir());
            fs::remove_dir(dir).unwrap();
        }
        let old_state = ws.file_path(LEGACY_STATE_FILE);
        fs::create_dir(&old_state).unwrap();
        assert!(load_sessions(ws.workspace_arg()).is_err());
        assert!(old_state.is_dir());
    }

    #[test]
    #[cfg(any(unix, windows))]
    fn database_and_legacy_reads_reject_redirected_storage() {
        #[cfg(unix)]
        use std::os::unix::fs::{symlink as symlink_dir, symlink as symlink_file};
        #[cfg(windows)]
        use std::os::windows::fs::{symlink_dir, symlink_file};

        let ws = TestWorkspace::new("linked-sqlite");
        let other = TestWorkspace::new("unrelated-sqlite");
        let dir = ws.file_path(PROJECT_STORAGE_DIR);
        if let Err(e) = symlink_dir(&other.path, &dir) {
            #[cfg(windows)]
            if e.raw_os_error() == Some(1314) {
                return;
            }
            panic!("Could not prepare linked database directory: {e}");
        }
        assert!(inspect_project_schema(&ws.path).is_err());
        assert!(load_sessions(ws.workspace_arg()).is_err());
        assert_eq!(fs::read_dir(&other.path).unwrap().count(), 0);

        let source = other.file_path("saved.json");
        let original = r#"{"sessions":[{"id":"outside"}]}"#;
        fs::write(&source, original).unwrap();
        for file in [
            LEGACY_STATE_FILE,
            ".CodePapr/project.sqlite",
            ".CodePapr/project.sqlite-wal",
        ] {
            let project = TestWorkspace::new("linked-state-file");
            fs::create_dir(project.file_path(PROJECT_STORAGE_DIR)).unwrap();
            let link = project.file_path(file);
            symlink_file(&source, &link).unwrap();
            assert!(load_sessions(project.workspace_arg()).is_err());
            assert!(link.is_symlink());
            assert_eq!(fs::read_to_string(&source).unwrap(), original);
        }
    }
}
