use super::*;
use crate::db::{
    recent_workspaces::{note_recent_workspace_impl, set_recent_workspaces_impl},
    save_app_settings_at, write_app_settings, InMemorySecretStorage, PRIMARY_KEY_ACCOUNT,
};
use crate::settings_vault::configure_test_snapshot_cost;
use crate::test_helpers::TestWorkspace;

fn save_at(db: &Path, vault: &Path, json: &str) -> Result<AppSettingsResult, String> {
    save_checked_at(db, vault, json, None)
}

#[test]
fn conflicting_first_credential_save_does_not_initialize_a_vault() {
    configure_test_snapshot_cost();
    let ws = TestWorkspace::new("settings-conflict-no-vault");
    let db = ws.file_path("settings.sqlite");
    let vault = ws.file_path("vault");
    save_checked_at(&db, &vault, r#"{"lang":"en"}"#, Some("0")).unwrap();
    let stale = save_checked_at(&db, &vault, r#"{"apiKey":"fixture-only"}"#, Some("0"));
    assert!(stale
        .err()
        .unwrap()
        .starts_with("settings-revision-conflict:"));
    assert!(!SettingsSecrets::snapshot_exists(&vault).unwrap());
}

#[test]
fn stale_profile_deletion_never_alters_saved_credentials() {
    configure_test_snapshot_cost();
    let ws = TestWorkspace::new("settings-profile-conflict");
    let db = ws.file_path("settings.sqlite");
    let vault = ws.file_path("vault");
    let base = r#"{"lang":"en","modelProfiles":[]}"#;
    let added = r#"{"lang":"en","modelProfiles":[{"id":"a","apiKey":"synthetic-one"}]}"#;
    let first = save_checked_at(&db, &vault, base, Some("0")).unwrap();
    let saved = save_checked_at(&db, &vault, added, Some(&first.revision)).unwrap();
    assert_ne!(first.revision, saved.revision);
    assert!(!saved.settings_json.unwrap().contains("synthetic"));
    let stale = save_checked_at(&db, &vault, base, Some(&first.revision))
        .err()
        .unwrap();
    assert!(stale.starts_with("settings-revision-conflict:"));
    let reloaded = load_at(&db, &vault, None).unwrap();
    assert_eq!(reloaded.revision, saved.revision);
    let value: Value = serde_json::from_str(&reloaded.settings_json.unwrap()).unwrap();
    assert_eq!(value["modelProfiles"][0]["apiKey"], "synthetic-one");
    let changed = added.replace("synthetic-one", "synthetic-two");
    let rotated = save_checked_at(&db, &vault, &changed, Some(&saved.revision)).unwrap();
    assert_ne!(rotated.revision, saved.revision);
    assert!(save_checked_at(&db, &vault, added, Some(&saved.revision)).is_err());
    assert!(load_at(&db, &vault, None)
        .unwrap()
        .settings_json
        .unwrap()
        .contains("synthetic-two"));
    save_checked_at(&db, &vault, base, Some(&rotated.revision)).unwrap();
    let removed = SettingsSecrets::open_with_db(&vault, &db).unwrap();
    assert!(removed.get_secret("model_profile_api_key:a").is_none());
}

#[test]
fn profile_migration_and_clock_rollback_return_the_committed_version() {
    configure_test_snapshot_cost();
    let ws = TestWorkspace::new("settings-profile-migration");
    let db = ws.file_path("settings.sqlite");
    let vault = ws.file_path("vault");
    let conn = open_app_db_at(&db).unwrap();
    write_app_settings(&conn, r#"{"apiKey":"synthetic-old"}"#).unwrap();
    let future = i64::MAX - 10;
    conn.execute("UPDATE settings SET updated_at = ?1", [future])
        .unwrap();
    let loaded = load_at(&db, &vault, None).unwrap();
    assert_eq!(loaded.revision, (future + 1).to_string());
    let saved = save_checked_at(&db, &vault, r#"{"lang":"en"}"#, Some(&loaded.revision)).unwrap();
    assert_eq!(saved.revision, (future + 2).to_string());
    assert!(load_at(&db, &vault, None)
        .unwrap()
        .settings_json
        .unwrap()
        .contains("synthetic-old"));
}

#[test]
fn invalid_settings_are_not_replaced_by_an_unrelated_save() {
    let workspace = TestWorkspace::new("settings-corrupt-row");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let conn = open_app_db_at(&db).unwrap();
    for bad in [
        "{",
        "[]",
        r#"{"modelProfiles":{}}"#,
        r#"{"modelProfiles":[null]}"#,
        r#"{"modelProfiles":[{"id":"a","apiKey":{}}]}"#,
        r#"{"custom":{"apiKey":42}}"#,
        r#"{"custom":["old"]}"#,
        r#"{"modelProfiles":[{"id":{"legacy":"p"}}]}"#,
        r#"{"modelProfiles":[{"id":"p","baseURL":{"unsupported":true}}]}"#,
        r#"{"modelProfiles":[{"id":"p","name":7}]}"#,
        r#"{"primaryProfileId":["p"]}"#,
        r#"{"mentorModel":{"unsupported":true}}"#,
    ] {
        write_app_settings(&conn, bad).unwrap();
        assert!(save_app_settings_at(&db, &EmptyVault, r#"{"theme":"light"}"#).is_err());
        assert_eq!(stored_settings(&db).unwrap().0.as_deref(), Some(bad));
        assert!(load_at(&db, &vault, None).is_err());
        assert!(note_recent_workspace_impl(&db, "fixture").is_err());
        assert!(set_recent_workspaces_impl(&db, "[]").is_err());
        assert!(load_app_settings_at(&db, Some(&EmptyVault), None).is_err());
        assert!(save_at(&db, &vault, r#"{"modelProfiles":[]}"#).is_err());
        assert_eq!(stored_settings(&db).unwrap().0.as_deref(), Some(bad));
        assert!(!SettingsSecrets::snapshot_exists(&vault).unwrap());
    }
}

#[test]
fn malformed_fields_report_the_exact_slot_without_disclosing_values() {
    let error = parse(r#"{"modelProfiles":[{"id":"one"},{"id":{"fixture":true}}]}"#).unwrap_err();
    assert!(error.starts_with("settings-invalid: modelProfiles[1].id"));
    assert!(!error.contains("fixture"));
    let row = parse(
        r#"{
        "primaryProfileId":null,"local":null,"modelProfiles":[
            {"name":null,"id":null,"apiKey":null,"model":"legacy","futureField":{"v":1}},
            {"id":"explicit","apiMode":"future-mode"}
        ]
    }"#,
    )
    .unwrap();
    assert_eq!(row["modelProfiles"][0]["id"], "profile-1");
    assert_eq!(row["modelProfiles"][0]["futureField"]["v"], 1);
    assert_eq!(row["modelProfiles"][1]["apiMode"], "future-mode");
}

#[test]
fn recent_workspace_updates_do_not_migrate_legacy_profiles() {
    let workspace = TestWorkspace::new("settings-recent-unmigrated");
    let db = workspace.file_path("settings.sqlite");
    let original = r#"{"modelProfiles":[{"model":"legacy","apiKey":null}],"custom":{"apiKey":""}}"#;
    write_app_settings(&open_app_db_at(&db).unwrap(), original).unwrap();
    note_recent_workspace_impl(&db, "fixture").unwrap();
    let mut updated: Value =
        serde_json::from_str(&stored_settings(&db).unwrap().0.unwrap()).unwrap();
    assert_eq!(updated["recentWorkspaces"][0]["path"], "fixture");
    updated.as_object_mut().unwrap().remove("recentWorkspaces");
    assert_eq!(updated, serde_json::from_str::<Value>(original).unwrap());
}

#[test]
fn fast_path_cannot_commit_a_secret_if_the_precheck_is_missed() {
    let workspace = TestWorkspace::new("settings-skip-vault-guard");
    let db = workspace.file_path("settings.sqlite");
    for json in [
        r#"{"deepseek":{"apiKey":"nested-synthetic"}}"#,
        r#"{"modelProfiles":[{"apiKey":"profile-synthetic"}]}"#,
    ] {
        assert!(non_secret_settings(json).unwrap().is_none());
        assert!(save_app_settings_at(&db, &EmptyVault, json).is_err());
        assert_eq!(stored_settings(&db).unwrap(), (None, false, 0));
    }
}

#[test]
fn a_plain_save_never_overwrites_an_unreadable_vault() {
    let workspace = TestWorkspace::new("settings-save-corrupt-vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    std::fs::create_dir(&vault).unwrap();
    let snapshot = vault.join("vault.hold");
    std::fs::write(&snapshot, b"invalid").unwrap();
    assert!(save_at(&db, &vault, "{}").is_err());
    assert_eq!(stored_settings(&db).unwrap(), (None, false, 0));
    assert_eq!(std::fs::read(snapshot).unwrap(), b"invalid");
}

#[test]
fn non_secret_saves_skip_initialization_and_preserve_explicit_clears() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("settings-save-no-vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let fallback = InMemorySecretStorage::new();
    fallback
        .set_secret(PRIMARY_KEY_ACCOUNT, "prior-synthetic")
        .unwrap();
    for theme in ["light", "dark"] {
        let json = serde_json::json!({
            "theme": theme, "apiKey": " ", "modelProfiles": [{"name":"Local","apiKey":""}]
        });
        let result = save_at(&db, &vault, &json.to_string()).unwrap();
        let raw: Value = serde_json::from_str(&result.settings_json.unwrap()).unwrap();
        assert_eq!(raw["theme"], theme);
        assert!(raw["apiKey"].is_null());
        assert_eq!(raw["modelProfiles"][0]["id"], "profile-1");
        assert!(raw["modelProfiles"][0]["apiKey"].is_null());
        assert!(!SettingsSecrets::snapshot_exists(&vault).unwrap());
        assert!(!vault.join("vault.key").exists());
        assert!(!vault.join("salt.txt").exists());
        assert!(!vault.join("vault.hold.pending").exists());
        let loaded = load_at(&db, &vault, Some(&fallback)).unwrap();
        let value: Value = serde_json::from_str(&loaded.settings_json.unwrap()).unwrap();
        assert_eq!(value["apiKey"], "");
    }
}

#[test]
fn first_secret_save_creates_a_vault_and_existing_credentials_can_be_cleared() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("settings-initialize-on-secret");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let json = r#"{"apiKey":"new-synthetic","modelProfiles":[{"apiKey":"profile-synthetic"}]}"#;
    let result = save_at(&db, &vault, json).unwrap();
    assert!(!result.settings_json.unwrap().contains("synthetic"));
    assert!(SettingsSecrets::snapshot_exists(&vault).unwrap());
    let load = || -> Value {
        serde_json::from_str(&load_at(&db, &vault, None).unwrap().settings_json.unwrap()).unwrap()
    };
    save_at(&db, &vault, r#"{"theme":"dark","modelProfiles":[{}]}"#).unwrap();
    assert_eq!(load()["apiKey"], "new-synthetic");
    assert_eq!(load()["modelProfiles"][0]["apiKey"], "profile-synthetic");
    save_at(&db, &vault, r#"{"apiKey":"","modelProfiles":[]}"#).unwrap();
    assert_eq!(load()["apiKey"], "");
    let vault = SettingsSecrets::open_with_db(&vault, &db).unwrap();
    assert!(vault
        .get_secret("model_profile_api_key:profile-1")
        .is_none());
}

#[test]
fn empty_and_non_secret_settings_do_not_create_a_vault() {
    let workspace = TestWorkspace::new("settings-no-vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    assert!(load_at(&db, &vault, None).unwrap().settings_json.is_none());
    assert!(!vault.exists());
    let conn = open_app_db_at(&db).unwrap();
    let json = r#"{"theme":"dark","mentorApiKey":null,"modelProfiles":[{"name":"Local"}]}"#;
    write_app_settings(&conn, json).unwrap();
    let fallback = InMemorySecretStorage::new();
    fallback
        .set_secret(PRIMARY_KEY_ACCOUNT, "synthetic")
        .unwrap();
    fallback
        .set_secret(super::super::MENTOR_KEY_ACCOUNT, "cleared")
        .unwrap();
    let loaded = load_at(&db, &vault, Some(&fallback)).unwrap();
    let expected =
        load_app_settings_at(&db, Some(&InMemorySecretStorage::new()), Some(&fallback)).unwrap();
    assert_eq!(loaded.settings_json, expected.settings_json);
    let value: Value = serde_json::from_str(&loaded.settings_json.unwrap()).unwrap();
    assert_eq!(value["theme"], "dark");
    assert_eq!(value["modelProfiles"][0]["id"], "profile-1");
    assert_eq!(value["apiKey"], "synthetic");
    assert_eq!(value["mentorApiKey"], "");
    assert!(!vault.exists());
}

#[test]
fn legacy_settings_still_migrate_and_saved_credentials_survive_reload() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("settings-legacy-vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let conn = open_app_db_at(&db).unwrap();
    write_app_settings(&conn, r#"{"modelProfiles":[{"apiKey":"synthetic-old"}]}"#).unwrap();
    let load = || -> Value {
        serde_json::from_str(&load_at(&db, &vault, None).unwrap().settings_json.unwrap()).unwrap()
    };
    assert_eq!(load()["modelProfiles"][0]["apiKey"], "synthetic-old");
    assert!(SettingsSecrets::snapshot_exists(&vault).unwrap());
    let stored = load_app_settings_at(&db, None, None)
        .unwrap()
        .settings_json
        .unwrap();
    assert!(!stored.contains("synthetic-old"));
    let credentials = SettingsSecrets::open_with_db(&vault, &db).unwrap();
    save_app_settings_at(&db, &credentials, r#"{"apiKey":"synthetic-new"}"#).unwrap();
    drop(credentials);
    assert_eq!(load()["apiKey"], "synthetic-new");
}

#[test]
fn malformed_profiles_cannot_remove_existing_roles_or_credentials() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("settings-malformed-roles");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let valid =
        r#"{"modelProfiles":[{"id":"main","apiKey":"fixture-one"}],"primaryProfileId":"main"}"#;
    let saved = save_at(&db, &vault, valid).unwrap();
    let result = save_checked_at(
        &db,
        &vault,
        r#"{"modelProfiles":[null]}"#,
        Some(&saved.revision),
    );
    let loaded = load_at(&db, &vault, None).unwrap();
    let value: Value = serde_json::from_str(&loaded.settings_json.unwrap()).unwrap();
    assert_eq!(value["primaryProfileId"], "main");
    assert_eq!(value["modelProfiles"][0]["apiKey"], "fixture-one");
    assert_eq!(loaded.revision, saved.revision);
    assert!(result.is_err());
}

#[test]
fn corrupt_pending_snapshot_does_not_replace_the_last_readable_vault() {
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("settings-corrupt-pending");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let saved = save_at(&db, &vault, r#"{"apiKey":"fixture-one"}"#).unwrap();
    let snapshot = vault.join("vault.hold");
    let pending = vault.join("vault.hold.pending");
    let original = std::fs::read(&snapshot).unwrap();
    std::fs::write(&pending, b"interrupted publication").unwrap();
    open_app_db_at(&db)
        .unwrap()
        .execute(
            "INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', 0)",
            [SETTINGS_VAULT_PENDING_KEY],
        )
        .unwrap();
    assert!(load_at(&db, &vault, None).is_err());
    assert!(save_at(&db, &vault, r#"{"lang":"en"}"#).is_err());
    assert!(std::fs::read(&snapshot).unwrap() == original);
    assert_eq!(std::fs::read(&pending).unwrap(), b"interrupted publication");
    let (stored, interrupted, _) = stored_settings(&db).unwrap();
    assert!(interrupted);
    assert_eq!(stored, saved.settings_json);

    // A missing pending file can also mean publication finished just
    // before exit. Only a readable live copy can complete the transaction.
    std::fs::remove_file(&pending).unwrap();
    std::fs::write(&snapshot, b"invalid live snapshot").unwrap();
    assert!(load_at(&db, &vault, None).is_err());
    assert!(stored_settings(&db).unwrap().1);
    std::fs::write(&snapshot, original).unwrap();
    let loaded = load_at(&db, &vault, None).unwrap();
    assert!(loaded.settings_json.unwrap().contains("fixture-one"));
    assert!(!stored_settings(&db).unwrap().1);
}

#[test]
fn pending_publication_cannot_be_skipped_even_without_a_settings_row() {
    let workspace = TestWorkspace::new("settings-pending-vault");
    let db = workspace.file_path("settings.sqlite");
    let vault = workspace.file_path("vault");
    let conn = open_app_db_at(&db).unwrap();
    conn.execute(
        "INSERT INTO settings (key, value, updated_at) VALUES (?1, '1', 0)",
        [SETTINGS_VAULT_PENDING_KEY],
    )
    .unwrap();
    let err = load_at(&db, &vault, None)
        .err()
        .expect("missing pending snapshot");
    assert!(err.contains("找不到已提交的加密密钥库"), "{err}");
    let err = save_at(&db, &vault, r#"{"theme":"dark"}"#).err().unwrap();
    assert!(err.contains("找不到已提交的加密密钥库"), "{err}");
    assert!(load_app_settings_at(&db, None, None)
        .unwrap()
        .settings_json
        .is_none());
}
