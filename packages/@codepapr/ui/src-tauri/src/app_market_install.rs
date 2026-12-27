use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use crate::app_runtime::{is_unservable_app_file, is_valid_app_id};
use crate::papr_runtime;
use serde::Deserialize;

mod access;
mod update;
pub(crate) use access::AppData;
use codepapr_core::shared::run_blocking_workspace_task;
use update::{prepare, publish};

// Serialize the short publish/delete phase, leaving download and staging independent.
static APP_CHANGES: Mutex<()> = Mutex::new(());

fn install_target(workspace: Option<&str>, scope: &str, id: &str) -> Result<PathBuf, String> {
    match scope {
        "global" => Ok(codepapr_core::db::global_apps_dir()?.join(id)),
        "workspace" => {
            let ws = workspace
                .filter(|value| !value.is_empty())
                .ok_or_else(|| "workspace_path is required for workspace scope".to_string())?;
            Ok(codepapr_core::shared::canonical_workspace(ws)?
                .join(".CodePapr/apps")
                .join(id))
        }
        _ => Err(format!("invalid app scope: {scope}")),
    }
}

fn valid_relative_path(path: &str) -> bool {
    !path.is_empty()
        && !path.contains(['\\', ':'])
        && Path::new(path).components().all(|part| {
            matches!(
                part,
                std::path::Component::Normal(_) | std::path::Component::CurDir
            )
        })
}

#[derive(Debug, Deserialize)]
pub struct AppInstallFileItem {
    pub relative_path: String,
    #[serde(deserialize_with = "decode_content")]
    pub content: Vec<u8>,
}

// Keep the original string wire format, with a compact alternative for non-UTF-8 assets.
fn decode_content<'de, D: serde::Deserializer<'de>>(input: D) -> Result<Vec<u8>, D::Error> {
    use base64::{engine::general_purpose::STANDARD, Engine};

    #[derive(Deserialize)]
    #[serde(untagged)]
    enum Content {
        Text(String),
        Binary { base64: String },
    }

    match Content::deserialize(input)? {
        Content::Text(text) => Ok(text.into_bytes()),
        Content::Binary { base64 } => STANDARD.decode(base64).map_err(serde::de::Error::custom),
    }
}

#[tauri::command]
pub async fn papr_install_app_files(
    workspace_path: Option<String>,
    scope: String,
    app_id: String,
    files: Vec<AppInstallFileItem>,
) -> Result<String, String> {
    run_blocking_workspace_task(move || install_app_files(workspace_path, scope, app_id, files))
        .await
}

fn install_app_files(
    workspace_path: Option<String>,
    scope: String,
    app_id: String,
    files: Vec<AppInstallFileItem>,
) -> Result<String, String> {
    // D-1：安装入口收紧 kebab-case（与 TS app_render/app_publish 同一正则）。
    // appId 是 URL host：大写会被引擎小写化（装完即 404），空格/点生成畸形 origin。
    if !crate::app_runtime::is_valid_app_id_strict(&app_id) {
        return Err(format!(
            "非法的应用 id '{app_id}'：必须是 kebab-case（小写字母/数字/连字符，以字母或数字开头，最长 63 字符）"
        ));
    }

    let target_dir = install_target(workspace_path.as_deref(), &scope, &app_id)?;
    let data = AppData::for_id(&app_id);
    let _job = data.try_package_operation()?;
    let transaction = prepare(&target_dir)?;
    let manifest = install_into_staging(&transaction.path().join("next"), &files)?;

    let _guard = APP_CHANGES.lock().unwrap_or_else(|err| err.into_inner());
    stop_existing_backend(&target_dir)?;
    // 初次安装项目副本会遮住原来的全局应用。必须在写入 manifest 前
    // 解析旧目录，只停止当前项目启动的实例，保留其他项目的共享后端。
    if let Some(ws) = workspace_path.as_deref().filter(|_| scope == "workspace") {
        let previous = codepapr_core::db::resolve_app_dir(ws, &app_id)?;
        if previous != target_dir {
            papr_runtime::services::stop_app_backend_processes(&previous, Some(ws))?;
        }
    }
    change_installation(&app_id, &target_dir, Some(manifest), || {
        publish(transaction, &target_dir)
    })?;
    Ok(target_dir.to_string_lossy().into_owned())
}

