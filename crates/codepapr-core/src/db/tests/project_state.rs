use super::*;

#[test]
fn should_compact_project_state_when_snapshot_shrinks() {
    assert!(should_compact_project_state(Some(200_000), 80_000));
    assert!(should_compact_project_state(Some(90_000), 20_000));
    assert!(!should_compact_project_state(Some(90_000), 80_000));
    assert!(!should_compact_project_state(None, 20_000));
}

#[test]
fn load_project_state_migrates_legacy_json_into_workspace_sqlite() {
    let workspace = TestWorkspace::new("project-state-migrate");
    let project_dir = workspace.file_path(".CodePapr");
    fs::create_dir_all(&project_dir).expect("should create project dir");

    let legacy_state_json = r#"{
    "version": 1,
    "sessions": [
        {
            "id": "session-1",
            "name": "恢复会话",
            "provider": "deepseek",
            "model": "deepseek-v4-pro",
            "createdAt": 1
        }
    ],
    "activeSessionId": "session-1",
    "sessionMessages": {
        "session-1": [
            {
                "id": "message-1",
                "role": "user",
                "content": "旧历史",
                "timestamp": 1
            }
        ]
    },
    "cumulativeStats": {
        "totalCacheRead": 0,
        "totalCacheCreation": 0,
        "totalInput": 0,
        "totalOutput": 0,
        "rounds": 0
    },
    "projectDiagnosticsReport": null,
    "updatedAt": 1
}"#;

    fs::write(workspace.file_path(LEGACY_STATE_FILE), legacy_state_json)
        .expect("should write legacy state file");
    fs::write(workspace.file_path(LEGACY_PROJECT_FILE), b"{}")
        .expect("should write legacy project file");

    let result =
        load_project_state(workspace.workspace_arg()).expect("load should migrate legacy state");

    assert_eq!(result.state_json.as_deref(), Some(legacy_state_json));
    assert!(!workspace.file_path(LEGACY_STATE_FILE).exists());
    assert!(!workspace.file_path(LEGACY_PROJECT_FILE).exists());
    assert!(workspace.file_path(".CodePapr/project.sqlite").exists());

    let conn = Connection::open(workspace.file_path(".CodePapr/project.sqlite"))
        .expect("should open migrated project db");
    let stored: String = conn
        .query_row(
            "SELECT value FROM project_state WHERE key = ?1",
            params![PROJECT_STATE_KEY],
            |row| row.get(0),
        )
        .expect("should persist migrated state");
    assert_eq!(stored, legacy_state_json);
}

#[test]
fn save_project_state_persists_to_workspace_sqlite_and_cleans_legacy_files() {
    let workspace = TestWorkspace::new("project-state-save");
    let project_dir = workspace.file_path(".CodePapr");
    fs::create_dir_all(&project_dir).expect("should create project dir");
    fs::write(workspace.file_path(LEGACY_STATE_FILE), b"{}")
        .expect("should write legacy state placeholder");
    fs::write(workspace.file_path(LEGACY_PROJECT_FILE), b"{}")
        .expect("should write legacy project placeholder");

    let state_json = r#"{
    "version": 1,
    "sessions": [],
    "activeSessionId": null,
    "sessionMessages": {},
    "cumulativeStats": {
        "totalCacheRead": 0,
        "totalCacheCreation": 0,
        "totalInput": 0,
        "totalOutput": 0,
        "rounds": 0
    },
    "projectDiagnosticsReport": null,
    "updatedAt": 1
}"#;

    let saved = save_project_state(
        workspace.workspace_arg(),
        state_json.to_string(),
        Some(false),
    )
    .expect("save should persist project state");
    assert_eq!(saved.state_json.as_deref(), Some(state_json));

    let loaded =
        load_project_state(workspace.workspace_arg()).expect("load should read sqlite state");
    assert_eq!(loaded.state_json.as_deref(), Some(state_json));
    assert!(!workspace.file_path(LEGACY_STATE_FILE).exists());
    assert!(!workspace.file_path(LEGACY_PROJECT_FILE).exists());
    assert!(workspace.file_path(".CodePapr/project.sqlite").exists());
}

