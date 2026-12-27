//! Shared encrypted settings credentials for the desktop and the standalone host.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use iota_stronghold::{KeyProvider, SnapshotPath, Stronghold};
use rand::RngCore;
use zeroize::Zeroizing;

use crate::db::SecretStorage;

mod read_cache;
#[cfg(test)]
mod read_cache_tests;
use read_cache::{Access, ReadCache, ReadView};

const VAULT_KEY_FILE: &str = "vault.key";
const VAULT_SALT_FILE: &str = "salt.txt";
const VAULT_SNAPSHOT_FILE: &str = "vault.hold";
const CLIENT_NAME: &[u8] = b"codepapr";
const VAULT_KEY_LEN: usize = 32;

struct DerivedPassword {
    key: Zeroizing<Vec<u8>>,
    salt: Vec<u8>,
    password: Zeroizing<Vec<u8>>,
    reads: ReadCache,
}

static PASSWORD: Mutex<Option<Arc<DerivedPassword>>> = Mutex::new(None);

/// Owns the interprocess lock for one settings operation. Each operation verifies
/// the current snapshot, so an independent CLI cannot overwrite newer keys.
pub struct SettingsSecrets {
    stronghold: Stronghold,
    snapshot: PathBuf,
    key_provider: KeyProvider,
    credentials: Arc<DerivedPassword>,
    access: Mutex<Access>,
    _lock: File,
}

impl SettingsSecrets {
    pub fn open() -> Result<Self, String> {
        Self::open_with_db(&Self::directory()?, &crate::db::app_db_path()?)
    }

    pub(crate) fn directory() -> Result<PathBuf, String> {
        match std::env::var_os("CODEPAPR_SETTINGS_VAULT_DIR").filter(|path| !path.is_empty()) {
            Some(path) => Ok(PathBuf::from(path)),
            None => dirs::data_local_dir()
                .map(|dir| dir.join("com.codepapr.desktop"))
                .ok_or_else(|| "无法获取应用数据目录".to_string()),
        }
    }

    pub(crate) fn snapshot_exists(directory: &Path) -> Result<bool, String> {
        directory
            .join(VAULT_SNAPSHOT_FILE)
            .try_exists()
            .map_err(vault_error)
    }

    fn lock_directory(path: &Path) -> Result<File, String> {
        fs::create_dir_all(path).map_err(vault_error)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.join("vault.lock"))
            .map_err(vault_error)?;
        lock.lock().map_err(vault_error)?;
        Ok(lock)
    }

    /// Hold the same writer lock through an ordinary settings save. Any
    /// signs of a previous or interrupted initialization require normal open.
    pub(crate) fn lock_if_empty(path: &Path) -> Result<Option<File>, String> {
        if Self::snapshot_exists(path)? {
            return Ok(None);
        }
        let lock = Self::lock_directory(path)?;
        for name in [
            VAULT_SNAPSHOT_FILE,
            "vault.hold.pending",
            VAULT_KEY_FILE,
            VAULT_SALT_FILE,
        ] {
            if path.join(name).try_exists().map_err(vault_error)? {
                return Ok(None);
            }
        }
        Ok(Some(lock))
    }

    pub(crate) fn open_with_db(path: &Path, db_path: &Path) -> Result<Self, String> {
        Self::open_for_operation(path, db_path, true)
    }

    // The first credential save stages the populated snapshot in the same
    // transaction. There is no need to publish a separate empty one first.
    pub(crate) fn open_for_save(path: &Path, db_path: &Path) -> Result<Self, String> {
        Self::open_for_operation(path, db_path, false)
    }

    fn open_for_operation(path: &Path, db_path: &Path, initialize: bool) -> Result<Self, String> {
        let lock = Self::lock_directory(path)?;
        crate::db::with_settings_vault_recovery(db_path, |recovering| {
            Self::open_locked(path, lock, recovering, initialize)
        })
    }

    fn open_locked(
        path: &Path,
        lock: File,
        recovering: bool,
        initialize: bool,
    ) -> Result<Self, String> {
        let snapshot = path.join(VAULT_SNAPSHOT_FILE);
        // A truncated pending file must not displace the last readable copy.
        // Without a committed DB marker, always ignore staged writes.
        let pending = snapshot.with_extension("hold.pending");
        let source = if recovering && pending.try_exists().map_err(vault_error)? {
            &pending
        } else {
            &snapshot
        };
        let exists = source.try_exists().map_err(vault_error)?;
        if recovering && !exists {
            return Err("找不到已提交的加密密钥库".into());
        }
        let source = SnapshotPath::from_path(source);
        let key = Zeroizing::new(read_or_create_random(&path.join(VAULT_KEY_FILE), !exists)?);
        let salt = read_or_create_random(&path.join(VAULT_SALT_FILE), !exists)?;
        let credentials = derive_password(&key, &salt)?;
        let key_provider =
            KeyProvider::try_from(credentials.password.clone()).map_err(vault_error)?;
        let image = if exists && !recovering {
            read_cache::contents(&snapshot)
        } else {
            None
        };
        let cached = credentials.reads.lookup(&snapshot, image.as_deref());
        let mut secrets = Self {
            stronghold: Stronghold::default(),
            snapshot,
            key_provider,
            credentials,
            access: Mutex::new(Access::Live),
            _lock: lock,
        };

        if let Some(view) = cached {
            secrets.access = Mutex::new(Access::Reading(view));
        } else if exists {
            if secrets
                .stronghold
                .load_snapshot(&secrets.key_provider, &source)
                .is_ok()
            {
                secrets
                    .stronghold
                    .load_client(CLIENT_NAME)
                    .map_err(vault_error)?;
                if recovering {
                    secrets.publish_settings()?;
                } else if let Some(image) = image {
                    if read_cache::contents(&secrets.snapshot).as_ref() == Some(&image) {
                        secrets.credentials.reads.replace(ReadView::capture(
                            &secrets.snapshot,
                            image,
                            &secrets.stronghold,
                        ));
                    }
                }
            } else {
                // Early desktop versions used the raw key as lossy UTF-8.
                let legacy = Zeroizing::new(
                    argon2::hash_raw(
                        String::from_utf8_lossy(&key).as_bytes(),
                        &salt,
                        &Default::default(),
                    )
                    .map_err(vault_error)?,
                );
                let legacy_key = KeyProvider::try_from(legacy).map_err(vault_error)?;
                let stronghold = Stronghold::default();
                stronghold
                    .load_snapshot(&legacy_key, &source)
                    .map_err(vault_error)?;
                stronghold.load_client(CLIENT_NAME).map_err(vault_error)?;
                secrets.stronghold = stronghold;
                secrets.save()?;
            }
        } else {
            secrets
                .stronghold
                .create_client(CLIENT_NAME)
                .map_err(vault_error)?;
            if initialize {
                secrets.save()?;
            }
        }

        Ok(secrets)
    }
}

