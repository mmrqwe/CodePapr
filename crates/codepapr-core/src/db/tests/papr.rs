use super::*;

#[test]
fn papr_storage_crud_roundtrip() {
    let workspace = TestWorkspace::new("papr-storage-crud");
    let ws = workspace.workspace_arg();
    let app_id = "test-app-storage";

    assert!(papr_storage_get(&ws, app_id, "key1").unwrap().is_none());

    papr_storage_set(&ws, app_id, "key1", "value1").unwrap();
    assert_eq!(
        papr_storage_get(&ws, app_id, "key1").unwrap().as_deref(),
        Some("value1")
    );

    // 数据落在 app 自己的 db.sqlite，而不是 project.sqlite
    assert!(workspace
        .file_path(".CodePapr/apps/test-app-storage/db.sqlite")
        .exists());

    papr_storage_set(&ws, app_id, "key1", "updated").unwrap();
    assert_eq!(
        papr_storage_get(&ws, app_id, "key1").unwrap().as_deref(),
        Some("updated")
    );

    papr_storage_set(&ws, app_id, "key2", "v2").unwrap();
    let keys = papr_storage_keys(&ws, app_id).unwrap();
    assert!(keys.contains(&"key1".to_string()));
    assert!(keys.contains(&"key2".to_string()));

    papr_storage_delete(&ws, app_id, "key1").unwrap();
    assert!(papr_storage_get(&ws, app_id, "key1").unwrap().is_none());
    assert_eq!(
        papr_storage_get(&ws, app_id, "key2").unwrap().as_deref(),
        Some("v2")
    );
}

struct RestoreTestHome(Option<std::ffi::OsString>);

impl RestoreTestHome {
    fn replace(path: &std::path::Path) -> Self {
        let previous = std::env::var_os("CODEPAPR_TEST_HOME");
        std::env::set_var("CODEPAPR_TEST_HOME", path);
        Self(previous)
    }
}

impl Drop for RestoreTestHome {
    fn drop(&mut self) {
        if let Some(previous) = &self.0 {
            std::env::set_var("CODEPAPR_TEST_HOME", previous);
        } else {
            std::env::remove_var("CODEPAPR_TEST_HOME");
        }
    }
}

