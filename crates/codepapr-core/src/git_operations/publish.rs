//! Publish a normal commit or a checkpoint. Prepare the commit object and
//! reserve the exact branch before exposing any replacement index on disk.
use git2::{Commit, Error, ErrorCode, Index, Repository, Signature, Tree};

pub(crate) struct Head<'repo> {
    repo: &'repo Repository,
    name: String,
    pub parent: Option<Commit<'repo>>,
}

impl<'repo> Head<'repo> {
    pub fn read(repo: &'repo Repository) -> Result<Self, Error> {
        let (name, parent) = match repo.head() {
            Ok(head) => (head.name()?.to_owned(), Some(head.peel_to_commit()?)),
            Err(e) if e.code() == ErrorCode::UnbornBranch => {
                let head = repo.find_reference("HEAD")?;
                let name = head.symbolic_target()?.ok_or(e)?;
                (name.to_owned(), None)
            }
            Err(e) => return Err(e),
        };
        Ok(Self { repo, name, parent })
    }

    pub fn publish(
        &self,
        tree: &Tree<'_>,
        signature: &Signature<'_>,
        message: &str,
        write_index: Option<&mut Index>,
    ) -> Result<Commit<'repo>, Error> {
        let parents: Vec<_> = self.parent.iter().collect();
        let oid = self
            .repo
            .commit(None, signature, signature, message, tree, &parents)?;
        let candidate = self.repo.find_commit(oid)?;
        let mut refs = self.repo.transaction()?;
        refs.lock_ref("HEAD")?;
        if self.name != "HEAD" {
            refs.lock_ref(&self.name)?;
        }
        let current = Self::read(self.repo)?;
        if self.name != current.name
            || self.parent.as_ref().map(Commit::id) != current.parent.as_ref().map(Commit::id)
        {
            return Err(Error::from_str("提交期间分支或历史已变更，请刷新后重试"));
        }
        let kind = if self.parent.is_some() {
            "commit"
        } else {
            "commit (initial)"
        };
        let log = format!("{kind}: {}", message.lines().next().unwrap_or_default());
        refs.set_target(&self.name, oid, Some(signature), &log)?;
        if let Some(index) = write_index {
            index.write()?;
        } else if self
            .repo
            .path()
            .join("index.lock")
            .try_exists()
            .unwrap_or(true)
        {
            return Err(Error::from_str("暂存区正在更新，请稍后重试"));
        }
        refs.commit()?;
        Ok(candidate)
    }
}
