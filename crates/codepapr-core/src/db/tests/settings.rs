use super::*;

#[derive(Default)]
struct TestSettingsVault {
    stored: InMemorySecretStorage,
    fail_save: bool,
    saves: AtomicU64,
}

impl SecretStorage for TestSettingsVault {
    fn get_secret(&self, account: &str) -> Option<String> {
        self.stored.get_secret(account)
    }

    fn set_secret(&self, account: &str, value: &str) -> Result<(), String> {
        self.stored.set_secret(account, value)
    }

    fn save(&self) -> Result<(), String> {
        if self.fail_save {
            return Err("synthetic snapshot failure".into());
        }
        self.saves.fetch_add(1, Ordering::SeqCst);
        Ok(())
    }

    fn is_durable(&self) -> bool {
        true
    }
}

fn read_test_settings(path: &Path, secrets: Option<&dyn SecretStorage>) -> serde_json::Value {
    let json = load_app_settings_at(path, secrets, None)
        .unwrap()
        .settings_json
        .unwrap();
    serde_json::from_str(&json).unwrap()
}

#[test]
fn model_profile_secrets_follow_the_id_and_clear_on_delete() {
    let workspace = TestWorkspace::new("profile-secrets");
    let db_path = workspace.file_path("settings.sqlite");
    let vault = TestSettingsVault::default();
    save_app_settings_at(
        &db_path,
        &vault,
        r#"{"apiKey":"global-synthetic", "modelProfiles":[
            {"id":"one","apiKey":"first-synthetic"},{"id":"two","apiKey":"second-synthetic"}
        ]}"#,
    )
    .unwrap();
    let raw = read_test_settings(&db_path, None);
    assert_eq!(raw["apiKey"], "");
    assert_eq!(raw["modelProfiles"][0]["apiKey"], "");
    assert_eq!(raw["modelProfiles"][1]["apiKey"], "");

    save_app_settings_at(
        &db_path,
        &vault,
        r#"{"modelProfiles":[
            {"id":"two","apiKey":"second-synthetic"},{"id":"one"}
        ]}"#,
    )
    .unwrap();
    let loaded = read_test_settings(&db_path, Some(&vault));
    assert_eq!(loaded["apiKey"], "global-synthetic");
    assert_eq!(loaded["modelProfiles"][0]["apiKey"], "second-synthetic");
    assert_eq!(loaded["modelProfiles"][1]["apiKey"], "first-synthetic");
    assert_eq!(vault.saves.load(Ordering::SeqCst), 1);

    save_app_settings_at(
        &db_path,
        &vault,
        r#"{"modelProfiles":[{"id":"two","apiKey":""}]}"#,
    )
    .unwrap();
    assert!(vault.get_secret("model_profile_api_key:one").is_none());
    assert!(vault.get_secret("model_profile_api_key:two").is_none());
    let imported = InMemorySecretStorage::new();
    imported
        .set_secret("model_profile_api_key:two", "stale-synthetic")
        .unwrap();
    let json = load_app_settings_at(&db_path, Some(&vault), Some(&imported))
        .unwrap()
        .settings_json
        .unwrap();
    let loaded: serde_json::Value = serde_json::from_str(&json).unwrap();
    assert_eq!(loaded["modelProfiles"][0]["apiKey"], "");
}

#[test]
fn legacy_model_profile_secrets_are_redacted_only_after_durable_save() {
    let workspace = TestWorkspace::new("legacy-profile-secrets");
    let db_path = workspace.file_path("settings.sqlite");
    let json = r#"{"apiKey":"global-synthetic","deepseek":{"apiKey":"ds-synthetic"},
            "custom":{"apiKey":"custom-synthetic"},"local":{"apiKey":"local-synthetic"},
            "modelProfiles":[{"id":"one","apiKey":"existing-synthetic"},
            {"id":" one ","apiKey":"duplicate-synthetic"},{"apiKey":"missing-id-synthetic"}]}"#;
    write_app_settings(&open_app_db_at(&db_path).unwrap(), json).unwrap();

    let volatile = InMemorySecretStorage::new();
    assert_eq!(
        read_test_settings(&db_path, Some(&volatile))["apiKey"],
        "global-synthetic"
    );
    assert_eq!(
        read_test_settings(&db_path, None)["custom"]["apiKey"],
        "custom-synthetic"
    );
    let vault = TestSettingsVault {
        fail_save: true,
        ..Default::default()
    };
    assert_eq!(
        read_test_settings(&db_path, Some(&vault))["modelProfiles"][0]["apiKey"],
        "existing-synthetic"
    );
    assert_eq!(
        read_test_settings(&db_path, None)["modelProfiles"][1]["apiKey"],
        "duplicate-synthetic"
    );
    assert!(vault.get_secret(PRIMARY_KEY_ACCOUNT).is_none());

    let vault = TestSettingsVault::default();
    let hydrated = read_test_settings(&db_path, Some(&vault));
    assert_eq!(hydrated["modelProfiles"][0]["id"], "one");
    assert_eq!(hydrated["modelProfiles"][1]["id"], "profile-2");
    assert_eq!(hydrated["modelProfiles"][2]["id"], "profile-3");
    let raw = read_test_settings(&db_path, None);
    assert!(!raw.to_string().contains("synthetic"));
    assert_eq!(read_test_settings(&db_path, Some(&vault)), hydrated);
    assert_eq!(vault.saves.load(Ordering::SeqCst), 1);
}

