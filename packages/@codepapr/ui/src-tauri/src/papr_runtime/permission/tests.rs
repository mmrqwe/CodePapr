use super::*;
use crate::papr_runtime::manifest::PaprManifest;
use codepapr_core::shared::lock;

// Test processes must never touch the user's settings database.
static DOCUMENT: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

pub(super) const APP_SETTINGS: PermissionStore = PermissionStore {
    load: || Ok(lock(&DOCUMENT).clone()),
    replace: |expected, desired| {
        let mut raw = lock(&DOCUMENT);
        if raw.as_deref() != expected {
            return Ok(false);
        }
        *raw = Some(desired.to_string());
        Ok(true)
    },
};

fn reset_test_settings() {
    *lock(&DOCUMENT) = None;
}

fn seed(settings: AppPermissionSettings) -> Result<(), String> {
    *lock(&DOCUMENT) = Some(serde_json::to_string(&settings).unwrap());
    Ok(())
}

fn grant() -> PermissionEdit {
    PermissionEdit {
        expected: AppPermissionSettings::default(),
        desired: AppPermissionSettings {
            default_network: true,
            ..Default::default()
        },
    }
}

fn make_manifest(
    local: Option<PaprLocalAccess>,
    network: Option<bool>,
    level: Option<u8>,
) -> PaprManifest {
    PaprManifest {
        spec: "papr/0.1".into(),
        name: "Test".into(),
        version: None,
        entry: None,
        icon: None,
        kind: None,
        surface: None,
        lifecycle: None,
        permissions: None,
        agents: Some(vec![crate::papr_runtime::manifest::PaprAgentDef {
            name: "assistant".into(),
            model: None,
            system_prompt: None,
            tools: None,
            max_tool_rounds: None,
            inherit_context: None,
        }]),
        command: None,
        args: None,
        port: None,
        level,
        local,
        network,
        inbox: None,
    }
}

#[test]
fn legacy_level_mapping() {
    assert_eq!(legacy_level_to_access(0), PaprAccess::NONE);
    assert_eq!(
        legacy_level_to_access(1),
        PaprAccess {
            local: PaprLocalAccess::Read,
            network: false
        }
    );
    assert_eq!(
        legacy_level_to_access(2),
        PaprAccess {
            local: PaprLocalAccess::Read,
            network: true
        }
    );
    assert_eq!(
        legacy_level_to_access(3),
        PaprAccess {
            local: PaprLocalAccess::Write,
            network: true
        }
    );
}

#[test]
fn intersect_only_narrows() {
    let a = PaprAccess {
        local: PaprLocalAccess::Write,
        network: true,
    };
    let b = PaprAccess {
        local: PaprLocalAccess::Read,
        network: false,
    };
    let narrowed = intersect_access(a, b);
    assert_eq!(narrowed.local, PaprLocalAccess::Read);
    assert!(!narrowed.network);
    // 覆盖不会放大
    let kept = intersect_access(b, a);
    assert_eq!(kept, narrowed);
}

/// APP_SETTINGS / app_context 是进程级全局：本模块凡读写生效档的测试
/// 必须串行，否则并行运行时互相覆盖（尤其带迁移回写的用例）。
static SETTINGS_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn _settings_guard() -> std::sync::MutexGuard<'static, ()> {
    SETTINGS_LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

#[test]
fn manifest_access_prefers_two_axis_over_legacy_level() {
    let _guard = _settings_guard();
    reset_test_settings();
    let m = make_manifest(Some(PaprLocalAccess::Read), Some(true), Some(0));
    assert_eq!(
        manifest_access(&m, &AppPermissionSettings::default()),
        PaprAccess {
            local: PaprLocalAccess::Read,
            network: true
        }
    );
    let legacy = make_manifest(None, None, Some(2));
    assert_eq!(
        manifest_access(&legacy, &AppPermissionSettings::default()),
        PaprAccess {
            local: PaprLocalAccess::Read,
            network: true
        }
    );
}

#[test]
fn check_storage_always_available() {
    let _guard = _settings_guard();
    reset_test_settings();
    // papr.db / papr.fs 是 app 自有沙箱：local=none 也放行
    let none = make_manifest(Some(PaprLocalAccess::None), Some(false), None);
    assert!(check_permission(&none, "test-app", "storage:read").is_ok());
    assert!(check_permission(&none, "test-app", "storage:write").is_ok());
    assert!(check_permission(&none, "test-app", "fs:read").is_ok());
    assert!(check_permission(&none, "test-app", "fs:write").is_ok());
    let read = make_manifest(Some(PaprLocalAccess::Read), Some(false), None);
    assert!(check_permission(&read, "test-app", "storage:write").is_ok());
    assert!(check_permission(&read, "test-app", "fs:write").is_ok());
}

#[test]
fn check_http_requires_network() {
    let _guard = _settings_guard();
    reset_test_settings();
    let off = make_manifest(Some(PaprLocalAccess::Read), Some(false), None);
    assert!(check_permission(&off, "test-app", "http:get").is_err());
    let on = make_manifest(Some(PaprLocalAccess::Read), Some(true), None);
    assert!(check_permission(&on, "test-app", "http:post").is_ok());
}

