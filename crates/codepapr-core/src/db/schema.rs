//! Project schema and ordered upgrades. Each migration checks the version under the writer lock.
use super::{
    connection, is_valid_papr_app_id, legacy_project, open_papr_app_db_at, session_characters,
    MEMORY_LEDGER_MIGRATION_VERSION, PROJECT_SCHEMA_VERSION, PROJECT_STORAGE_DIR,
};
use rusqlite::{params, Connection, TransactionBehavior};
use std::{fs, path::Path};

pub(super) fn init_project_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS project_state (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
           CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            provider TEXT NOT NULL,
            model TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            updated_at INTEGER,
            archived_at INTEGER
          );
          CREATE TABLE IF NOT EXISTS messages (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            message_index INTEGER NOT NULL,
            role TEXT NOT NULL,
            work_mode TEXT,
            content TEXT NOT NULL,
            reasoning_content TEXT,
            tool_invocations TEXT,
            extras TEXT,
            timestamp INTEGER NOT NULL,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
            UNIQUE(session_id, message_index)
          );
          CREATE TABLE IF NOT EXISTS project_meta (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL,
            updated_at INTEGER NOT NULL
          );
          CREATE TABLE IF NOT EXISTS checkpoint_timeline (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            session_id TEXT NOT NULL,
            message_id TEXT NOT NULL,
            sha        TEXT NOT NULL,
            label      TEXT NOT NULL,
            file_count INTEGER NOT NULL DEFAULT 0,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
          );
          CREATE INDEX IF NOT EXISTS idx_cp_timeline_msg
            ON checkpoint_timeline(message_id);
          CREATE INDEX IF NOT EXISTS idx_cp_timeline_session
            ON checkpoint_timeline(session_id);
          CREATE TABLE IF NOT EXISTS context_surfaces (
            session_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            parent_generation INTEGER,
            compaction_id TEXT,
            render_params TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, generation)
          );
          CREATE TABLE IF NOT EXISTS context_surface_nodes (
            session_id TEXT NOT NULL,
            generation INTEGER NOT NULL,
            position INTEGER NOT NULL,
            message_id TEXT NOT NULL,
            node_kind TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (session_id, generation, position)
          );
          CREATE INDEX IF NOT EXISTS idx_context_surface_nodes_message
            ON context_surface_nodes(message_id);
          CREATE TABLE IF NOT EXISTS context_compactions (
            id TEXT PRIMARY KEY,
            session_id TEXT NOT NULL,
            status TEXT NOT NULL,
            trigger TEXT NOT NULL,
            source_generation INTEGER NOT NULL,
            target_generation INTEGER,
            checkpoint_message_id TEXT,
            parent_checkpoint_message_id TEXT,
            source_start_message_id TEXT,
            source_end_message_id TEXT,
            retained_tail_start_message_id TEXT,
            source_message_count INTEGER NOT NULL DEFAULT 0,
            retained_message_count INTEGER NOT NULL DEFAULT 0,
            estimated_tokens_before INTEGER,
            estimated_tokens_after INTEGER,
            source_tokens INTEGER,
            checkpoint_tokens INTEGER,
            summary_mode TEXT NOT NULL,
            summary_provider TEXT,
            summary_model TEXT,
            failure_code TEXT,
            failure_message TEXT,
            created_at INTEGER NOT NULL,
            completed_at INTEGER
          );
          CREATE INDEX IF NOT EXISTS idx_context_compactions_session_time
            ON context_compactions(session_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS idx_context_compactions_checkpoint
            ON context_compactions(checkpoint_message_id);",
    )
    .map_err(|err| format!("初始化项目状态表失败: {err}"))
}

