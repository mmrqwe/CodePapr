//! ADR-005 recovery. A clean project can be opened by a read-only connection.
use rusqlite::{Connection, Transaction, TransactionBehavior};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

static CHECKED: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();

// A failed record can outlive its original message. Verify the session and
// actual checkpoint payload, including the compaction ID when available.
const ORPHANS: &str = "SELECT m.id FROM context_compactions c
    JOIN messages m ON m.id = c.checkpoint_message_id AND m.session_id = c.session_id
    WHERE c.status IN ('failed', 'interrupted')
      AND m.role = 'assistant'
      AND CASE WHEN json_valid(m.extras) THEN
          json_type(m.extras, '$.contextCheckpoint') = 'object'
          AND COALESCE(json_extract(m.extras, '$.contextCheckpoint.compactionId'), c.id) = c.id
      END
      AND NOT EXISTS (SELECT 1 FROM context_surface_nodes n WHERE n.message_id = m.id)";

pub(super) fn maybe_startup_defense(conn: &Connection, db_path: &Path) -> Result<(), String> {
    let checked = CHECKED.get_or_init(|| Mutex::new(HashSet::new()));
    let paths = || checked.lock().unwrap_or_else(|err| err.into_inner());
    if paths().contains(db_path) {
        return Ok(());
    }
    let needed: bool = conn
        .query_row(
            &format!(
                "SELECT EXISTS(SELECT 1 FROM context_compactions WHERE status = 'started')
                        OR EXISTS({ORPHANS})"
            ),
            [],
            |row| row.get(0),
        )
        .map_err(|err| format!("检查中断的压缩记录失败: {err}"))?;
    if needed {
        let tx = Transaction::new_unchecked(conn, TransactionBehavior::Immediate)
            .map_err(|err| format!("开启压缩清理事务失败: {err}"))?;
        tx.execute(
            "UPDATE context_compactions
             SET status = 'failed', failure_code = 'interrupted',
                 failure_message = '应用在压缩提交完成前退出'
             WHERE status = 'started'",
            [],
        )
        .map_err(|err| format!("压缩中断防御清理失败: {err}"))?;
        cleanup_orphan_checkpoint_messages(&tx)?;
        tx.commit()
            .map_err(|err| format!("提交压缩清理事务失败: {err}"))?;
    }
    // Only cache successful checks. Other databases need not wait for a busy writer.
    paths().insert(db_path.to_path_buf());
    Ok(())
}

pub(super) fn cleanup_orphan_checkpoint_messages(conn: &Connection) -> Result<(), String> {
    conn.execute(&format!("DELETE FROM messages WHERE id IN ({ORPHANS})"), [])
        .map_err(|err| format!("孤儿 checkpoint 防御清理失败: {err}"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::super::{connection, init_project_schema, maybe_startup_defense, project_db_path};
    use crate::test_helpers::TestWorkspace;
    use rusqlite::Connection;
    use std::path::PathBuf;
    use std::time::Duration;

    fn fixture() -> (TestWorkspace, Connection, PathBuf) {
        let ws = TestWorkspace::new("db-startup");
        let (_, path) = project_db_path(&ws.workspace_arg()).unwrap();
        let conn = Connection::open(&path).unwrap();
        connection::enable_wal(&conn).unwrap();
        init_project_schema(&conn).unwrap();
        conn.execute_batch(
            "INSERT INTO sessions (id, name, provider, model, created_at) VALUES
               ('one', 'Session 1', '', '', 1), ('two', 'Session 2', '', '', 2);",
        )
        .unwrap();
        (ws, conn, path)
    }

    #[test]
    fn first_open_of_a_clean_project_does_not_need_a_writer_lock() {
        let (_ws, writer, path) = fixture();
        let reader = Connection::open(&path).unwrap();
        reader.busy_timeout(Duration::ZERO).unwrap();
        writer.execute_batch("BEGIN IMMEDIATE;").unwrap();
        maybe_startup_defense(&reader, &path).unwrap();
        let count: usize = reader
            .query_row("SELECT count(*) FROM sessions", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 2);
    }

    #[test]
    fn interrupted_cleanup_is_atomic_and_retried_after_the_fault_is_gone() {
        let (_ws, conn, path) = fixture();
        conn.execute_batch(
            r#"INSERT INTO messages (session_id, id, message_index, role, content, timestamp, extras)
               VALUES ('one', 'checkpoint', 1, 'assistant', '', 4, '{"contextCheckpoint":{"compactionId":"compact"}}');
               INSERT INTO context_compactions
                 (id, session_id, status, trigger, source_generation, checkpoint_message_id, summary_mode, created_at)
               VALUES ('compact', 'one', 'started', 'manual', 0, 'checkpoint', 'legacy', 1);
               CREATE TRIGGER busy BEFORE DELETE ON messages BEGIN
                 SELECT RAISE(ABORT, 'fixture write failure');
               END;"#,
        ).unwrap();
        let error = maybe_startup_defense(&conn, &path).unwrap_err();
        assert!(error.contains("fixture write failure"));
        let before: String = conn
            .query_row("SELECT status FROM context_compactions", [], |r| r.get(0))
            .unwrap();
        conn.execute_batch("DROP TRIGGER busy;").unwrap();
        maybe_startup_defense(&conn, &path).unwrap();
        let count: usize = conn
            .query_row("SELECT count(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 0);
        assert_eq!(before, "started");
    }

    #[test]
    fn stale_checkpoint_references_never_delete_unrelated_messages() {
        let (_ws, conn, path) = fixture();
        conn.execute_batch(
            r#"INSERT INTO messages (session_id, id, message_index, role, content, timestamp, extras) VALUES
                 ('one', 'user', 0, 'user', 'Keep', 1, NULL),
                 ('one', 'reply', 1, 'assistant', 'Answer', 2, NULL),
                 ('two', 'other', 0, 'assistant', '', 3, '{"contextCheckpoint":{"summary":"other"}}');
               INSERT INTO context_compactions
                 (id, session_id, status, trigger, source_generation, checkpoint_message_id, summary_mode, created_at)
               VALUES ('a', 'one', 'failed', 'manual', 0, 'user', 'legacy', 1),
                      ('b', 'one', 'failed', 'manual', 0, 'reply', 'legacy', 2),
                      ('c', 'one', 'failed', 'manual', 0, 'other', 'legacy', 3);"#,
        ).unwrap();
        maybe_startup_defense(&conn, &path).unwrap();
        let count: usize = conn
            .query_row("SELECT count(*) FROM messages", [], |row| row.get(0))
            .unwrap();
        assert_eq!(count, 3);
    }
}
