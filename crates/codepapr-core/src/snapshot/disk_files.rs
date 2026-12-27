//! Internal shadow repositories store worktree bytes verbatim. Verify these
//! bytes before reusing index entries in checkpoints, previews and backups:
//! Git's stat cache can miss replacements with the same timestamp and size.
use git2::{IndexEntry, ObjectType, Odb, Oid, Repository};
use std::path::Path;

pub(crate) struct DiskFiles<'a> {
    workspace: &'a Path,
    objects: Odb<'a>,
    trust_filemode: bool,
}

impl<'a> DiskFiles<'a> {
    pub(crate) fn new(workspace: &'a Path, repo: &'a Repository) -> Result<Self, String> {
        let trust_filemode = repo
            .config()
            .and_then(|cfg| cfg.get_bool("core.filemode"))
            .unwrap_or(cfg!(unix));
        Ok(Self {
            workspace,
            objects: repo.odb().map_err(|e| e.to_string())?,
            trust_filemode,
        })
    }

    pub(crate) fn matches(&self, path: &Path, entry: &IndexEntry) -> bool {
        let disk = self.workspace.join(path);
        entry.path == path.as_os_str().as_encoded_bytes()
            && mode_matches(&disk, entry.mode, self.trust_filemode)
            && Oid::hash_file(ObjectType::Blob, &disk).is_ok_and(|id| id == entry.id)
            && self.objects.exists(entry.id)
    }
}

fn mode_matches(path: &Path, mode: u32, trust_filemode: bool) -> bool {
    if !matches!(mode, 0o100644 | 0o100755) {
        return false;
    }
    if !trust_filemode {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::symlink_metadata(path).is_ok_and(|m| {
            m.is_file() && (m.permissions().mode() & 0o100 != 0) == (mode == 0o100755)
        })
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        mode == 0o100644
    }
}
