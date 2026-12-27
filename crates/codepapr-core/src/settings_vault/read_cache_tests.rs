use super::read_cache::contents;
use super::*;
use crate::test_helpers::TestWorkspace;

#[test]
fn first_credential_save_only_publishes_the_filled_snapshot() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("first-vault-write");
    let path = workspace.file_path("vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = SettingsSecrets::open_for_save(&path, &db).unwrap();
    let snapshot = &vault.snapshot;
    assert!(!snapshot.exists());
    vault.set_secret("one", "synthetic-1").unwrap();
    vault.stage_settings().unwrap();
    let pending = contents(&snapshot.with_extension("hold.pending")).unwrap();
    assert!(!snapshot.exists());
    assert!(vault
        .credentials
        .reads
        .lookup(snapshot, Some(&pending))
        .is_none());
    vault.publish_settings().unwrap();
    assert!(contents(snapshot) == Some(pending.clone()));
    let view = vault
        .credentials
        .reads
        .lookup(snapshot, Some(&pending))
        .unwrap();
    assert_eq!(view.get("one").as_deref(), Some("synthetic-1"));
    assert!(view.get("absent").is_none());
    assert!(vault
        .credentials
        .reads
        .lookup(&path.join("other.hold"), Some(&pending))
        .is_none());
}

#[test]
fn cached_reads_promote_to_a_live_client_and_preserve_other_accounts() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("promote-vault-view");
    let path = workspace.file_path("vault");
    let db = workspace.file_path("settings.sqlite");
    let mut vault = SettingsSecrets::open_for_save(&path, &db).unwrap();
    vault.set_secret("keep", "fixture-中文").unwrap();
    vault.set_secret("remove", "fixture-2").unwrap();
    vault.save().unwrap();
    let original = contents(&vault.snapshot).unwrap();
    let view = vault
        .credentials
        .reads
        .lookup(&vault.snapshot, Some(&original))
        .unwrap();

    // Install the read-only state explicitly: other concurrent tests may have
    // replaced the process-wide password between two independent opens.
    vault.stronghold = Stronghold::default();
    vault.access = Mutex::new(Access::Reading(view));
    assert_eq!(vault.get_secret("keep").as_deref(), Some("fixture-中文"));
    assert!(vault.stronghold.get_client(CLIENT_NAME).is_err());
    vault.set_secret("remove", "").unwrap();
    vault.set_secret("add", "fixture-3").unwrap();
    assert!(vault.get_secret("remove").is_none());
    vault.save().unwrap();
    assert!(vault
        .credentials
        .reads
        .lookup(&vault.snapshot, Some(&original))
        .is_none());
    drop(vault);
    let restored = SettingsSecrets::open_with_db(&path, &db).unwrap();
    assert_eq!(restored.get_secret("keep").as_deref(), Some("fixture-中文"));
    assert_eq!(restored.get_secret("add").as_deref(), Some("fixture-3"));
    assert!(restored.get_secret("remove").is_none());
}

#[test]
fn external_replacement_of_equal_size_invalidates_reads_and_pending_edits() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("vault-view-external-replacement");
    let path = workspace.file_path("vault");
    let db = workspace.file_path("settings.sqlite");
    let mut vault = SettingsSecrets::open_for_save(&path, &db).unwrap();
    vault.set_secret("one", "fixture-one").unwrap();
    vault.save().unwrap();
    let original = contents(&vault.snapshot).unwrap();
    let view = vault
        .credentials
        .reads
        .lookup(&vault.snapshot, Some(&original))
        .unwrap();
    vault.stronghold = Stronghold::default();
    vault.access = Mutex::new(Access::Reading(view));
    let replacement = vec![b'x'; original.len()];
    fs::write(&vault.snapshot, &replacement).unwrap();
    assert!(vault.set_secret("one", "fixture-two").is_err());
    assert!(vault.save().is_err());
    assert!(vault
        .credentials
        .reads
        .lookup(&vault.snapshot, Some(&replacement))
        .is_none());
    drop(vault);
    assert!(SettingsSecrets::open_with_db(&path, &db).is_err());
    assert!(fs::read(path.join(VAULT_SNAPSHOT_FILE)).unwrap() == replacement);
}

#[test]
fn missing_or_replaced_vault_inputs_cannot_reuse_an_old_view() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("changed-vault-inputs");
    let path = workspace.file_path("vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = SettingsSecrets::open_for_save(&path, &db).unwrap();
    vault.set_secret("one", "fixture-one").unwrap();
    vault.save().unwrap();
    drop(vault);
    for name in [VAULT_SALT_FILE, VAULT_KEY_FILE] {
        let file = path.join(name);
        let original = fs::read(&file).unwrap();
        fs::write(&file, [0x77; VAULT_KEY_LEN]).unwrap();
        assert!(SettingsSecrets::open_with_db(&path, &db).is_err());
        fs::remove_file(&file).unwrap();
        assert!(SettingsSecrets::open_with_db(&path, &db).is_err());
        fs::write(&file, &original).unwrap();
        let restored = SettingsSecrets::open_with_db(&path, &db).unwrap();
        assert_eq!(restored.get_secret("one").as_deref(), Some("fixture-one"));
    }
}
