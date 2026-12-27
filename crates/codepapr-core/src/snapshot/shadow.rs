//! The snapshot repository is local to a project. Never follow gitfiles,
//! linked worktrees, or an absolute worktree left over after a project move.
use crate::shared::{
    atomic_write::{reject_file_symlink, StagedFile},
    paths::ensure_child_directory,
};
use git2::Repository;
use std::fs;
use std::path::{Path, PathBuf};

pub(crate) mod access;

pub(super) fn prepare(workspace: &Path) -> Result<PathBuf, String> {
    let root = ensure_child_directory(workspace, ".CodePapr")?;
    ensure_child_directory(&root, "git")
}

fn regular_dir(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => Ok(true),
        Ok(_) => Err(format!("快照仓库需要项目内的普通目录：{}", path.display())),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!("无法访问目录 {}：{err}", path.display())),
    }
}

pub(crate) fn exists(workspace: &Path) -> Result<bool, String> {
    let root = workspace.join(".CodePapr");
    Ok(regular_dir(&root)? && regular_dir(&root.join("git"))?)
}

/// Older versions saved an absolute root. Read only the local configuration,
/// never open the old path (it might now belong to a different project).
pub(crate) fn legacy_worktree(workspace: &Path) -> Option<String> {
    if !exists(workspace).ok()? {
        return None;
    }
    let git = checked_metadata(&workspace.join(".CodePapr/git")).ok()??;
    let path = git2::Config::open(&git.join("config"))
        .ok()?
        .get_string("core.worktree")
        .ok()?;
    Path::new(&path).is_absolute().then_some(path)
}

pub(crate) fn require_idle(git: &Path) -> Result<(), String> {
    for name in crate::shared::git_locks::LOCK_FILES {
        if git.join(name).try_exists().map_err(|e| e.to_string())? {
            return Err(format!("快照仓库正在更新（{name}），请稍后重试"));
        }
    }
    Ok(())
}

// An interrupted init has a symbolic HEAD but has never published a ref.
// An orphan branch in an existing repository must not be initialized here.
pub(super) fn can_resume_init(repo: &Repository) -> Result<bool, String> {
    require_idle(repo.path())?;
    if repo
        .path()
        .join("logs/HEAD")
        .try_exists()
        .map_err(|e| e.to_string())?
    {
        return Ok(false);
    }
    let head = repo.find_reference("HEAD").map_err(|e| e.to_string())?;
    let mut refs = repo.references().map_err(|e| e.to_string())?;
    Ok(head
        .symbolic_target_bytes()
        .is_some_and(|name| name.starts_with(b"refs/heads/"))
        && refs
            .next()
            .transpose()
            .map_err(|e| e.to_string())?
            .is_none())
}

pub(super) fn checked_metadata(root: &Path) -> Result<Option<PathBuf>, String> {
    let git = root.join(".git");
    if !regular_dir(&git)? {
        return Ok(None);
    }
    for name in ["commondir", "gitdir"] {
        match fs::symlink_metadata(git.join(name)) {
            Ok(_) => return Err("不允许使用外部或链接的快照仓库".into()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {}
            Err(err) => return Err(err.to_string()),
        }
    }
    for name in ["refs", "objects", "info", "logs"] {
        regular_dir(&git.join(name))?;
    }
    for name in [
        "config",
        "HEAD",
        "index",
        "packed-refs",
        "info/exclude",
        "info/attributes",
    ] {
        reject_file_symlink(&git.join(name))?;
    }
    Ok(Some(git))
}

// core.autocrlf=false alone does not override project .gitattributes. Git
// gives info/attributes the highest priority, including for nested files.
// Keep existing local rules and override only byte-changing attributes.
pub(super) fn ensure_byte_rules(repo: &Repository) -> Result<(), String> {
    const RULE: &[u8] = b"* -text -crlf !eol -ident -filter !working-tree-encoding\n";
    let info = repo.path().join("info");
    if !regular_dir(&info)? {
        ensure_child_directory(repo.path(), "info")?;
    }
    let path = info.join("attributes");
    reject_file_symlink(&path)?;
    let mut bytes = match fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(e) => return Err(format!("无法读取快照属性文件: {e}")),
    };
    if bytes
        .strip_suffix(RULE)
        .is_some_and(|prefix| prefix.is_empty() || prefix.ends_with(b"\n"))
    {
        return Ok(());
    }
    require_idle(repo.path())?;
    if !bytes.is_empty() && !bytes.ends_with(b"\n") {
        bytes.push(b'\n');
    }
    bytes.extend_from_slice(RULE);
    let staged = StagedFile::new(&path, &bytes)?;
    // A pre-upgrade index can say "clean" for a CRLF file backed by an LF
    // blob. Invalidate only its stat cache once, preserving staged object IDs.
    // Do this before publishing the rule so a failed migration is retryable.
    let mut index = repo.index().map_err(|e| e.to_string())?;
    if index.has_conflicts() {
        return Err("快照暂存区存在冲突，无法更新文件属性".into());
    }
    if !index.is_empty() {
        // An interrupted initialization with existing staging must remain
        // byte-for-byte recoverable until its missing HEAD has been resolved.
        repo.head()
            .and_then(|head| head.peel_to_commit())
            .map_err(|e| format!("无法确认快照 HEAD，保留原暂存区: {e}"))?;
        for n in 0..index.len() {
            let mut entry = index.get(n).ok_or("无法读取快照索引")?;
            entry.ctime = git2::IndexTime::new(0, 0);
            entry.mtime = git2::IndexTime::new(0, 0);
            index.add(&entry).map_err(|e| e.to_string())?;
        }
        index
            .write()
            .map_err(|e| format!("无法刷新快照索引: {e}"))?;
    }
    staged.publish()
}

