//! One small read-only view per active vault password. Never retain a live
//! Stronghold client (its store holds ordinary Vecs). Every lookup still runs
//! under the vault file lock and checks the exact encrypted file contents.

use super::{vault_error, SettingsSecrets, Stronghold, CLIENT_NAME};
use iota_stronghold::engine::runtime::memories::buffer::Buffer;
use iota_stronghold::SnapshotPath;
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use zeroize::Zeroizing;

const MAX_BYTES: usize = 256 * 1024;
const MAX_ACCOUNTS: usize = 64;

pub(super) fn contents(path: &Path) -> Option<Vec<u8>> {
    let file = File::open(path).ok()?;
    let size = file.metadata().ok()?.len();
    if size == 0 || size > MAX_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::with_capacity(size as usize);
    file.take(size + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() as u64 == size).then_some(bytes)
}

pub(super) struct ReadView {
    path: PathBuf,
    snapshot: Vec<u8>,
    values: HashMap<Vec<u8>, Buffer<u8>>,
}

impl ReadView {
    pub(super) fn capture(path: &Path, snapshot: Vec<u8>, vault: &Stronghold) -> Option<Self> {
        let store = vault.get_client(CLIENT_NAME).ok()?.store();
        let keys = store.keys().ok()?;
        if keys.len() > MAX_ACCOUNTS {
            return None;
        }
        let mut values = HashMap::with_capacity(keys.len());
        let mut remaining = MAX_BYTES;
        for key in keys {
            let secret = Zeroizing::new(store.get(&key).ok()??);
            if secret.is_empty() {
                return None;
            }
            remaining = remaining.checked_sub(secret.len() + key.len())?;
            values.insert(key, Buffer::alloc(&secret, secret.len()));
        }
        Some(Self {
            path: path.into(),
            snapshot,
            values,
        })
    }

    pub(super) fn get(&self, account: &str) -> Option<String> {
        let protected = self.values.get(account.as_bytes())?;
        std::str::from_utf8(&protected.borrow())
            .ok()
            .map(str::to_owned)
    }
}

#[derive(Default)]
pub(super) struct ReadCache(Mutex<Option<Arc<ReadView>>>);

impl ReadCache {
    pub(super) fn lookup(&self, path: &Path, snapshot: Option<&[u8]>) -> Option<Arc<ReadView>> {
        let mut cached = self.0.lock().unwrap_or_else(|err| err.into_inner());
        if let Some(view) = cached.as_ref() {
            if view.path == path && Some(view.snapshot.as_slice()) == snapshot {
                return Some(Arc::clone(view));
            }
        }
        *cached = None;
        None
    }

    pub(super) fn replace(&self, view: Option<ReadView>) {
        *self.0.lock().unwrap_or_else(|err| err.into_inner()) = view.map(Arc::new);
    }
}

pub(super) enum Access {
    Live,
    Reading(Arc<ReadView>),
    Staged(Option<ReadView>),
}

impl SettingsSecrets {
    // A cached view is never used as the source of a new snapshot. Load the
    // authoritative client (including any unrelated records) before mutation.
    pub(super) fn ensure_live(&self) -> Result<(), String> {
        let mut access = self.access.lock().map_err(vault_error)?;
        if let Access::Reading(view) = &*access {
            if contents(&self.snapshot).as_ref() != Some(&view.snapshot) {
                return Err("密钥库已更改，请重新加载设置".into());
            }
            self.stronghold
                .load_snapshot(&self.key_provider, &SnapshotPath::from_path(&self.snapshot))
                .map_err(vault_error)?;
            self.stronghold
                .load_client(CLIENT_NAME)
                .map_err(vault_error)?;
            *access = Access::Live;
        }
        Ok(())
    }
}