#[test]
fn large_project_snapshot_round_trips_and_invalid_updates_preserve_it() {
    let workspace = TestWorkspace::new("large-project-state");
    let json = format!(
        r#"{{"sessionMessages":{{"s":[{{"content":"{}末尾"}}]}}}}"#,
        "记录".repeat(3_500_000)
    );
    assert!(json.len() > 20_000_000);
    save_project_state(workspace.workspace_arg(), json.clone(), Some(false)).unwrap();
    for invalid in ["[1]", "{"] {
        assert!(save_project_state(workspace.workspace_arg(), invalid.to_owned(), None).is_err());
    }
    let loaded = load_project_state(workspace.workspace_arg()).unwrap();
    assert!(loaded.state_json.as_deref() == Some(json.as_str()));
}

#[test]
fn save_project_state_with_purge_removes_deleted_marker_from_db_and_wal() {
    let workspace = TestWorkspace::new("project-state-purge");
    let deleted_marker = "DELETE-ME-MARKER-2c3d3a6f-2e94-4e1f-9a96-4f7cdf40a6b2";
    let first_state_json = format!(
            "{{\n  \"version\": 1,\n  \"sessions\": [{{\n    \"id\": \"session-1\",\n    \"name\": \"恢复会话\",\n    \"provider\": \"deepseek\",\n    \"model\": \"deepseek-v4-pro\",\n    \"createdAt\": 1\n  }}],\n  \"activeSessionId\": \"session-1\",\n  \"sessionMessages\": {{\n    \"session-1\": [{{\n      \"id\": \"message-1\",\n      \"role\": \"user\",\n      \"content\": \"{deleted_marker}\",\n      \"timestamp\": 1\n    }}]\n  }},\n  \"cumulativeStats\": {{\n    \"totalCacheRead\": 0,\n    \"totalCacheCreation\": 0,\n    \"totalInput\": 0,\n    \"totalOutput\": 0,\n    \"rounds\": 0\n  }},\n  \"projectDiagnosticsReport\": null,\n  \"updatedAt\": 1\n}}"
        );
    let second_state_json = "{\n  \"version\": 1,\n  \"sessions\": [],\n  \"activeSessionId\": null,\n  \"sessionMessages\": {},\n  \"cumulativeStats\": {\n    \"totalCacheRead\": 0,\n    \"totalCacheCreation\": 0,\n    \"totalInput\": 0,\n    \"totalOutput\": 0,\n    \"rounds\": 0\n  },\n  \"projectDiagnosticsReport\": null,\n  \"updatedAt\": 2\n}";

    save_project_state(
        workspace.workspace_arg(),
        first_state_json.clone(),
        Some(false),
    )
    .expect("first save should succeed");

    let db_path = workspace.file_path(".CodePapr/project.sqlite");
    let wal_path = workspace.file_path(".CodePapr/project.sqlite-wal");
    let marker_bytes = deleted_marker.as_bytes();

    let db_before = fs::read(&db_path).expect("should read project db before purge");
    let wal_before = fs::read(&wal_path).unwrap_or_default();
    assert!(
        db_before
            .windows(marker_bytes.len())
            .any(|window| window == marker_bytes)
            || wal_before
                .windows(marker_bytes.len())
                .any(|window| window == marker_bytes)
    );

    save_project_state(
        workspace.workspace_arg(),
        second_state_json.to_string(),
        Some(true),
    )
    .expect("purge save should succeed");

    let db_after = fs::read(&db_path).expect("should read project db after purge");
    let wal_after = fs::read(&wal_path).unwrap_or_default();

    assert!(!db_after
        .windows(marker_bytes.len())
        .any(|window| window == marker_bytes));
    assert!(!wal_after
        .windows(marker_bytes.len())
        .any(|window| window == marker_bytes));
}
