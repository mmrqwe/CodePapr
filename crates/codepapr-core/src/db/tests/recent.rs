use super::*;

#[test]
fn merge_recent_workspace_adds_new_entry_at_front() {
    let input = Some(
        r#"{"lang":"zh-CN","recentWorkspaces":[
                {"path":"/old/a","name":"a","lastOpenedAt":1,"pinned":false}
            ]}"#,
    );
    let merged = merge_recent_workspace(input, "/new/b").expect("merge should succeed");
    let value: serde_json::Value = serde_json::from_str(&merged).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");

    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0]["path"], "/new/b");
    assert_eq!(recent[0]["name"], "b");
    assert_eq!(recent[0]["pinned"], false);
    assert_eq!(recent[1]["path"], "/old/a");
    // 其他字段原样保留
    assert_eq!(value["lang"], "zh-CN");
}

#[test]
fn merge_recent_workspace_moves_existing_entry_to_front_and_keeps_pinned() {
    let input = Some(
        r#"{"recentWorkspaces":[
                {"path":"/first","name":"first","lastOpenedAt":100,"pinned":false},
                {"path":"/target","name":"target","lastOpenedAt":50,"pinned":true}
            ]}"#,
    );
    let merged = merge_recent_workspace(input, "/target").expect("merge should succeed");
    let value: serde_json::Value = serde_json::from_str(&merged).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");

    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0]["path"], "/target");
    assert_eq!(recent[0]["pinned"], true, "pinned 必须保留");
    assert!(recent[0]["lastOpenedAt"].as_i64().unwrap() > 100);
    assert_eq!(recent[1]["path"], "/first");
}

#[test]
fn merge_recent_workspace_dedupes_case_insensitively_on_macos_windows() {
    if !recent_paths_equivalent("/Users/EXAMPLE/x", "/Users/example/x") {
        // Linux：大小写敏感，跳过大小写去重断言
        return;
    }
    let input = Some(
        r#"{"recentWorkspaces":[
                {"path":"/Users/example/x","name":"x","lastOpenedAt":10,"pinned":false}
            ]}"#,
    );
    let merged = merge_recent_workspace(input, "/Users/EXAMPLE/x").expect("merge should succeed");
    let value: serde_json::Value = serde_json::from_str(&merged).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");

    assert_eq!(recent.len(), 1, "大小写不同的同一目录应去重");
    assert_eq!(recent[0]["path"], "/Users/EXAMPLE/x");
}

