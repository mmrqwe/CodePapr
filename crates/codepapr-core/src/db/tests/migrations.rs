use super::*;

#[test]
fn v6_migration_drops_fts_probe_leftover_table() {
    let workspace = TestWorkspace::new("fts-probe-leftover");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();
    {
        let (conn, ..) = open_project_db(&ws).unwrap();
        let _ = conn
            .execute_batch("CREATE VIRTUAL TABLE IF NOT EXISTS _codepapr_fts_probe USING fts5(x);");
        conn.pragma_update(None, "user_version", 5_i64).unwrap();
    }
    let (conn, ..) = open_project_db(&ws).unwrap();
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, PROJECT_SCHEMA_VERSION);
    let leftover: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name = '_codepapr_fts_probe')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(!leftover, "v6 must drop leftover FTS probe table");
}

#[test]
fn v9_migration_exports_memory_seed_and_drops_ledger_tables() {
    let workspace = TestWorkspace::new("v9-memory-retire");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();
    {
        let (conn, ..) = open_project_db(&ws).unwrap();
        conn.execute_batch(
                "CREATE TABLE memory_entries (
                   id TEXT PRIMARY KEY, category TEXT NOT NULL, content TEXT NOT NULL,
                   content_hash TEXT NOT NULL, confidence TEXT NOT NULL, trust TEXT NOT NULL,
                   status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
                 );
                 INSERT INTO memory_entries (id, category, content, content_hash, confidence, trust, status, created_at)
                 VALUES
                   ('e1','preference','用户偏好中文回复','h1','confirmed','user-note','active',1),
                   ('e2','convention','验证命令是 npm test','h2','confirmed','tool-output','active',2),
                   ('e3','fact','未确认不入种子','h3','reported','derived','active',3),
                   ('e4','preference','已被忘记不入种子','h4','confirmed','derived','forgotten',4);",
            )
            .unwrap();
        conn.pragma_update(None, "user_version", 8_i64).unwrap();
    }
    let memory_md = workspace.file_path(".CodePapr/MEMORY.md");
    fs::create_dir(&memory_md).expect("simulate an invalid memory destination");
    assert!(open_project_db(&ws).is_err());
    {
        let conn = Connection::open(workspace.file_path(".CodePapr/project.sqlite")).unwrap();
        assert_eq!(
            conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
                .unwrap(),
            8
        );
        assert_eq!(
            conn.query_row("SELECT COUNT(*) FROM memory_entries", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            4
        );
    }
    fs::remove_dir(&memory_md).unwrap();
    let seed = crate::workspace_fs::read::read_memory_file_impl(&ws, false, false)
        .expect("the first direct memory read should retry legacy migration")
        .expect("seed written");
    let (conn, ..) = open_project_db(&ws).unwrap();
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, PROJECT_SCHEMA_VERSION);
    assert_eq!(fs::read_to_string(&memory_md).unwrap(), seed);
    assert!(seed.starts_with("# 项目与用户长期记忆"));
    assert!(seed.contains("用户偏好中文回复"));
    assert!(seed.contains("验证命令是 npm test"));
    assert!(!seed.contains("未确认不入种子"));
    assert!(!seed.contains("已被忘记不入种子"));
    let table_gone: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries')",
                [],
                |row| row.get(0),
            )
            .unwrap();
    assert!(!table_gone, "v9 must drop memory_entries");
}

#[test]
fn v9_migration_keeps_existing_memory_md() {
    let workspace = TestWorkspace::new("v9-memory-keep");
    fs::create_dir_all(workspace.file_path(".CodePapr")).expect("create project dir");
    let ws = workspace.workspace_arg();
    let memory_md = workspace.file_path(".CodePapr/MEMORY.md");
    fs::write(&memory_md, "# 手工维护内容\n").expect("pre-write MEMORY.md");
    {
        let (conn, ..) = open_project_db(&ws).unwrap();
        conn.execute_batch(
                "CREATE TABLE memory_entries (
                   id TEXT PRIMARY KEY, category TEXT NOT NULL, content TEXT NOT NULL,
                   content_hash TEXT NOT NULL, confidence TEXT NOT NULL, trust TEXT NOT NULL,
                   status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL
                 );
                 INSERT INTO memory_entries (id, category, content, content_hash, confidence, trust, status, created_at)
                 VALUES ('e1','preference','旧账本条目','h1','confirmed','user-note','active',1);",
            )
            .unwrap();
        conn.pragma_update(None, "user_version", 8_i64).unwrap();
    }
    let _ = open_project_db(&ws).unwrap();
    let content = fs::read_to_string(&memory_md).expect("read MEMORY.md");
    assert_eq!(content, "# 手工维护内容\n");
}

fn seed_v8_memory_entries(workspace: &TestWorkspace, rows: &[(String, String)]) {
    let (conn, ..) = open_project_db(&workspace.workspace_arg()).unwrap();
    conn.execute_batch(
        "CREATE TABLE memory_entries (
               category TEXT NOT NULL, content TEXT NOT NULL, status TEXT NOT NULL,
               confidence TEXT NOT NULL, created_at INTEGER NOT NULL
             );",
    )
    .unwrap();
    for (index, (category, content)) in rows.iter().enumerate() {
        conn.execute(
            "INSERT INTO memory_entries VALUES (?1, ?2, 'active', 'confirmed', ?3)",
            params![category, content, index as i64],
        )
        .unwrap();
    }
    conn.pragma_update(None, "user_version", 8_i64).unwrap();
}

