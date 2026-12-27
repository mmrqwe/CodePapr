//! SQLite persistence for app settings and project state.
//!
//! Three database locations:
//! - **App DB** (`~/.codepapr/codepapr.sqlite`): global UI settings
//! - **Project DB** (`<workspace>/.CodePapr/project.sqlite`): per-workspace state + ProjectGraph cache
//! - **Papr App DB** (`<appDir>/db.sqlite`): per-app key-value storage backing
//!   `papr.db`. Lives next to the app's `manifest.json` — workspace install at
//!   `<workspace>/.CodePapr/apps/<appId>/`, global install at `~/.codepapr/apps/<appId>/`.
//!   A leftover workspace folder without `manifest.json` must not steal a global plugin.
//!
//! This module is pure Rust (rusqlite); no FFI, so unsafe is forbidden.

#![forbid(unsafe_code)]

use crate::shared::{canonical_workspace, home_dir, unix_millis};
use rusqlite::functions::FunctionFlags;
use rusqlite::Connection;
use std::fs;
use std::path::{Path, PathBuf};

mod access_policy;
mod app_settings;
mod cache;
mod character_voices;
mod characters;
mod checkpoints;
mod compaction;
mod connection;
mod context_surface;
mod desktop_delete;
mod legacy_project;
mod message_history;
mod papr_permissions;
mod papr_storage;
pub mod project_memory_retry;
mod project_metadata;
mod project_paths;
mod project_state;
mod recent_workspaces;
mod restore_history;
mod schema;
mod session_characters;
mod session_cleanup;
mod session_context;
mod session_messages;
mod session_snapshot;
mod sessions;
mod settings_access;
mod settings_secrets;
mod startup;
mod usage;

// Preserve the public db::* paths used by the desktop, host and CLI.
pub use access_policy::{load_external_access_policy, ExternalAccessPolicy};
pub use app_settings::{
    load_app_settings, save_app_settings, save_app_settings_checked, settings_save_epoch,
    settings_save_requests, wait_for_settings_save_epoch, wait_for_settings_save_requests,
    AppSettingsResult,
};
pub use cache::{
    cache_get, cache_remove, cache_set, load_projectgraph_cache, save_projectgraph_cache,
};
pub use character_voices::{
    load_character_voice_roster, with_character_voice_roster, CharacterVoiceRoster,
};
pub use characters::{
    load_app_characters, load_character_activity, save_app_characters, save_character_activity,
    AppCharactersResult, CharacterActivityResult,
};
pub use checkpoints::{
    delete_checkpoint_by_message, delete_checkpoints_for_session, load_checkpoint_records,
    save_checkpoint_record, CheckpointRecord,
};
pub use compaction::{
    commit_context_compaction, load_context_compactions, mark_context_compaction_failed,
    CompactionCommitInput, CompactionFailureInput, ContextCompactionResult,
};
pub use connection::inspect_project_schema;
pub use context_surface::{
    discard_context_surfaces_from_generation, load_context_surface, save_context_surface,
    ContextSurfaceNodeInput, ContextSurfaceNodeResult, ContextSurfaceResult,
};
pub use desktop_delete::{delete_desktop_session, DesktopDeleteGuard};
pub use message_history::{
    load_all_session_messages, load_session_messages, save_message_batch, AllMessagesResult,
    MessageListResult,
};
pub use papr_permissions::{
    papr_load_permission_settings, papr_replace_permission_settings, papr_save_permission_settings,
};
pub use papr_storage::{
    global_apps_dir, papr_inbox_append, papr_storage_delete, papr_storage_get, papr_storage_keys,
    papr_storage_set, resolve_app_dir,
};
pub use project_metadata::{
    load_all_project_meta, load_project_meta, retry_project_meta, save_project_meta,
    ProjectMetaResult,
};
pub use project_state::{load_project_state, save_project_state, ProjectStateResult};
pub use recent_workspaces::{
    change_recent_workspace, note_recent_workspace, set_recent_workspaces, RecentWorkspaceChange,
};
pub use restore_history::RestoreHistoryUpdate;
pub use session_characters::{clear_session_character_bindings, set_session_character};
pub use session_snapshot::{
    load_session_snapshot, save_cli_session_snapshot, save_desktop_session,
    save_desktop_session_with_restore, save_session_snapshot, SessionSnapshot,
};
pub use sessions::{
    archive_session, delete_session, load_archived_sessions, load_sessions, restore_session,
    save_session, update_session, SessionListResult,
};
pub use settings_access::{load_app_settings_from_vault, parse as parse_app_settings};
pub use settings_secrets::{
    InMemorySecretStorage, SecretStorage, FAST_KEY_ACCOUNT, MENTOR_KEY_ACCOUNT, PRIMARY_KEY_ACCOUNT,
};
pub use usage::{
    aggregate_session_runtime, aggregate_tool_usage, SessionRuntimeResult, ToolUsageEntry,
    ToolUsageResult,
};

