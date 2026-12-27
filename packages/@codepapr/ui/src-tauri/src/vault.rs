//! Migration from the legacy desktop OS keychain into the shared Stronghold vault.

use codepapr_core::db::SecretStorage;
use codepapr_core::settings_vault::SettingsSecrets;

/// Attempt to migrate API keys from the OS keychain into Stronghold.
pub(crate) fn migrate_from_keyring(accounts: &[&str]) -> Result<usize, String> {
    // A separate profile still shares the OS keychain. Never consume the user's
    // legacy credentials when launching a test instance or a redirected vault.
    if ["CODEPAPR_TEST_HOME", "CODEPAPR_SETTINGS_VAULT_DIR"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
    {
        return Ok(0);
    }
    let entries: Vec<_> = accounts
        .iter()
        .filter_map(|&account| {
            let entry = keyring::Entry::new("CodePapr", account).ok()?;
            let secret = entry
                .get_password()
                .ok()
                .filter(|value| !value.is_empty())?;
            Some((account, entry, secret))
        })
        .collect();
    if entries.is_empty() {
        return Ok(0);
    }
    let vault = SettingsSecrets::open()?;
    let mut migrated = 0usize;
    for (account, entry, value) in entries {
        if vault.get_secret(account).is_none() {
            vault.set_secret(account, &value)?;
            vault.save()?;
            migrated += 1;
        }
        let _ = entry.delete_credential();
    }
    Ok(migrated)
}
