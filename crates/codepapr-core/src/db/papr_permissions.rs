// Raw JSON is only an optimistic concurrency token inside the host. The UI
// compares typed settings so a legacy encoding or key order is immaterial.
use super::{open_app_db, unix_millis, PAPR_APP_PERMISSION_SETTINGS_KEY as KEY};
use rusqlite::{params, Connection, OptionalExtension};

pub fn papr_load_permission_settings() -> Result<Option<String>, String> {
    let (conn, _) = open_app_db()?;
    read(&conn)
}

fn read(conn: &Connection) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM settings WHERE key = ?1", [KEY], |row| {
        row.get(0)
    })
    .optional()
    .map_err(|err| format!("读取 Papr 权限设置失败: {err}"))
}

// Legacy host RPC for clients predating conditional saves.
pub fn papr_save_permission_settings(json: &str) -> Result<(), String> {
    let (conn, _) = open_app_db()?;

    conn.execute(
        "INSERT INTO settings (key, value, data_type, updated_at)
         VALUES (?1, ?2, 'json', ?3)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value,
           data_type = excluded.data_type, updated_at = excluded.updated_at",
        params![KEY, json, unix_millis()?],
    )
    .map(|_| ())
    .map_err(|err| format!("保存 Papr 权限设置失败: {err}"))
}

pub fn papr_replace_permission_settings(
    expected: Option<&str>,
    next: &str,
) -> Result<bool, String> {
    let (conn, _) = open_app_db()?;
    replace(&conn, expected, next)
}

fn replace(conn: &Connection, expected: Option<&str>, next: &str) -> Result<bool, String> {
    // Match and replace in one SQLite statement. A missing row may only be
    // created once, even when two first-run dialogs save simultaneously.
    let now = unix_millis()?;
    match expected {
        None => conn.execute(
            "INSERT INTO settings (key, value, data_type, updated_at)
             VALUES (?1, ?2, 'json', ?3) ON CONFLICT(key) DO NOTHING",
            params![KEY, next, now],
        ),
        Some(before) => conn.execute(
            "UPDATE settings SET value = ?2, data_type = 'json', updated_at = ?3
             WHERE key = ?1 AND value = ?4",
            params![KEY, next, now, before],
        ),
    }
    .map(|count| count == 1)
    .map_err(|err| format!("更新 Papr 权限设置失败: {err}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::open_app_db_at;

    #[test]
    fn stale_create_edit_and_migration_do_not_replace_another_windows_permissions() {
        let home = crate::test_helpers::TestWorkspace::new("permission-cas");
        let path = home.file_path("test.sqlite");
        let a = open_app_db_at(&path).unwrap();
        let b = open_app_db_at(&path).unwrap();
        let legacy = r#"{"defaultLevel":1,"appOverrides":{"demo":0}}"#;
        let current =
            r#"{"defaultLocal":"none","defaultNetwork":false,"appOverrides":{"b::demo":0}}"#;
        assert_eq!(read(&a).unwrap(), None);
        assert!(replace(&b, None, legacy).unwrap());
        assert!(!replace(&a, None, current).unwrap());
        let original = read(&a).unwrap();
        assert!(replace(&b, Some(legacy), current).unwrap());
        assert!(!replace(&a, original.as_deref(), legacy).unwrap());
        assert_eq!(read(&a).unwrap().as_deref(), Some(current));
        assert!(replace(&a, Some(current), legacy).unwrap());
        assert_eq!(read(&b).unwrap().as_deref(), Some(legacy));
    }
}