pub(crate) use access_policy::save_external_access_policy;
pub(crate) use app_settings::with_settings_vault_recovery;

// Shared internals used by multiple database operations.
use app_settings::{app_settings_db_lock, load_app_settings_at, save_app_settings_checked_at};
use characters::read_app_characters;
use compaction::commit_context_compaction_in_transaction;
use context_surface::read_context_surface_in_snapshot;
use papr_storage::{is_valid_papr_app_id, open_papr_app_db_at};
use project_state::{
    read_project_state_value, validate_project_state_json, write_project_state_value,
};
use schema::migrate_project_db;
use session_messages::{decode_message_row, insert_session_message, row_to_message_json};
use session_snapshot::{read_session_history_version, SESSION_HISTORY_CONFLICT};
use sessions::{clear_session_context, open_session_db, session_metadata};
use settings_secrets::{
    inject_settings_secrets, normalize_model_profile_ids, settings_secret_fields,
};
use startup::maybe_startup_defense;

// ── Constants ────────────────────────────────────────────────────────

const APP_DATA_DIR: &str = ".codepapr";
const APP_DB_FILE: &str = "codepapr.sqlite";
const APP_SETTINGS_KEY: &str = "ui.settings";
const SETTINGS_VAULT_PENDING_KEY: &str = "ui.settings.vaultPending";
const APP_CHARACTERS_KEY: &str = "ui.characters";
const CHARACTER_ACTIVITY_KEY: &str = "ui.characterActivity";
const PAPR_APP_PERMISSION_SETTINGS_KEY: &str = "papr.appPermissionSettings";
const EXTERNAL_ACCESS_POLICY_KEY: &str = "fs.externalAccessPolicy";
const PROJECT_STORAGE_DIR: &str = ".CodePapr";
const PROJECT_DB_FILE: &str = "project.sqlite";
/// 当前 project.sqlite schema 版本。已达此版本的连接跳过全量 DDL 批。
const PROJECT_SCHEMA_VERSION: i64 = session_characters::MIGRATION_VERSION;
const MEMORY_LEDGER_MIGRATION_VERSION: i64 = 9;
const PAPR_APP_DB_FILE: &str = "db.sqlite";
pub(crate) const PAPR_INBOX_DEFAULT_CAP: usize = 200;
const PROJECT_STATE_KEY: &str = "project.state";
const LEGACY_PROJECT_FILE: &str = ".CodePapr/project.json";
const LEGACY_STATE_FILE: &str = ".CodePapr/state.json";
const MAX_SETTINGS_JSON_BYTES: usize = 200_000;
const MAX_CHARACTERS_JSON_BYTES: usize = 50_000_000;
const MAX_CHARACTER_ACTIVITY_JSON_BYTES: usize = 2_000_000;
// Only for reading a legacy workspace file. SQLite snapshots grow with chat history.
const MAX_LEGACY_STATE_FILE_BYTES: usize = 20_000_000;

// ── App DB helpers ───────────────────────────────────────────────────

pub(crate) fn app_db_path() -> Result<PathBuf, String> {
    let data_dir = home_dir()?.join(APP_DATA_DIR);
    fs::create_dir_all(&data_dir).map_err(|err| format!("创建数据目录失败: {err}"))?;
    Ok(data_dir.join(APP_DB_FILE))
}