fn install_into_staging(
    staging: &Path,
    files: &[AppInstallFileItem],
) -> Result<papr_runtime::manifest::PaprManifest, String> {
    let canonical_base = staging
        .canonicalize()
        .map_err(|err| format!("获取临时安装目录规范路径失败: {err}"))?;

    for file in files {
        let rel = file.relative_path.trim_start_matches('/');
        if rel.is_empty()
            || rel.contains("..")
            || rel.contains('\\')
            || rel == "__papr_sdk.js"
            || rel.ends_with("/__papr_sdk.js")
            || is_unservable_app_file(rel)
        {
            continue;
        }
        if !valid_relative_path(rel) {
            return Err(format!("无效的安装路径: {rel}"));
        }
        let dest = staging.join(rel);
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|err| format!("创建子目录失败: {err}"))?;
            let canonical_parent = parent
                .canonicalize()
                .map_err(|err| format!("校验子目录失败: {err}"))?;
            if !canonical_parent.starts_with(&canonical_base) {
                return Err("path traversal blocked in installation".to_string());
            }
        }
        fs::write(&dest, &file.content)
            .map_err(|err| format!("写入文件 {} 失败: {err}", dest.display()))?;
    }

    let (manifest, _) = papr_runtime::manifest::read_app_manifest(staging)?;
    let entry = manifest.entry.as_deref().unwrap_or("index.html");
    if !valid_relative_path(entry) || !staging.join(entry).is_file() {
        return Err(format!("安装包缺少有效入口文件 {entry}"));
    }
    Ok(manifest)
}

#[tauri::command]
pub async fn papr_uninstall_app(
    workspace_path: Option<String>,
    scope: String,
    app_id: String,
    remove_data: bool,
) -> Result<(), String> {
    run_blocking_workspace_task(move || uninstall_app(workspace_path, scope, app_id, remove_data))
        .await
}

fn uninstall_app(
    workspace_path: Option<String>,
    scope: String,
    app_id: String,
    remove_data: bool,
) -> Result<(), String> {
    if !is_valid_app_id(&app_id) {
        return Err("invalid app id".to_string());
    }
    let target = install_target(workspace_path.as_deref(), &scope, &app_id)?;
    remove_installation(&app_id, &target, remove_data)
}

fn active_workspace(id: &str, target: &Path) -> Option<String> {
    let ctx = papr_runtime::app_context::get(id).ok()?;
    let dir = codepapr_core::db::resolve_app_dir(&ctx.workspace_path, id).ok()?;
    (dir == target
        || matches!((dir.canonicalize(), target.canonicalize()), (Ok(a), Ok(b)) if a == b))
    .then_some(ctx.workspace_path)
}

fn change_installation(
    id: &str,
    target: &Path,
    next: Option<papr_runtime::manifest::PaprManifest>,
    change: impl FnOnce() -> Result<(), String>,
) -> Result<(), String> {
    // Backend shutdown may require callbacks. Only exclude SDK operations
    // during the actual swap and the corresponding registration change.
    let data = AppData::for_id(id);
    let _publishing = data.begin_change();
    let previous = active_workspace(id, target);
    let result = change();
    if result.is_ok() && next.is_some() {
        // A first local install can now shadow the global copy.
        if let Some(ws) = active_workspace(id, target) {
            crate::app_runtime::apply_installation_change(id, Some(&ws), next);
        }
    } else if result.is_ok() || !target.join("manifest.json").is_file() {
        // An uninstall or incomplete rollback may have uncovered another
        // installation. Never forward the old view's next save to that copy.
        if let Some(ws) = previous {
            crate::app_runtime::apply_installation_change(id, Some(&ws), None);
        }
    }
    result
}

fn stop_existing_backend(target: &Path) -> Result<bool, String> {
    match target.symlink_metadata() {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(err.to_string()),
        Ok(metadata) if !metadata.is_dir() => Err("应用路径不是普通目录，已停止操作".into()),
        Ok(_) => {
            papr_runtime::services::stop_app_backend_processes(target, None)?;
            Ok(true)
        }
    }
}

pub(crate) fn remove_installation(
    id: &str,
    target: &Path,
    remove_data: bool,
) -> Result<(), String> {
    let data = AppData::for_id(id);
    let _job = data.try_package_operation()?;
    let _guard = APP_CHANGES.lock().unwrap_or_else(|err| err.into_inner());
    let installed = stop_existing_backend(target)?;
    change_installation(id, target, None, || {
        if !installed {
            return Ok(());
        }
        if remove_data {
            fs::remove_dir_all(target).map_err(|err| format!("删除应用目录失败: {err}"))
        } else {
            // Publish an empty app with the same data preservation and rollback
            // guarantees as a normal update.
            publish(prepare(target)?, target)
        }
    })
}

#[cfg(test)]
mod update_tests;

#[cfg(test)]
mod tests;
