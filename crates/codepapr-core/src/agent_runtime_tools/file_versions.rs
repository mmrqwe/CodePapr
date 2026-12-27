//! Detect a stale whole-file rewrite while the model was thinking between
//! tools. The separate publication check covers changes during the write.
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

// Bound both file count and lifetime to one host runtime. Store no file bodies.
const LIMIT: usize = 256;

struct Version {
    request: String,
    path: PathBuf,
    resolved: PathBuf,
    digest: [u8; 32],
}

#[derive(Default)]
pub(crate) struct FileVersions(Mutex<VecDeque<Version>>);

pub(crate) struct TurnFiles<'a> {
    versions: &'a FileVersions,
    request: &'a str,
    workspace: &'a Path,
}

impl FileVersions {
    pub(crate) fn turn<'a>(&'a self, request: &'a str, workspace: &'a str) -> TurnFiles<'a> {
        TurnFiles {
            versions: self,
            request,
            workspace: Path::new(workspace),
        }
    }
}

impl TurnFiles<'_> {
    pub(crate) fn record(&self, path: &str, resolved: &str, content: &str) {
        let path = self.workspace.join(path);
        let resolved = self.workspace.join(resolved);
        let digest = Sha256::digest(content).into();
        let mut files = self
            .versions
            .0
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        files.retain(|v| v.request != self.request || v.path != path);
        // Keep observations made through other names for the same target in sync.
        for v in files
            .iter_mut()
            .filter(|v| v.request == self.request && v.resolved == resolved)
        {
            v.digest = digest;
        }
        if files.len() >= LIMIT {
            files.pop_front();
        }
        files.push_back(Version {
            request: self.request.to_owned(),
            path,
            resolved,
            digest,
        });
    }

    pub(super) fn expected(&self, path: &str, resolved: &str) -> Result<Option<[u8; 32]>, String> {
        let key = self.workspace.join(path);
        let resolved = self.workspace.join(resolved);
        let files = self
            .versions
            .0
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        let mut expected = None;
        for v in files.iter().filter(|v| v.request == self.request) {
            if v.path == key && v.resolved != resolved {
                return Err(format!(
                    "FILE_WRITE_CONFLICT: {path} 指向的文件已改变，请重新读取后再写入"
                ));
            }
            if v.resolved == resolved {
                expected = Some(v.digest);
            }
        }
        Ok(expected)
    }

    pub(crate) fn check(
        &self,
        path: &str,
        resolved: &str,
        content: Option<&str>,
    ) -> Result<(), String> {
        if let Some(expected) = self.expected(path, resolved)? {
            if content.map(|text| <[u8; 32]>::from(Sha256::digest(text))) != Some(expected) {
                return Err(format!(
                    "FILE_WRITE_CONFLICT: {path} 在读取后已改变，请重新读取后再写入"
                ));
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_are_bounded_by_runtime_and_isolated_by_request_and_workspace() {
        let versions = FileVersions::default();
        let a = versions.turn("a", "workspace");
        a.record("file", "file", "draft");
        assert!(a.check("./file", "file", None).is_err());
        assert!(a.check("file", "file", Some("draft")).is_ok());
        assert!(versions
            .turn("b", "workspace")
            .check("file", "file", None)
            .is_ok());
        assert!(versions
            .turn("a", "other")
            .check("file", "file", None)
            .is_ok());
        for i in 0..LIMIT {
            a.record(&i.to_string(), &i.to_string(), "fixture");
        }
        assert_eq!(versions.0.lock().unwrap().len(), LIMIT);
        assert!(a.check("file", "file", None).is_ok());
    }

    #[test]
    fn an_alias_must_be_reread_after_its_target_changes_even_if_the_text_matches() {
        let versions = FileVersions::default();
        let turn = versions.turn("a", "ws");
        turn.record("doc/a", "project/a", "first");
        assert!(turn.check("./doc/a", "other/a", Some("first")).is_err());
        assert!(turn
            .check("project/a", "project/a", Some("second"))
            .is_err());
        turn.record("project/a", "project/a", "second");
        assert!(turn.check("doc/a", "project/a", Some("second")).is_ok());
        turn.record("doc/a", "other/a", "first");
        assert!(turn.check("doc/a", "other/a", Some("first")).is_ok());
    }
}