fn open_app_db_at(db_path: &Path) -> Result<Connection, String> {
    let conn = Connection::open(db_path)
        .map_err(|err| format!("打开配置数据库 {} 失败: {err}", db_path.display()))?;
    connection::enable_wal(&conn)?;
    conn.execute_batch(
        "PRAGMA secure_delete = ON;
         PRAGMA foreign_keys = ON;
         CREATE TABLE IF NOT EXISTS settings (
           key TEXT PRIMARY KEY,
           value TEXT NOT NULL,
           data_type TEXT DEFAULT 'string',
           updated_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS cache (
           key   TEXT PRIMARY KEY,
           value TEXT NOT NULL,
           expires_at INTEGER,
           created_at INTEGER NOT NULL
         );
         CREATE TABLE IF NOT EXISTS character_voice_tombstones (
           character_id TEXT PRIMARY KEY,
           retired_at INTEGER NOT NULL
         );",
    )
    .map_err(|err| format!("初始化配置表失败: {err}"))?;

    Ok(conn)
}

fn open_app_db() -> Result<(Connection, PathBuf), String> {
    let db_path = app_db_path()?;
    let conn = open_app_db_at(&db_path)?;
    Ok((conn, db_path))
}

// ── Project DB helpers ───────────────────────────────────────────────

fn project_db_path(workspace_path: &str) -> Result<(PathBuf, PathBuf), String> {
    let workspace = canonical_workspace(workspace_path)?;
    let path = project_paths::checked_db_path(&workspace, true)?;
    Ok((workspace, path))
}

fn open_project_db(workspace_path: &str) -> Result<(Connection, PathBuf, PathBuf), String> {
    let (workspace, db_path) = project_db_path(workspace_path)?;
    let flags = rusqlite::OpenFlags::default() | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW;
    let conn = Connection::open_with_flags(&db_path, flags)
        .map_err(|err| format!("打开项目状态数据库 {} 失败: {err}", db_path.display()))?;
    // An older binary must not run maintenance or writes on a newer schema.
    let version = connection::project_version(&conn)?;
    connection::enable_wal(&conn)?;
    conn.execute_batch(
        "PRAGMA secure_delete = ON;
         PRAGMA foreign_keys = ON;",
    )
    .map_err(|err| format!("设置项目数据库 PRAGMA 失败: {err}"))?;
    register_unicode_lower(&conn)?;

    // schema 已是当前版本：跳过全量 CREATE TABLE IF NOT EXISTS 批（每命令固定开销）。
    if version < PROJECT_SCHEMA_VERSION {
        migrate_project_db(&conn, &workspace)?;
        connection::project_version(&conn)?;
    }

    maybe_startup_defense(&conn, &db_path)?;
    session_cleanup::finish(&conn);
    Ok((conn, workspace, db_path))
}

/// Headless readers may reach project memory before the first project DB open.
/// Only an existing legacy database needs migration; an empty workspace stays untouched.
pub(crate) fn migrate_existing_legacy_project_memory(workspace: &Path) -> Result<bool, String> {
    let path = project_paths::checked_db_path(workspace, false)?;
    match fs::symlink_metadata(&path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return Err("Invalid project database for memory migration".into()),
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(err) => return Err(format!("Could not access project database: {err}")),
    }
    let flags = rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NOFOLLOW;
    let conn = Connection::open_with_flags(&path, flags)
        .map_err(|err| format!("Could not open project database for memory migration: {err}"))?;
    let version = connection::project_version(&conn)?;
    if version >= MEMORY_LEDGER_MIGRATION_VERSION {
        return Ok(false);
    }
    drop(conn);
    let workspace = workspace.to_str().ok_or("Invalid project memory path")?;
    open_project_db(workspace)?;
    Ok(true)
}

fn register_unicode_lower(conn: &Connection) -> Result<(), String> {
    conn.create_scalar_function(
        "unicode_lower",
        1,
        FunctionFlags::SQLITE_UTF8 | FunctionFlags::SQLITE_DETERMINISTIC,
        |ctx| {
            let text: String = ctx.get(0)?;
            Ok(text.to_lowercase())
        },
    )
    .map_err(|err| format!("注册 unicode_lower 失败: {err}"))
}

// ── Tests ────────────────────────────────────────────────────────────

#[cfg(test)]
use app_settings::{
    prepare_settings_secrets, save_app_settings_at, stage_settings_secrets, wait_for_epoch,
    write_app_settings,
};
#[cfg(test)]
use characters::{read_character_activity, write_app_characters, write_character_activity};
#[cfg(test)]
use message_history::replace_session_messages;
#[cfg(test)]
use papr_storage::open_papr_app_db;
#[cfg(test)]
use project_state::{purge_project_state_deleted_content, should_compact_project_state};
#[cfg(test)]
use recent_workspaces::{
    merge_recent_workspace, note_recent_workspace_impl, recent_paths_equivalent,
    set_recent_workspaces_impl,
};
#[cfg(test)]
use rusqlite::{params, TransactionBehavior};
#[cfg(test)]
use schema::{
    init_project_schema, migrate_project_db_v10, migrate_project_db_v9, render_memory_md_seed,
};
#[cfg(test)]
use sessions::{query_sessions, write_session_metadata};
#[cfg(test)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(test)]
use std::time::{Duration, Instant};

#[cfg(test)]
mod integrity_tests;
#[cfg(test)]
mod session_cleanup_tests;
#[cfg(test)]
mod tests;