#[test]
fn settings_vault_failure_rolls_back_a_new_save() {
    let workspace = TestWorkspace::new("settings-vault-failure");
    let db_path = workspace.file_path("settings.sqlite");
    write_app_settings(
        &open_app_db_at(&db_path).unwrap(),
        r#"{"name":"before","modelProfiles":[{"id":"one","apiKey":""}]}"#,
    )
    .unwrap();
    let vault = TestSettingsVault {
        fail_save: true,
        ..Default::default()
    };
    vault
        .set_secret("model_profile_api_key:one", "old-synthetic")
        .unwrap();
    let result = save_app_settings_at(
        &db_path,
        &vault,
        r#"{"name":"after","modelProfiles":[{"id":"one","apiKey":"new-synthetic"}]}"#,
    );
    assert!(result.err().unwrap().contains("synthetic snapshot failure"));
    let loaded = read_test_settings(&db_path, Some(&vault));
    assert_eq!(loaded["name"], "before");
    assert_eq!(loaded["modelProfiles"][0]["apiKey"], "old-synthetic");
}

#[test]
fn settings_vault_restarts_before_and_after_sqlite_commit() {
    use crate::settings_vault::{configure_test_snapshot_cost, SettingsSecrets};
    configure_test_snapshot_cost();
    let workspace = TestWorkspace::new("settings-vault-restart");
    let vault_path = workspace.file_path("vault");
    let db_path = workspace.file_path("settings.sqlite");
    let open_vault = || SettingsSecrets::open_with_db(&vault_path, &db_path).unwrap();
    let vault = open_vault();
    let old = r#"{"modelProfiles":[{"id":"one","apiKey":"old-synthetic","baseURL":"https://old.invalid"}]}"#;
    save_app_settings_at(&db_path, &vault, old).unwrap();

    // Simulate exiting after staging an update before committing SQLite.
    vault
        .set_secret("model_profile_api_key:one", "uncommitted-synthetic")
        .unwrap();
    vault.stage_settings().unwrap();
    drop(vault);
    let vault = open_vault();
    let loaded = read_test_settings(&db_path, Some(&vault));
    assert_eq!(loaded["modelProfiles"][0]["apiKey"], "old-synthetic");
    assert_eq!(loaded["modelProfiles"][0]["baseURL"], "https://old.invalid");

    // Simulate exiting after SQLite commits but before snapshot publication.
    let mut conn = open_app_db_at(&db_path).unwrap();
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .unwrap();
    let mut new = serde_json::json!({
        "modelProfiles": [{"id":"one","apiKey":"committed-synthetic","baseURL":"https://new.invalid"}]
    });
    let changes = prepare_settings_secrets(&vault, &mut new, false);
    write_app_settings(&tx, &new.to_string()).unwrap();
    stage_settings_secrets(&tx, &vault, &changes).unwrap();
    tx.commit().unwrap();
    drop(vault);
    let restored = settings_access::load_at(&db_path, &vault_path, None).unwrap();
    let loaded: serde_json::Value = serde_json::from_str(&restored.settings_json.unwrap()).unwrap();
    assert_eq!(loaded["modelProfiles"][0]["apiKey"], "committed-synthetic");
    assert_eq!(loaded["modelProfiles"][0]["baseURL"], "https://new.invalid");
    let pending_count: usize = conn
        .query_row(
            "SELECT COUNT(*) FROM settings WHERE key = ?1",
            [SETTINGS_VAULT_PENDING_KEY],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(pending_count, 0);
}

#[test]
fn wait_for_epoch_returns_when_epoch_advances() {
    let epoch = std::sync::Arc::new(AtomicU64::new(7));
    let epoch_for_thread = epoch.clone();
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_millis(60));
        epoch_for_thread.fetch_add(1, Ordering::SeqCst);
    });
    assert!(wait_for_epoch(&epoch, 7, std::time::Duration::from_secs(2)));
}

#[test]
fn wait_for_epoch_times_out_when_epoch_stays_put() {
    let epoch = AtomicU64::new(7);
    assert!(!wait_for_epoch(
        &epoch,
        7,
        std::time::Duration::from_millis(40)
    ));
}