#[test]
fn check_agent_requires_declared_agent() {
    let _guard = _settings_guard();
    reset_test_settings();
    let m = make_manifest(Some(PaprLocalAccess::None), Some(false), None);
    assert!(check_permission(&m, "test-app", "agent:run:assistant").is_ok());
    assert!(check_permission(&m, "test-app", "agent:run:nobody").is_err());
}

#[test]
fn user_override_narrows_manifest_access() {
    let _guard = _settings_guard();
    reset_test_settings();
    // 用独立 app id：persist 的 override 是全局共享状态，若与其它测试
    // 共用 "test-app" 且不清理，并行运行时会把其它用例的断言收窄失败。
    let app_id = "override-app";
    seed(AppPermissionSettings {
        default_local: PaprLocalAccess::None,
        default_network: false,
        app_overrides: {
            let mut map = HashMap::new();
            map.insert(
                app_id.into(),
                PaprAccess {
                    local: PaprLocalAccess::None,
                    network: false,
                },
            );
            map
        },
    })
    .unwrap();
    let m = make_manifest(Some(PaprLocalAccess::Write), Some(true), None);
    let access = resolve_effective_access(&m, app_id);
    assert_eq!(access.local, PaprLocalAccess::None);
    assert!(!access.network);
    // 未覆盖的 app 使用 manifest 声明
    let other = make_manifest(Some(PaprLocalAccess::Read), Some(true), None);
    let access2 = resolve_effective_access(&other, "other-app");
    assert_eq!(access2.local, PaprLocalAccess::Read);
    assert!(access2.network);

    // 清理全局 settings，避免污染并行运行的其它用例
    reset_test_settings();
}

#[test]
fn scoped_overrides_do_not_leak_across_workspaces() {
    let _guard = _settings_guard();
    reset_test_settings();
    // 两个工作区各有一个同名 app "shared"：override 必须按 scope 隔离
    let mut map = HashMap::new();
    map.insert(
        override_key("/tmp/proj-a", "shared"),
        PaprAccess {
            local: PaprLocalAccess::None,
            network: false,
        },
    );
    map.insert(
        override_key("/tmp/proj-b", "shared"),
        PaprAccess {
            local: PaprLocalAccess::Read,
            network: false,
        },
    );
    seed(AppPermissionSettings {
        default_local: PaprLocalAccess::Write,
        default_network: true,
        app_overrides: map,
    })
    .unwrap();
    let m = make_manifest(Some(PaprLocalAccess::Write), Some(true), None);
    // 同名 app 在两个工作区分别命中各自的 override（尾部分隔符归一化）
    crate::papr_runtime::app_context::register("shared", "/tmp/proj-a");
    let a = resolve_effective_access(&m, "shared");
    assert_eq!(a.local, PaprLocalAccess::None);
    crate::papr_runtime::app_context::register("shared", "/tmp/proj-b/");
    let b = resolve_effective_access(&m, "shared");
    assert_eq!(b.local, PaprLocalAccess::Read);
    assert!(!b.network);

    crate::papr_runtime::app_context::unregister("shared");
    reset_test_settings();
}

#[test]
fn legacy_bare_override_migrates_to_scoped_key_once() {
    let _guard = _settings_guard();
    reset_test_settings();
    crate::papr_runtime::app_context::register("migrate-app", "/tmp/ws-mig");
    let mut map = HashMap::new();
    map.insert(
        "migrate-app".to_string(),
        PaprAccess {
            local: PaprLocalAccess::Read,
            network: false,
        },
    );
    seed(AppPermissionSettings {
        default_local: PaprLocalAccess::None,
        default_network: false,
        app_overrides: map,
    })
    .unwrap();
    let m = make_manifest(Some(PaprLocalAccess::Write), Some(true), None);
    let access = resolve_effective_access(&m, "migrate-app");
    assert_eq!(access.local, PaprLocalAccess::Read);
    assert!(!access.network);
    // 读时回写：裸键消失，命名空间键出现
    let after = get_app_settings().unwrap();
    assert!(!after.app_overrides.contains_key("migrate-app"));
    assert!(after.app_overrides.contains_key("/tmp/ws-mig::migrate-app"));

    crate::papr_runtime::app_context::unregister("migrate-app");
    reset_test_settings();
}

