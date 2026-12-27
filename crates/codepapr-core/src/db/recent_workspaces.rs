//! Recent projects share the settings document with older clients. Edit only
//! their own list under the SQLite writer lock, without advancing the settings
//! revision used to protect model profiles and other full-document edits.
use super::{
    app_db_path, app_settings_db_lock, open_app_db_at, unix_millis, AppSettingsResult,
    APP_SETTINGS_KEY,
};
use rusqlite::{params, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum RecentWorkspaceChange {
    Pin { path: String, pinned: bool },
    Remove { path: String },
}

/// Only probe for possible case aliases, never for unrelated recent projects.
pub(super) fn recent_paths_equivalent(left: &str, right: &str) -> bool {
    let left = dunce::simplified(Path::new(left));
    let right = dunce::simplified(Path::new(right));
    if left == right {
        return true;
    }
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        Path::new(&left.to_string_lossy().to_lowercase())
            == Path::new(&right.to_string_lossy().to_lowercase())
            && crate::shared::paths::same_workspace_directories(left, right)
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

fn workspace_display_name(path: &str) -> String {
    if cfg!(unix) && path.starts_with('/') {
        return Path::new(path)
            .file_name()
            .and_then(|name| name.to_str())
            .unwrap_or(path)
            .to_owned();
    }
    path.rsplit(['/', '\\'])
        .find(|segment| !segment.is_empty())
        .unwrap_or(path)
        .to_string()
}

fn edit_list(
    original: Option<&str>,
    edit: impl FnOnce(&mut Vec<Value>) -> Result<(), String>,
) -> Result<String, String> {
    let mut settings: Value = match original {
        Some(raw) => super::settings_access::parse_unmigrated(raw)?,
        None => json!({}),
    };
    let object = settings.as_object_mut().ok_or("配置 JSON 必须是对象")?;
    let recent = object
        .entry("recentWorkspaces")
        .or_insert_with(|| json!([]));
    if recent.is_null() {
        *recent = json!([]);
    }
    let entries = recent.as_array_mut().ok_or("recentWorkspaces 必须是数组")?;
    edit(entries)?;
    Ok(settings.to_string())
}

fn update_at(
    path: &Path,
    update: impl FnOnce(Option<&str>) -> Result<String, String>,
) -> Result<AppSettingsResult, String> {
    let _guard = app_settings_db_lock()
        .lock()
        .unwrap_or_else(|err| err.into_inner());
    let mut conn = open_app_db_at(path)?;
    let tx = conn
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(|err| format!("开始更新最近项目失败: {err}"))?;
    let original: Option<String> = tx
        .query_row(
            "SELECT value FROM settings WHERE key = ?1",
            [APP_SETTINGS_KEY],
            |row| row.get(0),
        )
        .optional()
        .map_err(|err| format!("读取应用配置失败: {err}"))?;
    let merged = update(original.as_deref())?;
    let revision: i64 = tx
        .query_row(
            "INSERT INTO settings (key, value, data_type, updated_at) VALUES (?1, ?2, 'json', 0)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value
         RETURNING updated_at",
            params![APP_SETTINGS_KEY, merged],
            |row| row.get(0),
        )
        .map_err(|err| format!("更新最近项目失败: {err}"))?;
    tx.commit()
        .map_err(|err| format!("保存最近项目失败: {err}"))?;
    Ok(AppSettingsResult {
        settings_json: Some(merged),
        db_path: path.to_string_lossy().into_owned(),
        revision: revision.to_string(),
    })
}

fn matches_path(entry: &Value, path: &str) -> bool {
    entry
        .get("path")
        .and_then(Value::as_str)
        .is_some_and(|existing| recent_paths_equivalent(existing, path))
}

/// Older lists may contain several spellings with different pin states.
/// Keep the first position and any pin until explicitly changed by the user.
fn take_recent_workspace(entries: &mut Vec<Value>, path: &str) -> Option<(usize, Value)> {
    let mut selected = None;
    let mut position = 0;
    entries.retain(|entry| {
        if !matches_path(entry, path) {
            position += 1;
            return true;
        }
        let (_, first) = selected.get_or_insert_with(|| (position, entry.clone()));
        if entry["pinned"] == true {
            first["pinned"] = json!(true);
        }
        false
    });
    selected
}

pub(super) fn merge_recent_workspace(original: Option<&str>, path: &str) -> Result<String, String> {
    edit_list(original, |entries| {
        let mut entry = take_recent_workspace(entries, path)
            .map(|(_, entry)| entry)
            .unwrap_or_else(|| json!({"pinned":false}));
        entry["path"] = json!(path);
        entry["name"] = json!(workspace_display_name(path));
        entry["lastOpenedAt"] = json!(unix_millis()?);
        entries.insert(0, entry);
        entries.truncate(10);
        Ok(())
    })
}

pub(super) fn note_recent_workspace_impl(
    db_path: &Path,
    path: &str,
) -> Result<AppSettingsResult, String> {
    let path = path.trim();
    if path.is_empty() {
        return Err("工作区路径不能为空".into());
    }
    update_at(db_path, |original| merge_recent_workspace(original, path))
}

pub fn note_recent_workspace(path: String) -> Result<AppSettingsResult, String> {
    note_recent_workspace_impl(&app_db_path()?, &path)
}

pub fn change_recent_workspace(change: RecentWorkspaceChange) -> Result<AppSettingsResult, String> {
    change_recent_workspace_impl(&app_db_path()?, change)
}

fn change_recent_workspace_impl(
    db_path: &Path,
    change: RecentWorkspaceChange,
) -> Result<AppSettingsResult, String> {
    update_at(db_path, |original| {
        edit_list(original, |entries| {
            let (path, pinned) = match change {
                RecentWorkspaceChange::Pin { path, pinned } => (path, Some(pinned)),
                RecentWorkspaceChange::Remove { path } => (path, None),
            };
            let path = path.trim();
            if path.is_empty() {
                return Err("工作区路径不能为空".into());
            }
            let existing = take_recent_workspace(entries, path);
            if let Some(pinned) = pinned {
                let (position, mut entry) = existing.ok_or("该项目已从最近项目列表移除")?;
                entry["pinned"] = json!(pinned);
                entries.insert(position, entry);
            }
            Ok(())
        })
    })
}

// Older clients replace the entire list.
pub(super) fn set_recent_workspaces_impl(
    db_path: &Path,
    workspaces_json: &str,
) -> Result<AppSettingsResult, String> {
    let parsed: Value = serde_json::from_str(workspaces_json)
        .map_err(|err| format!("recentWorkspaces 不是合法 JSON: {err}"))?;
    let arr = parsed
        .as_array()
        .ok_or_else(|| "recentWorkspaces 必须是数组".to_string())?;

    let now = unix_millis()?;
    let mut normalized: Vec<Value> = Vec::new();
    for raw in arr.iter().take(10) {
        let Some(obj) = raw.as_object() else {
            continue;
        };
        let Some(raw_path) = obj.get("path").and_then(|p| p.as_str()) else {
            continue;
        };
        let path = raw_path.trim();
        if path.is_empty() {
            continue;
        }
        let name = obj
            .get("name")
            .and_then(|n| n.as_str())
            .filter(|n| !n.trim().is_empty())
            .map(|n| n.to_string())
            .unwrap_or_else(|| workspace_display_name(path));
        let last_opened_at = obj
            .get("lastOpenedAt")
            .and_then(|v| v.as_i64())
            .unwrap_or(now);
        let pinned = obj.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false);
        normalized.push(serde_json::json!({
            "path": path,
            "name": name,
            "lastOpenedAt": last_opened_at,
            "pinned": pinned,
        }));
    }

    update_at(db_path, |original| {
        edit_list(original, |entries| {
            *entries = normalized;
            Ok(())
        })
    })
}

pub fn set_recent_workspaces(workspaces_json: String) -> Result<AppSettingsResult, String> {
    set_recent_workspaces_impl(&app_db_path()?, &workspaces_json)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_helpers::TestWorkspace;
    use std::fs;

    #[test]
    fn reopening_consolidates_old_aliases_and_preserves_a_pin() {
        let fixture = TestWorkspace::new("recent-alias");
        let project = fixture.file_path("中文 Project");
        fs::create_dir(&project).unwrap();
        let original = project.to_str().unwrap();
        let alias = format!("{}/", original.replace(std::path::MAIN_SEPARATOR, "/"));
        let settings = json!({"recentWorkspaces":[
            {"path": original, "pinned": false, "extra": 1},
            {"path": "/unrelated"},
            {"path": alias, "pinned": true}
        ]});
        let saved = merge_recent_workspace(Some(&settings.to_string()), &alias).unwrap();
        let saved: Value = serde_json::from_str(&saved).unwrap();
        let list = saved["recentWorkspaces"].as_array().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0]["path"], alias);
        assert_eq!(list[0]["pinned"], true);
        assert_eq!(list[0]["extra"], 1);
        assert_eq!(list[1]["path"], "/unrelated");
    }

    #[test]
    fn unpinning_an_old_alias_does_not_repin_the_project_on_reopen() {
        let fixture = TestWorkspace::new("recent-pin");
        let db = fixture.file_path("settings.sqlite");
        let old = json!([
            {"path":"/unrelated"},
            {"path":"/project", "pinned":false},
            {"path":"/project/", "pinned":true}
        ]);
        set_recent_workspaces_impl(&db, &old.to_string()).unwrap();
        let list = |saved: AppSettingsResult| {
            let json: Value = serde_json::from_str(&saved.settings_json.unwrap()).unwrap();
            json["recentWorkspaces"].as_array().unwrap().clone()
        };
        let change = RecentWorkspaceChange::Pin {
            path: "/project/".into(),
            pinned: false,
        };
        let edited = list(change_recent_workspace_impl(&db, change).unwrap());
        assert_eq!(edited.len(), 2);
        assert_eq!(edited[0]["path"], "/unrelated");
        assert_eq!(edited[1]["pinned"], false);
        let reopened = list(note_recent_workspace_impl(&db, "/project").unwrap());
        assert_eq!(reopened[0]["pinned"], false);
        let remove = RecentWorkspaceChange::Remove {
            path: "/project/".into(),
        };
        let remaining = list(change_recent_workspace_impl(&db, remove).unwrap());
        assert_eq!(remaining, vec![reopened[1].clone()]);
    }

    #[test]
    fn case_aliases_require_an_existing_identical_directory() {
        let fixture = TestWorkspace::new("recent-case");
        let first = fixture.file_path("项目 Alpha");
        let second = fixture.file_path("项目 alpha");
        let equivalent =
            || recent_paths_equivalent(first.to_str().unwrap(), second.to_str().unwrap());
        assert!(!equivalent());
        fs::write(&first, "file").unwrap();
        assert!(!equivalent());
        fs::remove_file(&first).unwrap();
        fs::create_dir(&first).unwrap();
        let alias = second.is_dir();
        if !alias {
            fs::create_dir(&second).unwrap();
        }
        assert_eq!(
            equivalent(),
            alias && cfg!(any(windows, target_os = "macos"))
        );
        #[cfg(unix)]
        {
            assert!(!recent_paths_equivalent("/alpha\\beta", "/alpha/beta"));
            assert_eq!(workspace_display_name("/alpha\\beta"), "alpha\\beta");
        }
    }
}
