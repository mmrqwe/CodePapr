use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::{Connection, ErrorCode, OpenFlags};

pub(super) fn has_column(conn: &Connection, table: &str, column: &str) -> Result<bool, String> {
    conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info(?1) WHERE name = ?2 COLLATE NOCASE)",
        [table, column],
        |row| row.get(0),
    )
    .map_err(|err| format!("检查 {table}.{column} 失败: {err}"))
}

pub(super) fn project_version(conn: &Connection) -> Result<i64, String> {
    let actual: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|err| format!("读取项目数据库版本失败: {err}"))?;
    let supported = super::PROJECT_SCHEMA_VERSION;
    if actual > supported {
        return Err(format!(
            "project-schema-too-new: 项目数据库版本 {actual} 高于当前支持的版本 {supported}，请升级 CodePapr 后再打开此项目"
        ));
    }
    Ok(actual)
}

/// Inspect an existing project for `doctor`, without creating the database,
/// migrating it, or running normal startup maintenance.
pub fn inspect_project_schema(workspace: &Path) -> Result<Option<i64>, String> {
    let path = super::project_paths::checked_db_path(workspace, false)?;
    match std::fs::symlink_metadata(&path) {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(err) => return Err(format!("无法访问项目数据库: {err}")),
        Ok(meta) if !meta.is_file() => return Err("项目数据库不是普通文件".into()),
        _ => {}
    }
    let inspect = |path: &Path, flags| {
        let conn = Connection::open_with_flags(path, flags)
            .map_err(|err| format!("无法只读打开项目数据库: {err}"))?;
        project_version(&conn).map(Some)
    };
    // Even mode=ro can create SQLite's WAL and shared memory files. Immutable
    // mode avoids this for a closed database, but ignores committed WAL pages.
    let sidecar = |ext| {
        path.with_extension(ext)
            .try_exists()
            .map_err(|err| format!("无法检查项目数据库日志: {err}"))
    };
    let read_only = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW;
    if !sidecar("sqlite-wal")? {
        if sidecar("sqlite-journal")? {
            return Err("项目数据库有未清理的事务日志，请在事务结束后重试诊断".into());
        }
        let absolute = std::path::absolute(&path).map_err(|err| err.to_string())?;
        let mut url = url::Url::from_file_path(dunce::simplified(&absolute))
            .map_err(|_| "无法解析项目数据库路径")?;
        url.set_query(Some("immutable=1"));
        let version = inspect(
            Path::new(url.as_str()),
            read_only | OpenFlags::SQLITE_OPEN_URI,
        );
        if !sidecar("sqlite-wal")? {
            return version;
        }
    }
    if !sidecar("sqlite-shm")? {
        return Err("项目数据库日志缺少共享索引，请在项目关闭后重试诊断".into());
    }
    inspect(&path, read_only)
}