#[test]
fn unreadable_or_corrupt_permissions_block_writes_and_allow_retry() {
    let mut store = PermissionStore {
        load: || Err("locked".into()),
        replace: |_, _| panic!("must not overwrite unreadable settings"),
    };
    assert_eq!(store.read().unwrap_err(), "locked");
    assert_eq!(store.update(&grant()).unwrap_err(), "locked");
    store.load = || Ok(Some("null".into()));
    assert!(store.read().is_err());
    assert!(store.update(&grant()).is_err());
    store.load = || Ok(Some(r#"{"defaultLevel":2}"#.into()));
    assert!(store.read().unwrap().1.default_network);
}

#[test]
fn failed_save_keeps_last_successful_settings() {
    let _guard = _settings_guard();
    reset_test_settings();
    assert!(set_app_settings(grant()).unwrap().is_none());
    let revoke = PermissionEdit {
        expected: grant().desired,
        desired: grant().expected,
    };
    let store = PermissionStore {
        replace: |_, _| Err("disk full".into()),
        ..APP_SETTINGS
    };
    assert_eq!(store.update(&revoke).unwrap_err(), "disk full");
    assert!(get_app_settings().unwrap().default_network);
    assert!(set_app_settings(revoke).unwrap().is_none());
    assert!(!get_app_settings().unwrap().default_network);
}

#[test]
fn failed_migration_keeps_the_legacy_override_for_the_next_attempt() {
    let _guard = _settings_guard();
    *lock(&DOCUMENT) = Some(r#"{"defaultLevel":3,"appOverrides":{"a":0}}"#.into());
    let store = PermissionStore {
        replace: |_, _| Err("read only".into()),
        ..APP_SETTINGS
    };
    let manifest = make_manifest(None, None, None);
    assert_eq!(
        store.effective_access(&manifest, "a", "ws::a").unwrap_err(),
        "read only"
    );
    let before = get_app_settings().unwrap();
    assert!(before.app_overrides.contains_key("a"));
    assert!(!before.app_overrides.contains_key("ws::a"));
    assert_eq!(
        APP_SETTINGS
            .effective_access(&manifest, "a", "ws::a")
            .unwrap(),
        PaprAccess::NONE
    );
    assert!(!get_app_settings().unwrap().app_overrides.contains_key("a"));
    assert!(get_app_settings()
        .unwrap()
        .app_overrides
        .contains_key("ws::a"));
    reset_test_settings();
}

#[test]
fn stale_drafts_return_latest_permissions_and_replayed_saves_succeed() {
    let _guard = _settings_guard();
    reset_test_settings();
    assert_eq!(set_app_settings(grant()).unwrap(), None);
    assert_eq!(set_app_settings(grant()).unwrap(), None);
    let manifest = make_manifest(None, None, None);
    assert!(
        APP_SETTINGS
            .effective_access(&manifest, "a", "ws::a")
            .unwrap()
            .network
    );
    let mut narrowed = grant().desired;
    narrowed
        .app_overrides
        .insert("ws::a".into(), PaprAccess::NONE);
    seed(narrowed.clone()).unwrap();
    assert_eq!(set_app_settings(grant()).unwrap(), Some(narrowed.clone()));
    assert_eq!(get_app_settings().unwrap(), narrowed);
    assert_eq!(
        APP_SETTINGS
            .effective_access(&manifest, "a", "ws::a")
            .unwrap(),
        PaprAccess::NONE
    );
    reset_test_settings();
}

#[test]
fn update_and_migration_recheck_when_a_second_writer_wins_during_commit() {
    let _guard = _settings_guard();
    reset_test_settings();
    let store = PermissionStore {
        replace: |_, _| {
            *lock(&DOCUMENT) = Some(r#"{"defaultLevel":3,"appOverrides":{"ws::a":0}}"#.into());
            Ok(false)
        },
        ..APP_SETTINGS
    };
    assert_eq!(
        store.update(&grant()).unwrap(),
        Some(get_app_settings().unwrap())
    );
    *lock(&DOCUMENT) = Some(r#"{"defaultLevel":3,"appOverrides":{"a":3}}"#.into());
    assert_eq!(
        store
            .effective_access(&make_manifest(None, None, None), "a", "ws::a")
            .unwrap(),
        PaprAccess::NONE
    );
    reset_test_settings();
}

#[test]
fn malformed_settings_are_not_empty_defaults() {
    for json in [
        "null",
        "{}",
        r#"{"defaultLocal":"read"}"#,
        r#"{"defaultLocal":"broken","defaultNetwork":true,"appOverrides":{}}"#,
        r#"{"defaultLocal":"write","defaultNetwork":true,"appOverrides":{"a":{}}}"#,
        r#"{"defaultLevel":1,"appOverrides":{"a":4}}"#,
        r#"{"defaultLevel":2,"appOverrides":{"a":"bad"}}"#,
    ] {
        assert!(
            serde_json::from_str::<AppPermissionSettings>(json).is_err(),
            "{json}"
        );
    }
}

#[test]
fn legacy_settings_deserialize() {
    let json = r#"{"defaultLevel":2,"allowLevel3":false,"appOverrides":{"app-a":1}}"#;
    let settings: AppPermissionSettings = serde_json::from_str(json).unwrap();
    assert_eq!(settings.default_local, PaprLocalAccess::Read);
    assert!(settings.default_network);
    let override_access = settings.app_overrides.get("app-a").unwrap();
    assert_eq!(override_access.local, PaprLocalAccess::Read);
    assert!(!override_access.network);
}