impl SecretStorage for SettingsSecrets {
    fn is_durable(&self) -> bool {
        true
    }

    fn get_secret(&self, account: &str) -> Option<String> {
        if let Access::Reading(view) = &*self.access.lock().ok()? {
            return view.get(account);
        }
        let client = self.stronghold.get_client(CLIENT_NAME).ok()?;
        String::from_utf8(client.store().get(account.as_bytes()).ok()??).ok()
    }

    fn set_secret(&self, account: &str, value: &str) -> Result<(), String> {
        self.ensure_live()?;
        let client = self
            .stronghold
            .get_client(CLIENT_NAME)
            .map_err(vault_error)?;
        let store = client.store();
        if value.is_empty() {
            store.delete(account.as_bytes()).map_err(vault_error)?;
        } else {
            store
                .insert(account.as_bytes().to_vec(), value.as_bytes().to_vec(), None)
                .map_err(vault_error)?;
        }
        Ok(())
    }

    fn save(&self) -> Result<(), String> {
        self.stage_settings()?;
        self.publish_settings()
    }

    fn stage_settings(&self) -> Result<(), String> {
        self.ensure_live()?;
        let pending = self.snapshot.with_extension("hold.pending");
        self.stronghold
            .commit_with_keyprovider(&SnapshotPath::from_path(&pending), &self.key_provider)
            .map_err(vault_error)?;
        OpenOptions::new()
            .write(true)
            .open(&pending)
            .and_then(|file| file.sync_all())
            .map_err(vault_error)?;
        sync_snapshot_directory(&self.snapshot)?;
        let view = read_cache::contents(&pending)
            .and_then(|image| ReadView::capture(&self.snapshot, image, &self.stronghold));
        *self.access.lock().map_err(vault_error)? = Access::Staged(view);
        Ok(())
    }

    fn publish_settings(&self) -> Result<(), String> {
        publish_snapshot(&self.snapshot)?;
        if let Access::Staged(view) = &mut *self.access.lock().map_err(vault_error)? {
            self.credentials.reads.replace(view.take());
        }
        Ok(())
    }
}

fn publish_snapshot(snapshot: &Path) -> Result<(), String> {
    let pending = snapshot.with_extension("hold.pending");
    if pending.try_exists().map_err(vault_error)? {
        fs::rename(&pending, snapshot).map_err(vault_error)?;
    } else if !snapshot.try_exists().map_err(vault_error)? {
        return Err("找不到已提交的加密密钥库".into());
    }
    sync_snapshot_directory(snapshot)
}

