use codepapr_core::{db, shared::run_blocking_workspace_task};
use serde::Serialize;
use std::sync::Arc;

use crate::app_market_install::AppData;
use crate::papr_runtime::permission::AppPermissionSettings;
use crate::papr_runtime::{app_context, manifest, permission};

async fn with_storage<T: Send + 'static>(
    app_id: String,
    capability: &'static str,
    operation: impl FnOnce(&str, &str) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let data = AppData::for_id(&app_id);
    let ctx = {
        let _access = data.access()?;
        app_context::get(&app_id)?
    };
    // Queue in mount order without tying up the UI, database workers or the
    // publication gate. Keep the turn until the worker actually finishes.
    let turn = ctx.storage.clone().lock_owned().await;
    run_blocking_workspace_task(move || {
        let _turn = turn;
        let _access = data.access()?;
        if !Arc::ptr_eq(&ctx.storage, &app_context::get(&app_id)?.storage) {
            return Err("应用已切换工作区或重新挂载，请重试".into());
        }
        let manifest = manifest::get_manifest(&app_id)?;
        permission::check_permission(&manifest, &app_id, capability)?;
        operation(&ctx.workspace_path, &app_id)
    })
    .await
}

#[cfg(test)]
mod tests;

#[tauri::command]
pub async fn papr_storage_get(app_id: String, key: String) -> Result<Option<String>, String> {
    with_storage(app_id, "storage:read", move |ws, id| {
        db::papr_storage_get(ws, id, &key)
    })
    .await
}

#[tauri::command]
pub async fn papr_storage_set(app_id: String, key: String, value: String) -> Result<(), String> {
    with_storage(app_id, "storage:write", move |ws, id| {
        db::papr_storage_set(ws, id, &key, &value)
    })
    .await
}

#[tauri::command]
pub async fn papr_storage_delete(app_id: String, key: String) -> Result<(), String> {
    with_storage(app_id, "storage:write", move |ws, id| {
        db::papr_storage_delete(ws, id, &key)
    })
    .await
}

#[tauri::command]
pub async fn papr_storage_keys(app_id: String) -> Result<Vec<String>, String> {
    with_storage(app_id, "storage:read", db::papr_storage_keys).await
}

/// app_publish 追加结果：seq 供事件排序，ts 供 UI 展示。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PaprInboxAppendResult {
    pub seq: u64,
    pub ts: i64,
}

/// 原子追加一条事件到 app 的 inbox 频道（agent 工具 app_publish 的数据面）。
/// 每个应用的数据库通过 BEGIN IMMEDIATE 保证并发追加时序号不重复。
#[tauri::command]
pub async fn papr_inbox_append(
    app_id: String,
    channel: String,
    payload: serde_json::Value,
    cap: Option<usize>,
) -> Result<PaprInboxAppendResult, String> {
    let (seq, ts) = with_storage(app_id, "storage:write", move |ws, id| {
        db::papr_inbox_append(ws, id, &channel, &payload.to_string(), cap)
    })
    .await?;
    Ok(PaprInboxAppendResult { seq, ts })
}

#[tauri::command]
pub fn papr_get_manifest(
    app_id: String,
) -> Result<crate::papr_runtime::manifest::PaprManifest, String> {
    crate::papr_runtime::manifest::get_manifest(&app_id)
}

#[tauri::command]
pub async fn papr_get_app_settings() -> Result<AppPermissionSettings, String> {
    run_blocking_workspace_task(permission::get_app_settings).await
}

#[tauri::command]
pub async fn papr_set_app_settings(
    settings: permission::PermissionEdit,
) -> Result<Option<AppPermissionSettings>, String> {
    run_blocking_workspace_task(move || permission::set_app_settings(settings)).await
}