#[test]
fn v9_migration_keeps_omitted_rows_and_recovers_from_partial_seed_publish() {
    use crate::workspace_fs::MAX_PROJECT_MEMORY_BYTES;

    let mut rows = vec![
        ("preference".into(), "z".repeat(MAX_PROJECT_MEMORY_BYTES)),
        (
            "preference".into(),
            "Smaller fact after the oversized entry".into(),
        ),
    ];
    rows.extend((0..61).map(|index| ("fact".into(), format!("Additional fact {index}"))));
    let (expected_seed, omitted) = render_memory_md_seed(&rows);
    assert!(omitted);
    assert!(expected_seed.len() <= MAX_PROJECT_MEMORY_BYTES);
    assert!(expected_seed.lines().count() <= 59);
    assert!(expected_seed.contains("- Smaller fact after the oversized entry\n"));
    assert!(!expected_seed.contains("Additional fact 60"));

    for published_before_commit in [false, true] {
        let workspace = TestWorkspace::new("v9-memory-partial-seed");
        seed_v8_memory_entries(&workspace, &rows);
        let memory = workspace.file_path(".CodePapr/MEMORY.md");
        if published_before_commit {
            fs::write(&memory, &expected_seed).unwrap();
        }
        let (conn, root, _) = open_project_db(&workspace.workspace_arg()).unwrap();
        let actual = crate::workspace_fs::read::read_bounded_memory_text(&root, &memory).unwrap();
        assert_eq!(actual, expected_seed);
        let version: i64 = conn
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .unwrap();
        assert_eq!(version, PROJECT_SCHEMA_VERSION);
        let retained: i64 = conn
            .query_row("SELECT COUNT(*) FROM memory_entries", [], |row| row.get(0))
            .unwrap();
        assert_eq!(retained, rows.len() as i64);
    }
}

#[test]
fn v9_migration_preserves_original_rows_when_existing_memory_is_unreadable() {
    use crate::workspace_fs::MAX_PROJECT_MEMORY_BYTES;

    let workspace = TestWorkspace::new("v9-memory-open-oversized");
    seed_v8_memory_entries(
        &workspace,
        &[("preference".into(), "Recoverable legacy fact".into())],
    );
    let memory = workspace.file_path(".CodePapr/MEMORY.md");
    let existing = "x".repeat(MAX_PROJECT_MEMORY_BYTES + 1);
    fs::write(&memory, &existing).unwrap();

    let (conn, root, _) = open_project_db(&workspace.workspace_arg()).unwrap();
    assert_eq!(fs::read_to_string(&memory).unwrap(), existing);
    assert!(crate::workspace_fs::read::read_bounded_memory_text(&root, &memory).is_err());
    let version: i64 = conn
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .unwrap();
    assert_eq!(version, PROJECT_SCHEMA_VERSION);
    let retained: String = conn
        .query_row("SELECT content FROM memory_entries", [], |row| row.get(0))
        .unwrap();
    assert_eq!(retained, "Recoverable legacy fact");
}

#[test]
fn v10_migration_preserves_history_and_versions_legacy_writes() {
    let workspace = TestWorkspace::new("v10-session-history");
    let ws = workspace.workspace_arg();
    let (_, path) = project_db_path(&ws).unwrap();
    let messages = serde_json::json!([
        {"id":"first", "role":"user", "content":"legacy message", "timestamp":1}
    ]);
    {
        // An actual v9 schema has no revision column or triggers.
        let conn = Connection::open(&path).unwrap();
        init_project_schema(&conn).unwrap();
        conn.pragma_update(None, "user_version", 9_i64).unwrap();
        write_session_metadata(&conn, "a", &serde_json::json!({"id":"a","createdAt":1})).unwrap();
        write_session_metadata(&conn, "b", &serde_json::json!({"id":"b","createdAt":1})).unwrap();
        replace_session_messages(&conn, "a", messages.as_array().unwrap()).unwrap();
    }

    let a = load_session_snapshot(ws.clone(), "a".into()).unwrap();
    let b = load_session_snapshot(ws.clone(), "b".into()).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&a.messages_json).unwrap(),
        messages
    );
    assert_eq!(b.messages_json, "[]");
    assert_ne!(a.revision, b.revision);
    let conn = Connection::open(&path).unwrap();
    assert_eq!(
        conn.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
            .unwrap(),
        PROJECT_SCHEMA_VERSION
    );
    assert_eq!(
        load_session_snapshot(ws.clone(), "a".into())
            .unwrap()
            .revision,
        a.revision
    );

    // An older bridge writes through the unguarded, normalized batch API.
    save_message_batch(ws.clone(), "a".into(), messages.to_string()).unwrap();
    let replaced = load_session_snapshot(ws.clone(), "a".into()).unwrap();
    assert_eq!(replaced.messages_json, a.messages_json);
    assert_ne!(replaced.revision, a.revision);
    assert_eq!(
        load_session_snapshot(ws.clone(), "b".into())
            .unwrap()
            .revision,
        b.revision
    );
    save_message_batch(ws.clone(), "a".into(), "[]".into()).unwrap();
    let cleared = load_session_snapshot(ws, "a".into()).unwrap();
    assert_eq!(cleared.messages_json, "[]");
    assert_ne!(cleared.revision, replaced.revision);
}