pub(super) fn migrate_project_db(conn: &Connection, workspace: &Path) -> Result<(), String> {
    // Multiple RPCs can open a workspace at once. Read the version only after
    // obtaining the write lock, so a stale opener cannot undo a newer upgrade.
    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|err| format!("开启项目迁移事务失败: {err}"))?;
    let version = connection::project_version(&tx)?;
    if version >= PROJECT_SCHEMA_VERSION {
        return Ok(());
    }
    init_project_schema(&tx)?;

    if version < 2 {
        // v2: 消息表新增 extras 列，承载恢复上下文所需的 promptContent / synthetic /
        // hidden / carryForwardInContext / contextCheckpoint / question 等字段。
        // 正常重启后 buildEffectiveContextMessages 依赖 contextCheckpoint / synthetic
        // 等标志重建压缩历史与上下文成员资格，缺失会导致已压缩会话重新展开并击穿缓存。
        if !connection::has_column(&tx, "messages", "extras")? {
            conn.execute_batch("ALTER TABLE messages ADD COLUMN extras TEXT;")
                .map_err(|err| format!("迁移 messages.extras 列失败: {err}"))?;
        }
        conn.pragma_update(None, "user_version", 2_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    if version < 3 {
        // v3: sessions 表新增 updated_at 列，会话列表按最近活跃时间排序；
        // 旧数据回填 created_at 保持原有顺序。
        if !connection::has_column(&tx, "sessions", "updated_at")? {
            conn.execute_batch(
                "ALTER TABLE sessions ADD COLUMN updated_at INTEGER;
                 UPDATE sessions SET updated_at = created_at WHERE updated_at IS NULL;",
            )
            .map_err(|err| format!("迁移 sessions.updated_at 列失败: {err}"))?;
        }
        conn.pragma_update(None, "user_version", 3_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    // A v0 table may predate v7. Add the column before importing sessions
    // so archived chats never become active, keeping version updates ordered.
    if version < 7 && !connection::has_column(&tx, "sessions", "archived_at")? {
        tx.execute_batch("ALTER TABLE sessions ADD COLUMN archived_at INTEGER;")
            .map_err(|err| format!("迁移 sessions.archived_at 列失败: {err}"))?;
    }

    let imported = if version < 1 {
        legacy_project::migrate(&tx, workspace)?
    } else {
        None
    };

    if version < 4 {
        // v4: papr.db 数据从 project.sqlite 的 app_storage 表迁出，改为每个 app
        // 独立的 .CodePapr/apps/<appId>/db.sqlite，使 app 目录自包含、与内部状态隔离。
        migrate_project_db_v4_papr_storage(conn, workspace)?;
        conn.pragma_update(None, "user_version", 4_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    if version < 5 {
        // v5（历史）：memory_entries 曾新增 forgotten_reason 列。账本已随 v9
        // 整体退役，此处只保留版本推进。
        conn.pragma_update(None, "user_version", 5_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    if version < 6 {
        migrate_project_db_v6(conn)?;
        conn.pragma_update(None, "user_version", 6_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    if version < 7 {
        // sessions.archived_at was prepared before the legacy import.
        conn.pragma_update(None, "user_version", 7_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    if version < 8 {
        // v8（历史）：收敛重复入账的派生记忆。账本已随 v9 整体退役，此处
        // 只保留版本推进（v9 的种子导出按内容去重）。
        conn.pragma_update(None, "user_version", 8_i64)
            .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    }

    tx.commit()
        .map_err(|err| format!("提交项目迁移事务失败: {err}"))?;
    if let Some(json) = imported {
        legacy_project::cleanup(workspace, &json);
    }

    if version < MEMORY_LEDGER_MIGRATION_VERSION {
        // v9: 将已确认的有效条目导出为 MEMORY.md。未能完整迁移时保留原条目。
        migrate_project_db_v9(conn, workspace)?;
    }

    if version < 10 {
        migrate_project_db_v10(conn)?;
    }
    if version < session_characters::MIGRATION_VERSION {
        session_characters::migrate(conn, workspace)?;
    }

    Ok(())
}

/// v9：仅在实际文件完整匹配迁移种子时退役全部已确认条目。
pub(super) fn migrate_project_db_v9(conn: &Connection, workspace: &Path) -> Result<(), String> {
    let memory_md = workspace.join(PROJECT_STORAGE_DIR).join("MEMORY.md");
    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|err| format!("开始记忆账本迁移失败: {err}"))?;
    let version: i64 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|err| format!("读取数据库版本失败: {err}"))?;
    if version >= MEMORY_LEDGER_MIGRATION_VERSION {
        return Ok(());
    }
    let table_exists: bool = tx
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'memory_entries')",
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("检查记忆账本失败: {err}"))?;

    let retain_entries = if table_exists {
        let existing = match fs::symlink_metadata(&memory_md) {
            Ok(metadata) if metadata.is_file() => true,
            Ok(_) => return Err("Invalid project memory file during migration".into()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => false,
            Err(err) => {
                return Err(format!(
                    "Could not access project memory during migration: {err}"
                ))
            }
        };
        match read_confirmed_legacy_memory(&tx) {
            Ok(rows) if rows.is_empty() => false,
            Ok(rows) => {
                let (seed, omitted) = render_memory_md_seed(&rows);
                if !existing {
                    crate::workspace_fs::write::seed_absent_project_memory(workspace, seed.clone())
                        .map_err(|err| format!("写入 MEMORY.md 种子失败: {err}"))?;
                }
                // A concurrent editor can win the create-only write. Its own
                // valid file is not evidence that the old entries were saved.
                let retain = omitted
                    || !crate::workspace_fs::read::read_bounded_memory_text(workspace, &memory_md)
                        .is_ok_and(|actual| actual == seed);
                if retain {
                    tx.execute(
                        "DELETE FROM memory_entries WHERE status IS NOT 'active' OR confidence IS NOT 'confirmed'",
                        [],
                    ).map_err(|err| format!("清理已退役的记忆条目失败: {err}"))?;
                }
                retain
            }
            // Preserve unreadable legacy rows without blocking a usable document.
            Err(_) if existing => true,
            Err(err) => return Err(err),
        }
    } else {
        false
    };

    tx.execute_batch(
        "DROP TABLE IF EXISTS memory_entries_fts;
         DROP TABLE IF EXISTS memory_candidates;
         DROP TABLE IF EXISTS memory_recalls;",
    )
    .map_err(|err| format!("删除记忆账本表失败: {err}"))?;
    if !retain_entries {
        tx.execute_batch("DROP TABLE IF EXISTS memory_entries;")
            .map_err(|err| format!("删除记忆条目表失败: {err}"))?;
    }
    tx.pragma_update(None, "user_version", MEMORY_LEDGER_MIGRATION_VERSION)
        .map_err(|err| format!("设置数据库版本失败: {err}"))?;
    tx.commit()
        .map_err(|err| format!("提交记忆账本迁移失败: {err}"))?;
    Ok(())
}

pub(super) fn read_confirmed_legacy_memory(
    conn: &Connection,
) -> Result<Vec<(String, String)>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT category, content FROM memory_entries
          WHERE status = 'active' AND confidence = 'confirmed'
          ORDER BY created_at ASC, category ASC, content ASC",
        )
        .map_err(|err| format!("读取记忆条目失败: {err}"))?;
    let rows = stmt
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .map_err(|err| format!("查询记忆条目失败: {err}"))?;
    rows.collect::<Result<_, _>>()
        .map_err(|err| format!("解码记忆条目失败: {err}"))
}

pub(super) fn migrate_project_db_v10(conn: &Connection) -> Result<(), String> {
    let tx = rusqlite::Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
        .map_err(|err| format!("Could not start session revision migration: {err}"))?;
    let version: i64 = tx
        .pragma_query_value(None, "user_version", |row| row.get(0))
        .map_err(|err| format!("Could not read workspace schema version: {err}"))?;
    if version >= 10 {
        return Ok(());
    }

    if !connection::has_column(&tx, "sessions", "history_revision")? {
        tx.execute_batch(
            "ALTER TABLE sessions ADD COLUMN history_revision TEXT NOT NULL DEFAULT '';",
        )
        .map_err(|err| format!("Could not add session revision: {err}"))?;
    }

    // Persist a fresh generation even when a later edit restores identical content.
    // Triggers also cover older clients and maintenance paths that write rows directly.
    tx.execute_batch(
        "UPDATE sessions SET history_revision = lower(hex(randomblob(32))) WHERE history_revision = '';
         CREATE TRIGGER IF NOT EXISTS sessions_create_history_revision
         AFTER INSERT ON sessions BEGIN
           UPDATE sessions SET history_revision = lower(hex(randomblob(32))) WHERE id = NEW.id;
         END;
         CREATE TRIGGER IF NOT EXISTS sessions_lifecycle_history_revision
         AFTER UPDATE OF id, created_at, archived_at ON sessions
         WHEN NEW.id IS NOT OLD.id OR NEW.created_at IS NOT OLD.created_at
           OR NEW.archived_at IS NOT OLD.archived_at BEGIN
           UPDATE sessions SET history_revision = lower(hex(randomblob(32))) WHERE id = NEW.id;
         END;
         CREATE TRIGGER IF NOT EXISTS messages_insert_history_revision
         AFTER INSERT ON messages BEGIN
           UPDATE sessions SET history_revision = lower(hex(randomblob(32))) WHERE id = NEW.session_id;
         END;
         CREATE TRIGGER IF NOT EXISTS messages_update_history_revision
         AFTER UPDATE ON messages BEGIN
           UPDATE sessions SET history_revision = lower(hex(randomblob(32)))
           WHERE id IN (OLD.session_id, NEW.session_id);
         END;
         CREATE TRIGGER IF NOT EXISTS messages_delete_history_revision
         AFTER DELETE ON messages BEGIN
           UPDATE sessions SET history_revision = lower(hex(randomblob(32))) WHERE id = OLD.session_id;
         END;",
    ).map_err(|err| format!("Could not initialize session revisions: {err}"))?;
    tx.pragma_update(None, "user_version", 10_i64)
        .map_err(|err| format!("Could not set workspace schema version: {err}"))?;
    tx.commit()
        .map_err(|err| format!("Could not commit session revision migration: {err}"))
}

/// 账本条目去重后导出为 Markdown，保留仍能装入种子的完整条目。
pub(super) fn render_memory_md_seed(entries: &[(String, String)]) -> (String, bool) {
    use crate::workspace_fs::MAX_PROJECT_MEMORY_BYTES;

    const MAX_SEED_LINES: usize = 59;
    let section_of = |category: &str| -> usize {
        match category {
            "preference" | "constraint" => 0,
            "verification" | "convention" | "decision" | "api" => 1,
            _ => 2,
        }
    };
    let headings = [
        "## 用户偏好与约束",
        "## 技术栈与环境约束",
        "## 架构与业务已知事实",
    ];
    let mut groups: [Vec<String>; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for (category, content) in entries {
        let text = content.split_whitespace().collect::<Vec<_>>().join(" ");
        if text.is_empty() {
            continue;
        }
        let idx = section_of(category);
        if !groups[idx].contains(&text) {
            groups[idx].push(text);
        }
    }
    let mut seed = "# 项目与用户长期记忆\n".to_string();
    let mut line_count = 1usize;
    let mut omitted = false;
    for (idx, heading) in headings.iter().enumerate() {
        let mut needs_heading = true;
        for item in &groups[idx] {
            let heading_bytes = if needs_heading { heading.len() + 1 } else { 0 };
            let added_lines = 1 + usize::from(needs_heading);
            let required_bytes = heading_bytes.saturating_add(item.len()).saturating_add(3);
            if line_count + added_lines > MAX_SEED_LINES
                || seed.len().saturating_add(required_bytes) > MAX_PROJECT_MEMORY_BYTES
            {
                omitted = true;
                continue;
            }
            if needs_heading {
                seed.push_str(heading);
                seed.push('\n');
                needs_heading = false;
            }
            seed.push_str("- ");
            seed.push_str(item);
            seed.push('\n');
            line_count += added_lines;
        }
    }
    (seed, omitted)
}

fn migrate_project_db_v6(conn: &Connection) -> Result<(), String> {
    // 清理 FTS5 probe 残表：旧实现在项目库上 CREATE+DROP probe，CREATE 成功
    // DROP 失败会留下 `_codepapr_fts_probe`，下次 probe 因表已存在失败并
    // 把 FTS5_PROBE 缓存成 false，该工作区永久降级全扫。
    conn.execute_batch("DROP TABLE IF EXISTS _codepapr_fts_probe;")
        .map_err(|err| format!("清理 FTS probe 残表失败: {err}"))?;

    conn.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_messages_timestamp
           ON messages(timestamp DESC);
         CREATE INDEX IF NOT EXISTS idx_messages_checkpoint
           ON messages(timestamp DESC)
           WHERE extras LIKE '%\"contextCheckpoint\"%';",
    )
    .map_err(|err| format!("创建 messages 检索索引失败: {err}"))
}

fn migrate_project_db_v4_papr_storage(conn: &Connection, workspace: &Path) -> Result<(), String> {
    let has_table: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'app_storage')",
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("检查 app_storage 表失败: {err}"))?;
    if !has_table {
        return Ok(());
    }

    let mut stmt = conn
        .prepare("SELECT app_id, key, value, updated_at FROM app_storage")
        .map_err(|err| format!("读取 app_storage 失败: {err}"))?;
    let rows: Vec<(String, String, String, i64)> = stmt
        .query_map([], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?, row.get(3)?))
        })
        .map_err(|err| format!("查询 app_storage 失败: {err}"))?
        .collect::<Result<_, _>>()
        .map_err(|err| format!("解码 app_storage 失败: {err}"))?;
    drop(stmt);

    let apps_dir = workspace.join(PROJECT_STORAGE_DIR).join("apps");
    let mut by_app: std::collections::HashMap<String, Vec<(String, String, i64)>> =
        std::collections::HashMap::new();
    for (app_id, key, value, updated_at) in rows {
        by_app
            .entry(app_id)
            .or_default()
            .push((key, value, updated_at));
    }

    for (app_id, kvs) in by_app {
        if !is_valid_papr_app_id(&app_id) {
            return Err(format!("无法迁移非法的 appId: {app_id}"));
        }
        let app_dir = apps_dir.join(&app_id);
        // 仅明确不存在才视为已卸载。读取错误或路径冲突必须保留原表供重试。
        match fs::metadata(&app_dir) {
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => return Err(format!("迁移 app '{app_id}' 存储失败：应用路径不是目录")),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("读取 app '{app_id}' 目录失败: {error}")),
        }
        let (mut app_conn, _) = open_papr_app_db_at(&app_dir)?;
        let app_tx = app_conn
            .transaction()
            .map_err(|err| format!("开始迁移 app '{app_id}' 存储失败: {err}"))?;
        for (key, value, updated_at) in kvs {
            app_tx
                .execute(
                    "INSERT INTO app_storage (key, value, updated_at)
                     VALUES (?1, ?2, ?3)
                     ON CONFLICT(key) DO UPDATE SET
                       value = excluded.value,
                       updated_at = excluded.updated_at
                     WHERE excluded.updated_at > app_storage.updated_at",
                    params![key, value, updated_at],
                )
                .map_err(|err| format!("迁移 app '{app_id}' 存储失败: {err}"))?;
        }
        app_tx
            .commit()
            .map_err(|err| format!("提交 app '{app_id}' 存储失败: {err}"))?;
    }

    conn.execute_batch("DROP TABLE app_storage;")
        .map_err(|err| format!("删除 app_storage 表失败: {err}"))?;
    Ok(())
}
