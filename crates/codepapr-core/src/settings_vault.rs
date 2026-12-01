//! Shared encrypted settings credentials for the desktop and the standalone host.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use iota_stronghold::{KeyProvider, SnapshotPath, Stronghold};
use rand::RngCore;
use zeroize::Zeroizing;

use crate::db::SecretStorage;

const VAULT_KEY_FILE: &str = "vault.key";
const VAULT_SALT_FILE: &str = "salt.txt";
const VAULT_SNAPSHOT_FILE: &str = "vault.hold";
const CLIENT_NAME: &[u8] = b"codepapr";
const VAULT_KEY_LEN: usize = 32;

struct DerivedPassword {
    key: Zeroizing<Vec<u8>>,
    salt: Vec<u8>,
    password: Zeroizing<Vec<u8>>,
}

static PASSWORD: Mutex<Option<DerivedPassword>> = Mutex::new(None);

/// Owns the interprocess lock for one settings operation. Each operation loads
/// the current snapshot, so an independent CLI cannot overwrite newer keys.
pub struct SettingsSecrets {
    stronghold: Stronghold,
    snapshot: PathBuf,
    key_provider: KeyProvider,
    _lock: File,
}

impl SettingsSecrets {
    pub fn open() -> Result<Self, String> {
        let path =
            match std::env::var_os("CODEPAPR_SETTINGS_VAULT_DIR").filter(|path| !path.is_empty()) {
                Some(path) => PathBuf::from(path),
                None => dirs::data_local_dir()
                    .ok_or_else(|| "无法获取应用数据目录".to_string())?
                    .join("com.codepapr.desktop"),
            };
        Self::open_with_db(&path, &crate::db::app_db_path()?)
    }

    pub(crate) fn open_with_db(path: &Path, db_path: &Path) -> Result<Self, String> {
        fs::create_dir_all(path).map_err(vault_error)?;
        let lock = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(path.join("vault.lock"))
            .map_err(vault_error)?;
        lock.lock().map_err(vault_error)?;

        let snapshot = path.join(VAULT_SNAPSHOT_FILE);
        crate::db::recover_pending_settings_vault(db_path, || publish_snapshot(&snapshot))?;
        let exists = snapshot.try_exists().map_err(vault_error)?;
        let key = Zeroizing::new(read_or_create_random(&path.join(VAULT_KEY_FILE), !exists)?);
        let salt = read_or_create_random(&path.join(VAULT_SALT_FILE), !exists)?;
        let password = derive_password(&key, &salt)?;
        let key_provider = KeyProvider::try_from(password).map_err(vault_error)?;
        let mut secrets = Self {
            stronghold: Stronghold::default(),
            snapshot,
            key_provider,
            _lock: lock,
        };

        if exists {
            let snapshot = SnapshotPath::from_path(&secrets.snapshot);
            if secrets
                .stronghold
                .load_snapshot(&secrets.key_provider, &snapshot)
                .is_ok()
            {
                secrets
                    .stronghold
                    .load_client(CLIENT_NAME)
                    .map_err(vault_error)?;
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
                    .load_snapshot(&legacy_key, &snapshot)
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
            secrets.save()?;
        }

        Ok(secrets)
    }
}

impl SecretStorage for SettingsSecrets {
    fn is_durable(&self) -> bool {
        true
    }

    fn get_secret(&self, account: &str) -> Option<String> {
        let client = self.stronghold.get_client(CLIENT_NAME).ok()?;
        String::from_utf8(client.store().get(account.as_bytes()).ok()??).ok()
    }

    fn set_secret(&self, account: &str, value: &str) -> Result<(), String> {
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
        let pending = self.snapshot.with_extension("hold.pending");
        self.stronghold
            .commit_with_keyprovider(&SnapshotPath::from_path(&pending), &self.key_provider)
            .map_err(vault_error)?;
        OpenOptions::new()
            .write(true)
            .open(&pending)
            .and_then(|file| file.sync_all())
            .map_err(vault_error)?;
        sync_snapshot_directory(&self.snapshot)
    }

    fn publish_settings(&self) -> Result<(), String> {
        publish_snapshot(&self.snapshot)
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

fn derive_password(key: &[u8], salt: &[u8]) -> Result<Zeroizing<Vec<u8>>, String> {
    let mut cache = PASSWORD.lock().unwrap_or_else(|error| error.into_inner());
    if let Some(cached) = cache.as_ref() {
        if cached.key.as_slice() == key && cached.salt == salt {
            return Ok(cached.password.clone());
        }
    }
    let hex_key = Zeroizing::new(hex::encode(key));
    let password = Zeroizing::new(
        argon2::hash_raw(hex_key.as_bytes(), salt, &Default::default()).map_err(vault_error)?,
    );
    *cache = Some(DerivedPassword {
        key: Zeroizing::new(key.to_vec()),
        salt: salt.to_vec(),
        password: password.clone(),
    });
    Ok(password)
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
