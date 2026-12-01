//! Rolls back shell edits to `.CodePapr/MEMORY.md`.
//!
//! macOS sandbox-exec already denies that tree. This guard is the backstop
//! when the profile does not hold, including Windows and Linux where the
//! process sandbox is not enforced. Compare the shared memory generation under
//! the same lock used by trusted writers before attempting any rollback.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use super::types::CommandResult;
use crate::memory_write_seq::{self, MemoryGeneration};
use crate::workspace_fs::write::{lock_memory_directory, restore_project_memory_bytes};

pub const MEMORY_SHELL_GUARD_NOTE: &str =
    "[memory-guard] 检测到 shell 命令改动了 .CodePapr/MEMORY.md，已回滚——该文件仅由记忆管家与用户在记忆面板维护。";

const ROLLBACK_FAILED_NOTE: &str =
    "[memory-guard] 检测到 shell 命令改动了 .CodePapr/MEMORY.md，但回滚失败。请检查该文件。";

#[derive(Clone)]
pub struct MemorySnapshot {
    workspace: PathBuf,
    path: PathBuf,
    baseline: Option<(MemoryGeneration, Vec<u8>)>,
}

pub fn snapshot(workspace: &Path) -> MemorySnapshot {
    let path = memory_file_path(workspace);
    MemorySnapshot {
        workspace: workspace.to_path_buf(),
        baseline: read_snapshot(workspace, &path),
        path,
    }
}

fn read_snapshot(workspace: &Path, path: &Path) -> Option<(MemoryGeneration, Vec<u8>)> {
    // An absent file has no recoverable baseline. Avoid creating a memory
    // directory for a shell command in a workspace that does not use memory.
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let mut lock = lock_memory_directory(workspace, path.parent()?).ok()?;
    let generation = memory_write_seq::current(&mut lock).ok()?;
    let bytes = read_regular_file(path).ok().flatten()?;
    Some((generation, bytes))
}

/// Restores a shell-tampered memory file. Returns a note to attach when the
/// command result is still available.
pub fn rollback_if_needed(snapshot: &MemorySnapshot) -> Option<String> {
    let Some((generation, before)) = snapshot.baseline.as_ref() else {
        if read_regular_file(&snapshot.path).ok().flatten().is_some() {
            eprintln!(
                "[memory-shell-guard] 无法确认命令执行前的 .CodePapr/MEMORY.md 内容，未回滚"
            );
        }
        return None;
    };

    let mut lock = lock_memory_directory(&snapshot.workspace, snapshot.path.parent()?).ok()?;
    if memory_write_seq::current(&mut lock).ok()? != *generation {
        return None;
    }
    let after = read_regular_file(&snapshot.path).ok()?;
    if after.as_ref() == Some(before) {
        return None;
    }
    match restore_project_memory_bytes(&snapshot.path, before, &mut lock) {
        Ok(()) => Some(MEMORY_SHELL_GUARD_NOTE.to_string()),
        Err(err) => {
            eprintln!("[memory-shell-guard] 回滚失败: {err}");
            Some(ROLLBACK_FAILED_NOTE.to_string())
        }
    }
}

pub fn attach_note(result: &mut CommandResult, note: Option<String>) {
    let Some(note) = note else {
        return;
    };
    if result.stderr.is_empty() {
        result.stderr = note;
    } else {
        result.stderr.push('\n');
        result.stderr.push_str(&note);
    }
}

fn memory_file_path(workspace: &Path) -> PathBuf {
    workspace.join(".CodePapr").join("MEMORY.md")
}

fn read_regular_file(path: &Path) -> io::Result<Option<Vec<u8>>> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => fs::read(path).map(Some),
        Ok(_) => Ok(None),
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace() -> PathBuf {
        use std::sync::atomic::{AtomicU64, Ordering};
        static N: AtomicU64 = AtomicU64::new(0);
        let path = std::env::temp_dir().join(format!(
            "codepapr-memory-guard-{}-{}",
            std::process::id(),
            N.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir_all(path.join(".CodePapr")).unwrap();
        fs::canonicalize(path).unwrap()
    }

    #[test]
    fn shell_rewrite_is_restored() {
        let workspace = workspace();
        let file = workspace.join(".CodePapr").join("MEMORY.md");
        fs::write(&file, b"hello\n").unwrap();
        let snap = snapshot(&workspace);
        fs::write(&file, b"hacked\n").unwrap();
        let note = rollback_if_needed(&snap);
        assert_eq!(note.as_deref(), Some(MEMORY_SHELL_GUARD_NOTE));
        assert_eq!(fs::read(&file).unwrap(), b"hello\n");
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn trusted_write_during_the_command_is_kept() {
        const CHILD_WORKSPACE: &str = "CODEPAPR_MEMORY_GUARD_TEST_CHILD";
        if let Ok(workspace) = std::env::var(CHILD_WORKSPACE) {
            crate::workspace_fs::write::write_text_file_impl(
                workspace,
                ".CodePapr/MEMORY.md".into(),
                "from-curator\n".into(),
            )
            .expect("trusted write in separate host process");
            return;
        }

        let workspace = workspace();
        let file = workspace.join(".CodePapr").join("MEMORY.md");
        fs::write(&file, b"hello\n").unwrap();
        let snap = snapshot(&workspace);
        let result = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "shell::memory_guard::tests::trusted_write_during_the_command_is_kept",
            ])
            .env(CHILD_WORKSPACE, &workspace)
            .output()
            .expect("launch separate host process");
        assert!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stdout)
        );
        assert_eq!(fs::read(&file).unwrap(), b"from-curator\n");
        assert!(rollback_if_needed(&snap).is_none());
        assert_eq!(fs::read(&file).unwrap(), b"from-curator\n");
        let _ = fs::remove_dir_all(&workspace);
    }

    #[test]
    fn overlapping_guard_does_not_reinstate_a_rolled_back_edit() {
        let workspace = workspace();
        let file = memory_file_path(&workspace);
        fs::write(&file, b"original\n").unwrap();
        let first = snapshot(&workspace);
        fs::write(&file, b"direct edit\n").unwrap();
        let second = snapshot(&workspace);
        assert!(rollback_if_needed(&first).is_some());
        assert!(rollback_if_needed(&second).is_none());
        assert_eq!(fs::read(&file).unwrap(), b"original\n");
        let _ = fs::remove_dir_all(&workspace);
    }
}