/// Two fresh connections can both obtain read locks before switching to WAL.
/// SQLite may reject the upgrade immediately, bypassing the busy handler.
/// Retry that pragma only, never a partially applied schema or data migration.
pub(super) fn enable_wal(conn: &Connection) -> Result<(), String> {
    let timeout = Duration::from_secs(5);
    conn.busy_timeout(timeout)
        .map_err(|err| format!("设置 SQLite 超时失败: {err}"))?;
    let deadline = Instant::now() + timeout;
    loop {
        match conn.execute_batch("PRAGMA journal_mode = WAL;") {
            Ok(()) => return Ok(()),
            Err(err)
                if matches!(
                    err.sqlite_error_code(),
                    Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
                ) && Instant::now() < deadline =>
            {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(err) => return Err(format!("启用 SQLite WAL 失败: {err}")),
        }
    }
}

#[cfg(test)]
mod tests {
    use crate::db::{open_app_db_at, open_papr_app_db_at, open_project_db, PROJECT_SCHEMA_VERSION};
    use crate::test_helpers::TestWorkspace;
    use std::sync::Barrier;

    #[test]
    fn schema_diagnostic_leaves_closed_databases_untouched_and_reads_committed_wal() {
        use super::inspect_project_schema;
        use rusqlite::Connection;

        let ws = TestWorkspace::new("schema probe # %");
        let dir = ws.file_path(".CodePapr");
        let path = dir.join("project.sqlite");
        assert_eq!(inspect_project_schema(&ws.path).unwrap(), None);
        assert!(!dir.exists());
        std::fs::create_dir(&dir).unwrap();
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA user_version=7;")
            .unwrap();
        drop(conn);
        let original = std::fs::read(&path).unwrap();
        assert_eq!(inspect_project_schema(&ws.path).unwrap(), Some(7));
        assert_eq!(std::fs::read(&path).unwrap(), original);
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 1);

        let writer = Connection::open(&path).unwrap();
        writer
            .execute_batch("PRAGMA user_version=8; BEGIN; PRAGMA user_version=9;")
            .unwrap();
        assert_eq!(inspect_project_schema(&ws.path).unwrap(), Some(8));
        writer.execute_batch("COMMIT;").unwrap();
        assert_eq!(inspect_project_schema(&ws.path).unwrap(), Some(9));
        let future = PROJECT_SCHEMA_VERSION + 1;
        writer.pragma_update(None, "user_version", future).unwrap();
        let err = inspect_project_schema(&ws.path).unwrap_err();
        assert!(err.starts_with("project-schema-too-new:"), "{err}");
        assert!(
            err.contains(&future.to_string()) && err.contains(&PROJECT_SCHEMA_VERSION.to_string())
        );
    }

    #[test]
    fn failed_legacy_migration_keeps_original_files_and_db_for_retry() {
        let workspace = TestWorkspace::new("db-legacy-retry");
        let (_, path) = super::super::project_db_path(&workspace.workspace_arg()).unwrap();
        let state = workspace.file_path(super::super::LEGACY_STATE_FILE);
        let original = r#"{"sessions":[{"id":"one","name":"Legacy"}]}"#;
        std::fs::write(&state, original).unwrap();
        let conn = rusqlite::Connection::open(path).unwrap();
        conn.execute_batch(
            "CREATE TABLE app_storage (app_id TEXT, key TEXT, value TEXT, updated_at INTEGER);
             INSERT INTO app_storage VALUES ('example', 'key', NULL, 3);",
        )
        .unwrap();
        let err = open_project_db(&workspace.workspace_arg()).unwrap_err();
        assert!(err.contains("app_storage"), "{err}");
        assert_eq!(std::fs::read_to_string(&state).unwrap(), original);
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |r| r.get(0))
            .unwrap();
        assert_eq!(version, 0);
        conn.execute("UPDATE app_storage SET value='old'", [])
            .unwrap();
        let app_dir = workspace.file_path(".CodePapr/apps/example");
        let (app, _) = open_papr_app_db_at(&app_dir).unwrap();
        app.execute("INSERT INTO app_storage VALUES ('key', 'new', 4)", [])
            .unwrap();
        let (project, _, _) = open_project_db(&workspace.workspace_arg()).unwrap();
        assert!(!state.exists());
        let name: String = project
            .query_row("SELECT name FROM sessions WHERE id = 'one'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(name, "Legacy");
        let value: String = app
            .query_row("SELECT value FROM app_storage WHERE key = 'key'", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(value, "new");
    }

    #[test]
    fn concurrent_legacy_open_preserves_session_and_schema() {
        let workspace = TestWorkspace::new("db-legacy-open");
        let (_, db_path) = super::super::project_db_path(&workspace.workspace_arg()).unwrap();
        let conn = rusqlite::Connection::open(db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             CREATE TABLE sessions (
               id TEXT PRIMARY KEY, name TEXT, provider TEXT, model TEXT, created_at INTEGER
             );
             INSERT INTO sessions VALUES ('original', 'session', 'provider', 'model', 42);
             PRAGMA user_version = 1;",
        )
        .unwrap();
        drop(conn);
        let gate = Barrier::new(8);
        std::thread::scope(|scope| {
            for _ in 0..8 {
                scope.spawn(|| {
                    gate.wait();
                    let (project, _, _) = open_project_db(&workspace.workspace_arg()).unwrap();
                    let time: i64 = project
                        .query_row(
                            "SELECT updated_at FROM sessions WHERE id = 'original'",
                            [],
                            |r| r.get(0),
                        )
                        .unwrap();
                    assert_eq!(time, 42);
                    let version: i64 = project
                        .pragma_query_value(None, "user_version", |r| r.get(0))
                        .unwrap();
                    assert_eq!(version, PROJECT_SCHEMA_VERSION);
                });
            }
        });
    }

    #[test]
    fn concurrent_first_open_initializes_all_databases() {
        // The first desktop load issues multiple RPCs before any connection has
        // switched the new database to WAL. Force that overlap on fresh paths.
        for _ in 0..3 {
            let workspace = TestWorkspace::new("db-cold-open");
            let app_dir = workspace.file_path("app");
            let settings = workspace.file_path("settings.sqlite");
            let gate = Barrier::new(8);
            std::thread::scope(|scope| {
                for _ in 0..8 {
                    scope.spawn(|| {
                        gate.wait();
                        let config = open_app_db_at(&settings);
                        let project = open_project_db(&workspace.workspace_arg());
                        let app = open_papr_app_db_at(&app_dir);
                        let config = config.unwrap();
                        let (project, _, _) = project.unwrap();
                        let (app, _) = app.unwrap();
                        for conn in [&config, &project, &app] {
                            let journal: String = conn
                                .pragma_query_value(None, "journal_mode", |r| r.get(0))
                                .unwrap();
                            assert_eq!(journal, "wal");
                        }
                        let version: i64 = project
                            .pragma_query_value(None, "user_version", |r| r.get(0))
                            .unwrap();
                        assert_eq!(version, PROJECT_SCHEMA_VERSION);
                    });
                }
            });
        }
    }
}