#[test]
fn papr_storage_global_plugin_ignores_workspace_stub_without_manifest() {
    let _guard = crate::shared::TEST_HOME_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let fake_home = TestWorkspace::new("papr-global-home");
    let _restore = RestoreTestHome::replace(&fake_home.path);

    let global_app = fake_home.path.join(".codepapr/apps/cursor-canvas");
    fs::create_dir_all(&global_app).unwrap();
    fs::write(
        global_app.join("manifest.json"),
        r#"{"spec":"papr/0.1","name":"看板","kind":"plugin"}"#,
    )
    .unwrap();
    fs::write(global_app.join("index.html"), "<html></html>").unwrap();

    let workspace = TestWorkspace::new("papr-kanban-stub");
    let ws = workspace.workspace_arg();
    let stub = workspace.file_path(".CodePapr/apps/cursor-canvas");
    fs::create_dir_all(&stub).unwrap();
    fs::write(stub.join("db.sqlite"), b"").unwrap();

    let resolved = resolve_app_dir(&ws, "cursor-canvas").unwrap();
    assert_eq!(
        resolved.canonicalize().unwrap(),
        global_app.canonicalize().unwrap()
    );

    papr_storage_set(&ws, "cursor-canvas", "board:history", r#"[{"title":"ok"}]"#).unwrap();
    assert!(global_app.join("db.sqlite").exists());
    assert_eq!(
        papr_storage_get(&ws, "cursor-canvas", "board:history")
            .unwrap()
            .as_deref(),
        Some(r#"[{"title":"ok"}]"#)
    );
    // leftover stub must not receive the write
    let stub_len = fs::metadata(stub.join("db.sqlite")).unwrap().len();
    assert_eq!(stub_len, 0);
}

#[test]
fn papr_storage_unavailable_workspace_does_not_modify_a_global_copy() {
    let _guard = crate::shared::TEST_HOME_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let home = TestWorkspace::new("app-scope");
    let _restore = RestoreTestHome::replace(&home.path);
    let id = "test-app";
    let global = global_apps_dir().unwrap().join(id);
    fs::create_dir_all(&global).unwrap();
    fs::write(global.join("manifest.json"), "{}").unwrap();
    papr_storage_set("__global__", id, "key", "original").unwrap();

    let project = TestWorkspace::new("app-project");
    let invalid = project.file_path("ordinary-file");
    fs::write(&invalid, "not a directory").unwrap();
    let missing = project.file_path("missing");
    for path in [missing, invalid] {
        let workspace = path.to_string_lossy();
        let write = papr_storage_set(&workspace, id, "key", "wrong-project");
        assert_eq!(
            papr_storage_get("", id, "key").unwrap().as_deref(),
            Some("original")
        );
        assert!(write.is_err());
        assert!(resolve_app_dir(&workspace, id).is_err());
        assert!(papr_storage_delete(&workspace, id, "key").is_err());
    }

    // A valid workspace without a local installation still uses the global app.
    let workspace = project.workspace_arg();
    papr_storage_set(&workspace, id, "key", "valid-project").unwrap();
    assert_eq!(
        papr_storage_get("__global__", id, "key")
            .unwrap()
            .as_deref(),
        Some("valid-project")
    );

    // A malformed local manifest is different from no local manifest.
    fs::create_dir_all(project.file_path(".CodePapr/apps/test-app/manifest.json")).unwrap();
    assert!(papr_storage_set(&workspace, id, "key", "invalid-manifest").is_err());
    assert_eq!(
        papr_storage_get("", id, "key").unwrap().as_deref(),
        Some("valid-project")
    );
}

#[test]
fn papr_storage_workspace_manifest_wins_over_global() {
    let _guard = crate::shared::TEST_HOME_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let fake_home = TestWorkspace::new("papr-ws-wins-home");
    let _restore = RestoreTestHome::replace(&fake_home.path);

    let global_app = fake_home.path.join(".codepapr/apps/local-tool");
    fs::create_dir_all(&global_app).unwrap();
    fs::write(
        global_app.join("manifest.json"),
        r#"{"spec":"papr/0.1","name":"Global"}"#,
    )
    .unwrap();

    let workspace = TestWorkspace::new("papr-ws-install");
    let ws = workspace.workspace_arg();
    let app_dir = workspace.file_path(".CodePapr/apps/local-tool");
    fs::create_dir_all(&app_dir).unwrap();
    fs::write(
        app_dir.join("manifest.json"),
        r#"{"spec":"papr/0.1","name":"Local"}"#,
    )
    .unwrap();

    papr_storage_set(&ws, "local-tool", "k", "workspace").unwrap();
    assert!(workspace
        .file_path(".CodePapr/apps/local-tool/db.sqlite")
        .exists());
    assert!(!global_app.join("db.sqlite").exists());
    assert_eq!(
        papr_storage_get(&ws, "local-tool", "k").unwrap().as_deref(),
        Some("workspace")
    );
}

#[test]
fn papr_inbox_global_plugin_stamps_distinct_workspace_ids() {
    let _guard = crate::shared::TEST_HOME_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let fake_home = TestWorkspace::new("papr-inbox-home");
    let _restore = RestoreTestHome::replace(&fake_home.path);

    let global_app = fake_home.path.join(".codepapr/apps/cursor-canvas");
    fs::create_dir_all(&global_app).unwrap();
    fs::write(
        global_app.join("manifest.json"),
        r#"{"spec":"papr/0.1","name":"看板","kind":"plugin"}"#,
    )
    .unwrap();

    let ws_a = TestWorkspace::new("papr-inbox-a");
    let ws_b = TestWorkspace::new("papr-inbox-b");
    papr_inbox_append(
        &ws_a.workspace_arg(),
        "cursor-canvas",
        "board",
        r#"{"title":"A"}"#,
        None,
    )
    .unwrap();
    papr_inbox_append(
        &ws_b.workspace_arg(),
        "cursor-canvas",
        "board",
        r#"{"title":"B"}"#,
        None,
    )
    .unwrap();

    let raw = papr_storage_get(&ws_a.workspace_arg(), "cursor-canvas", "inbox:board")
        .unwrap()
        .expect("shared inbox");
    let events: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
    assert_eq!(events.len(), 2);
    let id_a = events[0]["workspaceId"].as_str().unwrap();
    let id_b = events[1]["workspaceId"].as_str().unwrap();
    assert_ne!(id_a, id_b);
    let expected_a = ws_a.workspace_arg();
    let expected_b = ws_b.workspace_arg();
    assert_eq!(id_a, expected_a.trim().trim_end_matches(['/', '\\']));
    assert_eq!(id_b, expected_b.trim().trim_end_matches(['/', '\\']));
    assert_eq!(events[0]["payload"]["title"], "A");
    assert_eq!(events[1]["payload"]["title"], "B");
    assert!(global_app.join("db.sqlite").exists());
}

#[test]
fn papr_storage_app_isolation() {
    let workspace = TestWorkspace::new("papr-storage-isolation");
    let ws = workspace.workspace_arg();

    papr_storage_set(&ws, "app-a", "shared", "data-a").unwrap();
    papr_storage_set(&ws, "app-b", "shared", "data-b").unwrap();

    assert_eq!(
        papr_storage_get(&ws, "app-a", "shared").unwrap().as_deref(),
        Some("data-a")
    );
    assert_eq!(
        papr_storage_get(&ws, "app-b", "shared").unwrap().as_deref(),
        Some("data-b")
    );

    // 每个 app 一个独立 db 文件
    assert!(workspace
        .file_path(".CodePapr/apps/app-a/db.sqlite")
        .exists());
    assert!(workspace
        .file_path(".CodePapr/apps/app-b/db.sqlite")
        .exists());
}

#[test]
fn papr_storage_rejects_path_shaped_app_ids() {
    let workspace = TestWorkspace::new("papr-storage-badid");
    let ws = workspace.workspace_arg();
    assert!(papr_storage_set(&ws, "../evil", "k", "v").is_err());
    assert!(papr_storage_set(&ws, "a/b", "k", "v").is_err());
    assert!(papr_storage_get(&ws, "..", "k").is_err());
}

#[test]
fn papr_inbox_append_assigns_monotonic_seq() {
    let workspace = TestWorkspace::new("papr-inbox-seq");
    let ws = workspace.workspace_arg();
    let app_id = "inbox-app";

    let (seq1, ts1) = papr_inbox_append(&ws, app_id, "cards", r#"{"op":"add"}"#, None).unwrap();
    let (seq2, ts2) = papr_inbox_append(&ws, app_id, "cards", r#"{"op":"move"}"#, None).unwrap();
    assert_eq!(seq1, 1);
    assert_eq!(seq2, 2);
    assert!(ts2 >= ts1);

    // 不同频道独立计数
    let (other_seq, _) = papr_inbox_append(&ws, app_id, "log", r#"{"level":"ok"}"#, None).unwrap();
    assert_eq!(other_seq, 1);

    // 落库格式：inbox:<channel> → [{seq, ts, payload, workspaceId}]
    let raw = papr_storage_get(&ws, app_id, "inbox:cards")
        .unwrap()
        .expect("inbox key should exist");
    let events: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
    assert_eq!(events.len(), 2);
    assert_eq!(events[0]["seq"], 1);
    assert_eq!(events[0]["payload"]["op"], "add");
    assert_eq!(events[1]["seq"], 2);
    assert_eq!(events[1]["payload"]["op"], "move");
    let ws_id = events[0]["workspaceId"].as_str().unwrap_or("");
    let expected_id = ws.trim().trim_end_matches(['/', '\\']);
    assert_eq!(
        ws_id, expected_id,
        "inbox workspaceId must match the open workspace path"
    );
    assert_eq!(events[1]["workspaceId"], ws_id);
}

#[test]
fn papr_inbox_append_trims_to_cap_keeping_newest() {
    let workspace = TestWorkspace::new("papr-inbox-cap");
    let ws = workspace.workspace_arg();
    let app_id = "inbox-cap";

    for index in 1..=5 {
        papr_inbox_append(&ws, app_id, "feed", &format!(r#"{{"n":{index}}}"#), Some(3)).unwrap();
    }

    let raw = papr_storage_get(&ws, app_id, "inbox:feed")
        .unwrap()
        .expect("inbox key should exist");
    let events: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
    assert_eq!(events.len(), 3);
    // 保留最新 3 条（n=3,4,5），最旧两条被裁掉，seq 不回绕
    let ns: Vec<i64> = events
        .iter()
        .map(|event| event["payload"]["n"].as_i64().unwrap())
        .collect();
    assert_eq!(ns, vec![3, 4, 5]);
    assert_eq!(events[2]["seq"], 5);
}

#[test]
fn papr_inbox_append_self_heals_corrupt_value() {
    let workspace = TestWorkspace::new("papr-inbox-heal");
    let ws = workspace.workspace_arg();
    let app_id = "inbox-heal";

    // 预置坏数据：非数组 JSON
    papr_storage_set(&ws, app_id, "inbox:cards", r#"{"broken":true}"#).unwrap();
    let (seq, _) = papr_inbox_append(&ws, app_id, "cards", r#"{"ok":1}"#, None).unwrap();
    assert_eq!(seq, 1);

    let raw = papr_storage_get(&ws, app_id, "inbox:cards")
        .unwrap()
        .unwrap();
    let events: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
    assert_eq!(events.len(), 1);
    assert_eq!(events[0]["payload"]["ok"], 1);
}

#[test]
fn papr_inbox_append_rejects_bad_channel_or_payload() {
    let workspace = TestWorkspace::new("papr-inbox-bad");
    let ws = workspace.workspace_arg();
    let app_id = "inbox-bad";

    assert!(papr_inbox_append(&ws, app_id, "", r#"{}"#, None).is_err());
    assert!(papr_inbox_append(&ws, app_id, &"x".repeat(65), r#"{}"#, None).is_err());
    assert!(papr_inbox_append(&ws, app_id, "cards", "not json", None).is_err());
}

#[test]
fn papr_inbox_busy_app_does_not_block_another_app() {
    use std::{sync::mpsc, time::Duration};
    let workspace = TestWorkspace::new("inbox-busy");
    let ws = workspace.workspace_arg();
    let (blocked, _) = open_papr_app_db(&ws, "busy").unwrap();
    open_papr_app_db(&ws, "other").unwrap();
    blocked.execute_batch("BEGIN IMMEDIATE").unwrap();
    std::thread::scope(|scope| {
        let (started, ready) = mpsc::channel();
        let first_ws = ws.clone();
        let first = scope.spawn(move || {
            started.send(()).unwrap();
            papr_inbox_append(&first_ws, "busy", "feed", "1", None)
        });
        ready.recv().unwrap();
        // Allow the first appender to reach its SQLite writer lock.
        std::thread::sleep(Duration::from_millis(100));
        let (send, recv) = mpsc::channel();
        let other_ws = ws.clone();
        scope.spawn(move || {
            let _ = send.send(papr_inbox_append(&other_ws, "other", "feed", "2", None));
        });
        let second = recv.recv_timeout(Duration::from_secs(2));
        blocked.execute_batch("ROLLBACK").unwrap();
        assert_eq!(first.join().unwrap().unwrap().0, 1);
        assert_eq!(
            second.expect("independent database was blocked").unwrap().0,
            1
        );
    });
}

#[test]
fn papr_inbox_append_concurrent_threads_lose_no_events() {
    let workspace = TestWorkspace::new("papr-inbox-race");
    let ws = workspace.workspace_arg();
    let app_id = "inbox-race";

    // 8 线程 × 25 条并发追加：IMMEDIATE 事务下不得丢事件、seq 不得重复
    let threads: Vec<std::thread::JoinHandle<Vec<u64>>> = (0..8)
        .map(|thread_index| {
            let ws = ws.clone();
            std::thread::spawn(move || {
                (0..25)
                    .map(|event_index| {
                        let payload = format!(r#"{{"t":{thread_index},"e":{event_index}}}"#);
                        let (seq, _) = papr_inbox_append(&ws, app_id, "race", &payload, Some(1000))
                            .expect("concurrent append should succeed");
                        seq
                    })
                    .collect()
            })
        })
        .collect();

    let mut all_seqs: Vec<u64> = threads
        .into_iter()
        .flat_map(|handle| handle.join().expect("thread should not panic"))
        .collect();
    assert_eq!(all_seqs.len(), 200);
    all_seqs.sort_unstable();
    all_seqs.dedup();
    assert_eq!(all_seqs.len(), 200, "seqs must be unique under concurrency");
    assert_eq!(*all_seqs.last().unwrap(), 200);

    let raw = papr_storage_get(&ws, app_id, "inbox:race")
        .unwrap()
        .unwrap();
    let events: Vec<serde_json::Value> = serde_json::from_str(&raw).unwrap();
    assert_eq!(events.len(), 200, "no event may be lost");
}

#[test]
fn papr_storage_v4_migration_moves_rows_into_per_app_files() {
    let workspace = TestWorkspace::new("papr-storage-migrate");
    let ws = workspace.workspace_arg();

    // 模拟旧库：project.sqlite 里有 app_storage 表（v3 schema），两个 app 有数据，
    // 其中一个 app 目录已不存在（孤儿数据应被丢弃）。
    {
        let (conn, ..) = open_project_db(&ws).unwrap();
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS app_storage (
                   app_id TEXT NOT NULL,
                   key TEXT NOT NULL,
                   value TEXT NOT NULL,
                   updated_at INTEGER NOT NULL,
                   PRIMARY KEY (app_id, key)
                 );
                 INSERT INTO app_storage (app_id, key, value, updated_at) VALUES
                   ('live-app', 'k1', 'v1', 100),
                   ('live-app', 'k2', 'v2', 200),
                   ('gone-app', 'k', 'orphan', 300);",
        )
        .unwrap();
        conn.pragma_update(None, "user_version", 3_i64).unwrap();
    }
    std::fs::create_dir_all(workspace.file_path(".CodePapr/apps/live-app")).unwrap();

    // 重新打开触发 v4 迁移，随后推进到当前版本。
    {
        let (conn, ..) = open_project_db(&ws).unwrap();
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, PROJECT_SCHEMA_VERSION);
        let table_gone: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_storage')",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
        assert!(!table_gone, "app_storage 表应在迁移后被删除");
    }

    assert_eq!(
        papr_storage_get(&ws, "live-app", "k1").unwrap().as_deref(),
        Some("v1")
    );
    assert_eq!(
        papr_storage_get(&ws, "live-app", "k2").unwrap().as_deref(),
        Some("v2")
    );
    // 孤儿 app 的数据被丢弃，且不会为它创建目录
    assert!(!workspace.file_path(".CodePapr/apps/gone-app").exists());
}