#[test]
fn merge_recent_workspace_truncates_to_ten_entries() {
    let mut entries = Vec::new();
    for i in 0..12 {
        entries.push(format!(
            r#"{{"path":"/p{i}","name":"p{i}","lastOpenedAt":{i},"pinned":false}}"#
        ));
    }
    let input = Some(format!(r#"{{"recentWorkspaces":[{}]}}"#, entries.join(",")));
    let merged = merge_recent_workspace(input.as_deref(), "/new").expect("merge should succeed");
    let value: serde_json::Value = serde_json::from_str(&merged).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");

    assert_eq!(recent.len(), 10);
    assert_eq!(recent[0]["path"], "/new");
    assert_eq!(recent[9]["path"], "/p8");
}

#[test]
fn merge_recent_workspace_handles_missing_or_corrupt_settings() {
    // 完全无 settings 行：从空对象起步
    let merged = merge_recent_workspace(None, "/fresh").expect("merge should succeed");
    let value: serde_json::Value = serde_json::from_str(&merged).expect("valid json");
    assert_eq!(value["recentWorkspaces"][0]["path"], "/fresh");

    let old = r#"{"lang":"en","recentWorkspaces":null}"#;
    let merged = merge_recent_workspace(Some(old), "/fresh").unwrap();
    let value: serde_json::Value = serde_json::from_str(&merged).unwrap();
    assert_eq!(value["recentWorkspaces"][0]["path"], "/fresh");
    assert_eq!(value["lang"], "en");
    assert!(merge_recent_workspace(Some(r#"{"recentWorkspaces":{}}"#), "/fresh").is_err());

    // 非对象 JSON：报错而不是静默覆盖
    assert!(merge_recent_workspace(Some("42"), "/fresh").is_err());
    // 非 JSON：报错
    assert!(merge_recent_workspace(Some("{{{"), "/fresh").is_err());
}

#[test]
fn note_recent_workspace_impl_persists_entry_immediately() {
    let workspace = TestWorkspace::new("recent-workspace-note");
    let db_path = workspace.file_path("codepapr-test.sqlite");

    note_recent_workspace_impl(&db_path, "/project/alpha").expect("first note should succeed");
    note_recent_workspace_impl(&db_path, "/project/beta").expect("second note should succeed");

    let conn = Connection::open(&db_path).expect("should open temp app db");
    let stored: String = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![APP_SETTINGS_KEY],
            |row| row.get(0),
        )
        .expect("should persist settings row");
    let value: serde_json::Value = serde_json::from_str(&stored).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");

    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0]["path"], "/project/beta", "最新打开的应排在最前");
    assert_eq!(recent[0]["name"], "beta");
    assert_eq!(recent[1]["path"], "/project/alpha");
}

#[test]
fn note_recent_workspace_impl_rejects_empty_path() {
    let workspace = TestWorkspace::new("recent-workspace-empty");
    let db_path = workspace.file_path("codepapr-test.sqlite");
    assert!(note_recent_workspace_impl(&db_path, "   ").is_err());
}

#[test]
fn set_recent_workspaces_replaces_list_and_preserves_other_fields() {
    let workspace = TestWorkspace::new("set-recent-workspaces");
    let db_path = workspace.file_path("codepapr-test.sqlite");

    // 先写入一条 settings 行（含其他字段），再整体替换 recentWorkspaces
    let base = r#"{"lang":"zh-CN","recentWorkspaces":[
            {"path":"/old","name":"old","lastOpenedAt":1,"pinned":false}
        ]}"#;
    note_recent_workspace_impl(&db_path, "/seed").expect("seed note should succeed");
    // 重新构造已知基线
    let conn0 = Connection::open(&db_path).expect("open temp db");
    conn0
        .execute(
            "INSERT INTO settings (key, value, data_type, updated_at)
             VALUES (?1, ?2, 'json', ?3)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value,
               data_type = excluded.data_type, updated_at = excluded.updated_at",
            params![APP_SETTINGS_KEY, base, unix_millis().unwrap()],
        )
        .expect("seed settings");

    let list = r#"[
            {"path":"/b","name":"b","lastOpenedAt":200,"pinned":true},
            {"path":"/a","name":"a","lastOpenedAt":100,"pinned":false}
        ]"#;
    set_recent_workspaces_impl(&db_path, list).expect("set should succeed");

    let conn = Connection::open(&db_path).expect("open temp db");
    let stored: String = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![APP_SETTINGS_KEY],
            |row| row.get(0),
        )
        .expect("read settings");
    let value: serde_json::Value = serde_json::from_str(&stored).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");
    assert_eq!(recent.len(), 2);
    assert_eq!(recent[0]["path"], "/b");
    assert_eq!(recent[0]["pinned"], true);
    assert_eq!(recent[0]["lastOpenedAt"], 200);
    assert_eq!(recent[1]["path"], "/a");
    // 其他字段原样保留
    assert_eq!(value["lang"], "zh-CN");
}

#[test]
fn set_recent_workspaces_normalizes_and_caps_list() {
    let workspace = TestWorkspace::new("set-recent-workspaces-cap");
    let db_path = workspace.file_path("codepapr-test.sqlite");
    note_recent_workspace_impl(&db_path, "/seed").expect("seed");

    // 12 条 + 1 条畸形（无 path）+ 1 条空 path
    let mut entries = Vec::new();
    for i in 0..12 {
        entries.push(format!(
            r#"{{"path":"/p{i}","name":"","lastOpenedAt":{i},"pinned":false}}"#
        ));
    }
    entries.push(r#"{"lastOpenedAt":1,"pinned":false}"#.to_string());
    entries.push(r#"{"path":"   ","lastOpenedAt":1,"pinned":false}"#.to_string());
    let list = format!("[{}]", entries.join(","));

    set_recent_workspaces_impl(&db_path, &list).expect("set should succeed");

    let conn = Connection::open(&db_path).expect("open temp db");
    let stored: String = conn
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            params![APP_SETTINGS_KEY],
            |row| row.get(0),
        )
        .expect("read settings");
    let value: serde_json::Value = serde_json::from_str(&stored).expect("valid json");
    let recent = value["recentWorkspaces"].as_array().expect("array");
    assert_eq!(recent.len(), 10, "上限 10 条");
    assert_eq!(recent[0]["path"], "/p0");
    // 空 name 回退为路径末段
    assert_eq!(recent[0]["name"], "p0");
}

#[test]
fn set_recent_workspaces_rejects_invalid_input() {
    let workspace = TestWorkspace::new("set-recent-workspaces-invalid");
    let db_path = workspace.file_path("codepapr-test.sqlite");

    assert!(
        set_recent_workspaces_impl(&db_path, "{}").is_err(),
        "非数组应报错"
    );
    assert!(
        set_recent_workspaces_impl(&db_path, "{{{").is_err(),
        "非法 JSON 应报错"
    );
}