pub(crate) fn open_for_update(workspace: &Path) -> Result<(Repository, fs::File), String> {
    if !exists(workspace)? {
        return Err("未找到独立的 CodePapr 快照仓库".into());
    }
    let lease = access::write(workspace)?;
    let repo = open_locked(workspace, &lease)?;
    Ok((repo, lease))
}

pub(super) fn open_locked(workspace: &Path, _lease: &fs::File) -> Result<Repository, String> {
    let repo = open(workspace)?;
    crate::shared::remove_stale_git_locks(repo.path());
    ensure_byte_rules(&repo)?;
    Ok(repo)
}

pub(crate) fn open(workspace: &Path) -> Result<Repository, String> {
    let missing = "未找到独立的 CodePapr 快照仓库";
    if !exists(workspace)? {
        return Err(missing.into());
    }
    let git = checked_metadata(&workspace.join(".CodePapr/git"))?.ok_or(missing)?;
    // Opening the metadata as bare prevents libgit2 resolving a stale
    // core.worktree (possibly now an unrelated project) during discovery.
    let repo = Repository::open_bare(&git).map_err(|e| format!("open repo: {}", e.message()))?;
    let actual = dunce::canonicalize(repo.commondir()).map_err(|e| e.to_string())?;
    let project_git = workspace.join(".git");
    if repo.is_worktree()
        || actual != dunce::canonicalize(&git).map_err(|e| e.to_string())?
        || (project_git.is_dir()
            && actual == dunce::canonicalize(project_git).map_err(|e| e.to_string())?)
    {
        return Err("项目 Git 仓库不能用作快照仓库".into());
    }
    repo.set_workdir(workspace, false)
        .map_err(|e| format!("set workdir: {}", e.message()))?;
    Ok(repo)
}

#[cfg(test)]
mod access_tests;

#[cfg(test)]
mod tests {
    use super::*;
    use crate::snapshot::SnapshotEngine;
    use crate::test_helpers::TestWorkspace;

    #[test]
    fn interrupted_initialization_resumes_only_a_pristine_unborn_branch() {
        let ws = TestWorkspace::new("shadow-interrupted");
        let project = Repository::init(&ws.path).unwrap();
        let original_head = fs::read(project.path().join("HEAD")).unwrap();
        let root = prepare(&ws.path).unwrap();
        Repository::init(&root).unwrap();
        fs::write(ws.file_path("local.txt"), "unsaved").unwrap();

        let engine = SnapshotEngine::new(&ws.path);
        let ready = engine.ensure();
        assert!(
            ready.ready && !ready.rebuilt && !ready.created_repo,
            "{ready:?}"
        );
        assert_eq!(engine.ensure().head_sha, ready.head_sha);
        let repo = open(&ws.path).unwrap();
        let commit = repo.head().unwrap().peel_to_commit().unwrap();
        assert_eq!(commit.tree().unwrap().len(), 0);
        assert_eq!(commit.parent_count(), 0);
        assert_eq!(fs::read(ws.file_path("local.txt")).unwrap(), b"unsaved");
        assert_eq!(
            fs::read(project.path().join("HEAD")).unwrap(),
            original_head
        );
        assert!(!project.path().join("index").exists());

        repo.set_head("refs/heads/another").unwrap();
        let refusal = engine.ensure();
        assert!(!refusal.ready && !refusal.rebuilt, "{refusal:?}");
        assert!(repo.find_reference("refs/heads/another").is_err());
    }

    #[test]
    fn interrupted_init_never_commits_a_user_index_or_moves_a_busy_repo() {
        let ws = TestWorkspace::new("shadow-busy");
        let root = prepare(&ws.path).unwrap();
        let repo = Repository::init(&root).unwrap();
        fs::write(root.join("staged.txt"), "staged").unwrap();
        let mut index = repo.index().unwrap();
        index.add_path(Path::new("staged.txt")).unwrap();
        index.write().unwrap();
        let stored = fs::read(repo.path().join("index")).unwrap();
        let engine = SnapshotEngine::new(&ws.path);
        let result = engine.ensure();
        assert!(!result.ready && !result.rebuilt, "{result:?}");
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), stored);

        fs::remove_file(repo.path().join("HEAD")).unwrap();
        fs::write(repo.path().join("index.lock"), "busy").unwrap();
        let result = engine.ensure();
        assert!(!result.ready && !result.rebuilt, "{result:?}");
        assert_eq!(fs::read(repo.path().join("index.lock")).unwrap(), b"busy");
        assert_eq!(fs::read(repo.path().join("index")).unwrap(), stored);
    }

    #[test]
    fn linked_metadata_never_becomes_a_shadow_repository() {
        let ws = TestWorkspace::new("shadow-link");
        let original = ws.file_path("project");
        let external = Repository::init(&original).unwrap();
        let before = fs::read(external.path().join("config")).unwrap();
        let root = prepare(&ws.path).unwrap();
        let git = root.join(".git");
        fs::write(&git, format!("gitdir: {}\n", external.path().display())).unwrap();
        assert!(!SnapshotEngine::new(&ws.path).ensure().ready);
        assert!(crate::git_operations::open_repo(&ws.path).is_err());
        assert!(git.is_file());
        assert_eq!(fs::read(external.path().join("config")).unwrap(), before);
    }

    #[cfg(unix)]
    #[test]
    fn linked_storage_does_not_receive_snapshot_files() {
        let ws = TestWorkspace::new("shadow-external");
        let outside = ws.file_path("outside");
        fs::create_dir(&outside).unwrap();
        std::os::unix::fs::symlink(&outside, ws.file_path(".CodePapr")).unwrap();
        assert!(!SnapshotEngine::new(&ws.path).ensure().ready);
        assert!(!outside.join("git").exists());
    }
}
