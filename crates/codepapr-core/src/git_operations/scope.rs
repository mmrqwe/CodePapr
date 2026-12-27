//! Repository::discover may resolve an ancestor before a shadow repo exists.
//! Keep public paths workspace-relative and mutations confined to that subtree.
use crate::snapshot::{ignore_resolver::git_relative_path, shadow};
use git2::Repository;
use std::path::{Path, PathBuf};

pub(super) struct Scope<'a> {
    pub workspace: &'a Path,
    pub repo: Repository,
    pub prefix: PathBuf,
    pub is_shadow: bool,
    root: PathBuf,
    _lease: Option<std::fs::File>,
}

impl<'a> Scope<'a> {
    pub fn open(workspace: &'a Path, update: bool) -> Result<Self, String> {
        let is_shadow = shadow::exists(workspace)?;
        let (repo, lease) = if !is_shadow {
            super::discover(workspace)?
        } else if update {
            let (repo, lease) = shadow::open_for_update(workspace)?;
            (repo, Some(lease))
        } else {
            let lease = shadow::access::read(workspace)?;
            (shadow::open(workspace)?, lease)
        };
        let root = repo.workdir().ok_or("Git 仓库没有工作目录")?;
        let root = dunce::canonicalize(root).map_err(|e| e.to_string())?;
        let prefix = dunce::canonicalize(workspace)
            .map_err(|e| e.to_string())?
            .strip_prefix(&root)
            .map(git_relative_path)
            .map_err(|_| "工作区不在 Git 仓库内".to_string())?;
        Ok(Self {
            workspace,
            repo,
            prefix,
            is_shadow,
            root,
            _lease: lease,
        })
    }

    pub fn nested(&self) -> bool {
        !self.prefix.as_os_str().is_empty()
    }

    pub fn relative(&self, path: &Path) -> Option<String> {
        let relative = path.strip_prefix(&self.prefix).ok()?;
        (!relative.as_os_str().is_empty()).then(|| relative.to_string_lossy().into_owned())
    }

    pub fn write<R>(&self, action: impl FnOnce() -> R) -> R {
        // The caller already holds this workspace's lock. Sibling projects
        // share a physical index, so take the ancestor's lock as well.
        if self.nested() {
            crate::shared::with_workspace_git_write_lock(&self.root, action)
        } else {
            action()
        }
    }
}
