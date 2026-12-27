//! Async settings calls already schedule their own blocking work. Route all
//! synchronous SQLite access, including first-open migrations, off the RPC loop.
use super::{json_ok, params::*, ServerContext};
use codepapr_core::db;
use serde_json::{json, Value};
use std::sync::Arc;

mod sessions;

pub(super) async fn handle(
    ctx: &Arc<ServerContext>,
    method: &str,
    mut params: Value,
) -> Result<Value, String> {
    match method {
        "db/saveSettings" => json_ok(
            db::save_app_settings_checked(
                take_string(&mut params, "settingsJson")?,
                optional(&params, "expectedRevision")?,
            )
            .await?,
        ),
        "db/loadCharacters" => json_ok(db::load_app_characters().await?),
        "db/saveCharacters" => {
            let expected_revision = opt_i64(&params, "expectedRevision")
                .ok_or("expectedRevision must be an integer")?;
            json_ok(
                db::save_app_characters(
                    take_string(&mut params, "charactersJson")?,
                    expected_revision,
                )
                .await?,
            )
        }
        "db/loadCharacterActivity" => json_ok(db::load_character_activity().await?),
        "db/saveCharacterActivity" => {
            let expected_revision = opt_i64(&params, "expectedRevision")
                .ok_or("expectedRevision must be an integer")?;
            let revision = db::save_character_activity(
                take_string(&mut params, "activityJson")?,
                expected_revision,
            )
            .await?;
            Ok(json!({ "revision": revision }))
        }
        "db/settingsSaveState" => Ok(json!({
            "epoch": db::settings_save_epoch(),
            "requests": db::settings_save_requests(),
        })),
        _ => {
            let ctx = Arc::clone(ctx);
            let method = method.to_owned();
            codepapr_core::shared::run_blocking_workspace_task(move || {
                blocking(&ctx, &method, params)
            })
            .await
        }
    }
}

fn ack() -> Result<Value, String> {
    Ok(json!({ "ok": true }))
}

fn blocking(ctx: &Arc<ServerContext>, method: &str, mut params: Value) -> Result<Value, String> {
    match method {
        "db/loadSettings" => json_ok(db::load_app_settings_from_vault(Some(&*ctx.secrets))?),
        "db/noteRecentWorkspace" => {
            json_ok(db::note_recent_workspace(require_string(&params, "path")?)?)
        }
        "db/setRecentWorkspaces" => match optional(&params, "change")? {
            Some(change) => json_ok(db::change_recent_workspace(change)?),
            None => json_ok(db::set_recent_workspaces(take_string(
                &mut params,
                "workspacesJson",
            )?)?),
        },
        "db/loadProjectState" => json_ok(db::load_project_state(require_workspace(ctx, &params)?)?),
        "db/saveProjectState" => {
            let workspace = require_workspace(ctx, &params)?;
            let state = take_string(&mut params, "stateJson")?;
            let purge = opt_bool(&params, "purgeDeletedContent");
            let return_state = opt_bool(&params, "returnState").unwrap_or(true);
            let saved = db::save_project_state(workspace, state, purge)?;
            // Desktop saves only need an acknowledgement, not a full snapshot round trip.
            if return_state {
                json_ok(saved)
            } else {
                ack()
            }
        }
        "db/aggregateToolUsage" => {
            json_ok(db::aggregate_tool_usage(require_workspace(ctx, &params)?)?)
        }
        "db/aggregateSessionRuntime" => json_ok(db::aggregate_session_runtime(require_workspace(
            ctx, &params,
        )?)?),
        "db/projectMemoryRetry" => {
            use codepapr_core::db::project_memory_retry::{process, RetryRequest};
            let workspace = require_workspace(ctx, &params)?;
            let request: RetryRequest = serde::Deserialize::deserialize(&params["request"])
                .map_err(|err| format!("Invalid project memory retry request: {err}"))?;
            json_ok(process(&workspace, request)?)
        }
        "db/saveProjectMeta" => {
            db::save_project_meta(
                require_workspace(ctx, &params)?,
                require_string(&params, "key")?,
                take_string(&mut params, "value")?,
            )?;
            ack()
        }
        "db/retryProjectMeta" => {
            let workspace = require_workspace(ctx, &params)?;
            let key = require_string(&params, "key")?;
            let retry = params.get_mut("retry").ok_or("Missing retry")?;
            let expected = match retry.get("expected") {
                Some(Value::Null) => None,
                Some(Value::String(_)) => Some(take_string(retry, "expected")?),
                _ => return Err("retry.expected must be a string or null".into()),
            };
            db::retry_project_meta(workspace, key, take_string(retry, "value")?, expected)?;
            ack()
        }
        "db/loadProjectMeta" => json_ok(db::load_project_meta(
            require_workspace(ctx, &params)?,
            require_string(&params, "key")?,
        )?),
        "db/loadAllProjectMeta" => {
            json_ok(db::load_all_project_meta(require_workspace(ctx, &params)?)?)
        }
        "db/saveProjectgraphCache" => {
            let cache = take_string(&mut params, "cacheData")
                .or_else(|_| take_string(&mut params, "cacheJson"))?;
            db::save_projectgraph_cache(require_workspace(ctx, &params)?, cache)?;
            ack()
        }
        "db/loadProjectgraphCache" => json_ok(db::load_projectgraph_cache(require_workspace(
            ctx, &params,
        )?)?),
        "db/cacheGet" => json_ok(db::cache_get(require_string(&params, "key")?)?),
        "db/cacheSet" => {
            db::cache_set(
                require_string(&params, "key")?,
                take_string(&mut params, "value")?,
                opt_i64(&params, "ttlMs"),
            )?;
            ack()
        }
        "db/cacheRemove" => {
            db::cache_remove(require_string(&params, "key")?)?;
            ack()
        }
        "db/paprStorageGet" => json_ok(db::papr_storage_get(
            &require_workspace(ctx, &params)?,
            &require_string(&params, "appId")?,
            &require_string(&params, "key")?,
        )?),
        "db/paprStorageSet" => {
            db::papr_storage_set(
                &require_workspace(ctx, &params)?,
                &require_string(&params, "appId")?,
                &require_string(&params, "key")?,
                &take_string(&mut params, "value")?,
            )?;
            ack()
        }
        "db/paprStorageDelete" => {
            db::papr_storage_delete(
                &require_workspace(ctx, &params)?,
                &require_string(&params, "appId")?,
                &require_string(&params, "key")?,
            )?;
            ack()
        }
        "db/paprStorageKeys" => json_ok(db::papr_storage_keys(
            &require_workspace(ctx, &params)?,
            &require_string(&params, "appId")?,
        )?),
        "db/paprInboxAppend" => {
            let payload = &params["payload"];
            json_ok(db::papr_inbox_append(
                &require_workspace(ctx, &params)?,
                &require_string(&params, "appId")?,
                &require_string(&params, "channel")?,
                &payload.to_string(),
                opt_usize(&params, "cap"),
            )?)
        }
        "db/paprLoadPermissionSettings" => json_ok(db::papr_load_permission_settings()?),
        "db/paprSavePermissionSettings" => {
            db::papr_save_permission_settings(&take_string(&mut params, "settingsJson")?)?;
            ack()
        }
        _ => sessions::handle(ctx, method, params),
    }
}