fn sync_snapshot_directory(_snapshot: &Path) -> Result<(), String> {
    #[cfg(unix)]
    File::open(_snapshot.parent().expect("snapshot has parent"))
        .and_then(|directory| directory.sync_all())
        .map_err(vault_error)?;
    Ok(())
}

fn derive_password(key: &[u8], salt: &[u8]) -> Result<Arc<DerivedPassword>, String> {
    let mut cache = PASSWORD.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(cached) = cache.as_ref() {
        if cached.key.as_slice() == key && cached.salt == salt {
            return Ok(Arc::clone(cached));
        }
    }
    let hex_key = Zeroizing::new(hex::encode(key));
    let password = Zeroizing::new(
        argon2::hash_raw(hex_key.as_bytes(), salt, &Default::default()).map_err(vault_error)?,
    );
    let derived = Arc::new(DerivedPassword {
        key: Zeroizing::new(key.to_vec()),
        salt: salt.to_vec(),
        password,
        reads: ReadCache::default(),
    });
    *cache = Some(Arc::clone(&derived));
    Ok(derived)
}

fn read_or_create_random(path: &Path, create: bool) -> Result<Vec<u8>, String> {
    let data = match fs::read(path) {
        Ok(data) => data,
        Err(error) if create && error.kind() == io::ErrorKind::NotFound => {
            let mut data = vec![0; VAULT_KEY_LEN];
            rand::rngs::OsRng.fill_bytes(&mut data);
            let mut options = OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(path).map_err(vault_error)?;
            file.write_all(&data)
                .and_then(|()| file.sync_all())
                .map_err(vault_error)?;
            data
        }
        Err(error) => return Err(vault_error(error)),
    };
    if data.len() != VAULT_KEY_LEN {
        return Err("密钥库文件长度不正确".to_string());
    }
    Ok(data)
}

fn vault_error(error: impl std::fmt::Display) -> String {
    format!("Stronghold 操作失败: {error}")
}

#[cfg(test)]
pub(crate) fn configure_test_snapshot_cost() {
    // Synthetic fixtures keep the same file format and KDF. The production
    // scrypt cost makes repeated unoptimized snapshot writes take minutes.
    iota_stronghold::engine::snapshot::try_set_encrypt_work_factor(10).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::TestWorkspace;

    #[test]
    fn settings_vault_opens_the_legacy_lossy_snapshot() {
        configure_test_snapshot_cost();
        let workspace = TestWorkspace::new("settings-vault-legacy");
        let vault_path = workspace.file_path("vault");
        let db_path = workspace.file_path("settings.sqlite");
        fs::create_dir(&vault_path).unwrap();
        let key = [0x80; VAULT_KEY_LEN];
        let salt = [0x49; VAULT_KEY_LEN];
        fs::write(vault_path.join(VAULT_KEY_FILE), key).unwrap();
        fs::write(vault_path.join(VAULT_SALT_FILE), salt).unwrap();
        let password = argon2::hash_raw(
            String::from_utf8_lossy(&key).as_bytes(),
            &salt,
            &Default::default(),
        )
        .unwrap();
        let provider = KeyProvider::try_from(Zeroizing::new(password)).unwrap();
        let snapshot = SnapshotPath::from_path(vault_path.join(VAULT_SNAPSHOT_FILE));
        let legacy = Stronghold::default();
        legacy
            .create_client(CLIENT_NAME)
            .unwrap()
            .store()
            .insert(b"legacy_key".to_vec(), b"legacy-synthetic".to_vec(), None)
            .unwrap();
        legacy
            .commit_with_keyprovider(&snapshot, &provider)
            .unwrap();
        drop(legacy);

        let vault = SettingsSecrets::open_with_db(&vault_path, &db_path).unwrap();
        assert_eq!(
            vault.get_secret("legacy_key").as_deref(),
            Some("legacy-synthetic")
        );
        drop(vault);
        let vault = SettingsSecrets::open_with_db(&vault_path, &db_path).unwrap();
        assert_eq!(
            vault.get_secret("legacy_key").as_deref(),
            Some("legacy-synthetic")
        );
    }

    #[test]
    fn settings_vault_leaves_a_corrupt_snapshot_untouched() {
        configure_test_snapshot_cost();
        let workspace = TestWorkspace::new("settings-vault-corrupt");
        let vault_path = workspace.file_path("vault");
        let db_path = workspace.file_path("settings.sqlite");
        drop(SettingsSecrets::open_with_db(&vault_path, &db_path).unwrap());
        let snapshot = vault_path.join(VAULT_SNAPSHOT_FILE);
        let malformed = b"not a Stronghold snapshot";
        fs::write(&snapshot, malformed).unwrap();
        assert!(SettingsSecrets::open_with_db(&vault_path, &db_path).is_err());
        assert_eq!(fs::read(snapshot).unwrap(), malformed);
    }
}
