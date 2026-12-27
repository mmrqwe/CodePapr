use std::sync::Arc;
use serde_json::{json, Value};
use codepapr_core::db::{InMemorySecretStorage, SecretStorage};
use codepapr_core::events::SharedEventSink;
use codepapr_core::lsp::LspBatchSymbolInput;
mod db;
mod mcp;
mod params;
mod search;
mod shell;
mod task;
use params::*;
use codepapr_core::workspace_fs::stats::StatsProgressCallback;
use crate::memory_write::MemoryWriteLeases;

pub struct ServerContext {
    pub shutdown: tokio::sync::watch::Sender<bool>,
    pub default_workspace: Option<String>,
    pub event_sink: SharedEventSink,
    pub secrets: Arc<InMemorySecretStorage>,
    memory_writes: MemoryWriteLeases,
    queue: crate::tasks::Queue,
}

impl ServerContext {
    pub fn new(default_workspace: Option<String>, event_sink: SharedEventSink) -> Self {
        Self {
            shutdown: tokio::sync::watch::Sender::new(false),
            default_workspace,
            event_sink,
            secrets: Arc::new(InMemorySecretStorage::new()),
            memory_writes: MemoryWriteLeases::default(),
            queue: crate::tasks::Queue::new(),
        }
    }
}

pub async fn handle_request(
    ctx: &Arc<ServerContext>,
    client: &Arc<crate::client::ClientSession>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    match method {
        "initialize" => Ok(json!({
            "serverInfo": {
                "name": "codepapr-server",
                "version": codepapr_core::version(),
            },
            "capabilities": {
                "fs": true, "git": true, "shell": true, "lsp": true,
                "agent": true, "db": true, "snapshot": true, "mcp": true, "web": true,
                // headless harness 帧通道（harness/ping 握手是权威判定；
                // 此处仅为信息位，随 sidecar 一起构建）。
                "harness": 1,
            },
            "workspace": ctx.default_workspace,
        })),
        "ping" => Ok(json!("pong")),
        "secrets/import" => {
            if let Some(map) = params.as_object() {
                for (key, value) in map {
                    if let Some(secret) = value.as_str() {
                        ctx.secrets.set_secret(key, secret)?;
                    }
                }
            }
            Ok(json!({ "ok": true }))
        }

        // ── FS ────────────────────────────────────────────────────────────
        "fs/readMemoryFile" => {
            use codepapr_core::workspace_fs::read::{read_memory_file, read_memory_file_snapshot};
            let workspace = require_workspace(ctx, &params)?;
            let audit_log = opt_bool(&params, "auditLog").unwrap_or(false);
            let for_editor = opt_bool(&params, "forEditor").unwrap_or(false);
            if opt_bool(&params, "withRevision").unwrap_or(false) {
                if audit_log {
                    return Err("A revision is only available for .CodePapr/MEMORY.md".into());
                }
                json_ok(read_memory_file_snapshot(workspace, for_editor).await?)
            } else {
                json_ok(read_memory_file(workspace, audit_log, for_editor).await?)
            }
        }
        "fs/beginMemoryWrite" => {
            let workspace = require_workspace(ctx, &params)?;
            let deadline = opt_i64(&params, "deadlineUnixMs").filter(|value| *value > 0)
                .ok_or("deadlineUnixMs must be a positive integer")?;
            let ctx = Arc::clone(ctx);
            let lease = codepapr_core::shared::run_blocking_workspace_task(move || {
                ctx.memory_writes.begin(&workspace, deadline)
            }).await?;
            Ok(json!({"lease": lease}))
        }
        "fs/cancelMemoryWrite" => {
            let lease = require_string(&params, "lease")?;
            Ok(json!({"status": ctx.memory_writes.cancel(&lease)?}))
        }
        "fs/readTextFile" => json_ok(codepapr_core::workspace_fs::read::read_text_file(
            require_workspace(ctx, &params)?,
            require_path(&params)?,
            opt_usize(&params, "maxBytes"),
            opt_usize(&params, "startLine"),
            opt_usize(&params, "endLine"),
            opt_usize(&params, "aroundLine"),
            opt_usize(&params, "contextLines"),
        ).await?),
        "fs/readTextFilesBatch" => json_ok(codepapr_core::workspace_fs::read::read_graph_sources(
            require_workspace(ctx, &params)?,
            string_list(&params, "relativePaths")?.unwrap_or_default(),
            opt_usize(&params, "maxBytes"),
            opt_bool(&params, "digestOnly").unwrap_or(false),
        ).await?),
        "fs/readImageFile" => json_ok(codepapr_core::workspace_fs::read::read_image_file(
            require_workspace(ctx, &params)?,
            require_path(&params)?,
            opt_usize(&params, "maxBytes"),
        ).await?),
        "fs/readArtifact" => json_ok(codepapr_core::workspace_fs::read::read_artifact(
            require_workspace(ctx, &params)?,
            require_string(&params, "artifactId")?,
            opt_usize(&params, "offsetChars"),
            opt_usize(&params, "limitChars"),
        ).await?),
        "fs/writeTextFile" => {
            use codepapr_core::workspace_fs::memory_write_lease::MEMORY_WRITE_CANCELLED;
            use codepapr_core::workspace_fs::write::{
                write_text_file, write_text_file_if_unchanged, write_text_file_with_memory_lease,
            };
            let mut params = params;
            let workspace = require_workspace(ctx, &params)?;
            let path = require_path(&params)?;
            let content = take_string(&mut params, "content")?;
            let memory = pget(&params, "expectedMemory").filter(|value| !value.is_null());
            let original = pget(&params, "expectedOriginal").filter(|value| !value.is_null());
            let expected_text = |value: &Value, name: &str| match value.get("content") {
                Some(Value::Null) => Ok(None),
                Some(Value::String(text)) => Ok(Some(text.clone())),
                _ => Err(format!("{name}.content must be a string or null")),
            };
            if let Some(expectation) = original {
                if memory.is_some() {
                    return Err("expectedOriginal and expectedMemory are mutually exclusive".into());
                }
                let expected = expected_text(expectation, "expectedOriginal")?;
                json_ok(write_text_file_if_unchanged(workspace, path, content, expected).await?)
            } else if let Some(expectation) = memory {
                let expected = expected_text(expectation, "expectedMemory")?;
                let deadline_unix_ms = expectation.get("deadlineUnixMs")
                    .map(|value| value.as_i64().filter(|deadline| *deadline > 0)
                        .ok_or("expectedMemory.deadlineUnixMs must be a positive integer"))
                    .transpose()?;
                let revision = expectation.get("revision").map(|value| {
                    value.as_str().filter(|revision| revision.len() == 64 && revision.bytes().all(|byte| byte.is_ascii_hexdigit()))
                        .map(str::to_owned).ok_or("expectedMemory.revision must be a 64-character hexadecimal string")
                }).transpose()?;
                let lease = expectation.get("lease").map(|value| {
                    ctx.memory_writes.get(value.as_str().ok_or(MEMORY_WRITE_CANCELLED)?)
                }).transpose()?;
                json_ok(write_text_file_with_memory_lease(workspace, path, content, expected, revision, deadline_unix_ms, lease).await?)
            } else {
                json_ok(write_text_file(workspace, path, content).await?)
            }
        }
        "fs/deleteFile" => json_ok(codepapr_core::workspace_fs::write::delete_workspace_file_checked(
            require_workspace(ctx, &params)?,
            require_path(&params)?,
            pget(&params, "expectedOriginal").filter(|v| !v.is_null()).map(|value| {
                value.get("content").and_then(Value::as_str).map(str::to_owned)
                    .ok_or("expectedOriginal.content must be a string")
            }).transpose()?,
        ).await?),
        "fs/deleteDir" => json_ok(codepapr_core::workspace_fs::write::delete_workspace_dir(
            require_workspace(ctx, &params)?,
            require_path(&params)?,
        ).await?),
        "fs/listFiles" => json_ok(codepapr_core::workspace_fs::list::list_workspace_files_page(
            require_workspace(ctx, &params)?,
            opt_string(&params, "relativePath").or_else(|| opt_string(&params, "subPath")),
            opt_usize(&params, "maxDepth"),
            opt_bool(&params, "includeCodepaprApps"),
            optional(&params, "page")?,
        ).await?),
        "fs/search" | "fs/searchPaths" => search::handle(ctx, client, method, &params).await,
        "fs/checkExternalPath" => json_ok(codepapr_core::workspace_fs::access::check_external_path(
            require_workspace(ctx, &params)?,
            require_string(&params, "rawPath")?,
        )?),
        "fs/getExternalAccessPolicy" => json_ok(codepapr_core::workspace_fs::access::get_external_access_policy()?),
        "fs/setExternalAccessYolo" => json_ok(codepapr_core::workspace_fs::access::set_external_access_yolo(
            opt_bool(&params, "enabled").unwrap_or(false),
        )?),
        "fs/grantExternalAccess" => json_ok(codepapr_core::workspace_fs::access::grant_external_access(
            require_workspace(ctx, &params)?,
            require_string(&params, "rawPath")?,
            require_string(&params, "scope")?,
        )?),
        "fs/revokeExternalAccess" => json_ok(codepapr_core::workspace_fs::access::revoke_external_access(
            require_string(&params, "rawPath")?,
            require_string(&params, "scope")?,
        )?),
        "fs/clearExternalAccessGrants" => json_ok(codepapr_core::workspace_fs::access::clear_external_access_grants()?),
        "fs/ensureDefaultProject" => {
            let base = opt_string(&params, "baseOverride").map(std::path::PathBuf::from);
            json_ok(codepapr_core::workspace_fs::default_project::ensure_default_project(base).await?)
        }
        "fs/computeProjectStats" => {
            let ws = require_workspace(ctx, &params)?;
            let sink = Arc::clone(&ctx.event_sink);
            let progress_key = ws.clone();
            let cb: StatsProgressCallback = Arc::new(move |path, files| {
                sink.emit(
                    "project-stats-progress",
                    json!({ "workspacePath": path, "files": files, "key": progress_key }),
                );
            });
            json_ok(codepapr_core::workspace_fs::stats::compute_project_stats(ws, Some(cb)).await?)
        }
        "fs/cancelProjectStats" => {
            codepapr_core::workspace_fs::stats::cancel_project_stats(require_workspace(ctx, &params)?);
            Ok(json!({ "ok": true }))
        }
        "fs/saveChatImage" => json_ok(codepapr_core::workspace_fs::chat_images::save_chat_image(
            require_workspace(ctx, &params)?,
            require_string(&params, "mediaType")?,
            require_string(&params, "dataBase64")?,
        ).await?),
        "fs/loadChatImages" => json_ok(codepapr_core::workspace_fs::chat_images::load_chat_image_page(
            require_workspace(ctx, &params)?,
            string_list(&params, "paths")?.unwrap_or_default(),
            optional(&params, "maxBytes")?,
        ).await?),
        "fs/startWatcher" => {
            client.watcher.start(require_workspace(ctx, &params)?, client.event_sink()).await?;
            Ok(json!({ "ok": true }))
        }
        "fs/stopWatcher" => {
            client.watcher.stop();
            Ok(json!({ "ok": true }))
        }

        // ── Git ───────────────────────────────────────────────────────────
        "git/status" => json_ok(codepapr_core::git_operations::status::git_status(require_workspace(ctx, &params)?).await),
        "git/diff" => json_ok(codepapr_core::git_operations::diff::git_diff(
            require_workspace(ctx, &params)?,
            optional(&params, "staged")?,
            git_pathspecs(&params)?,
            optional(&params, "literalPaths")?,
        ).await),
        "git/log" => json_ok(codepapr_core::git_operations::log::git_log(
            require_workspace(ctx, &params)?,
            opt_usize(&params, "limit"),
        ).await),
        "git/stage" => json_ok(codepapr_core::git_operations::stage::git_stage(
            require_workspace(ctx, &params)?,
            optional(&params, "all")?,
            git_pathspecs(&params)?,
        ).await),
        "git/commit" => json_ok(codepapr_core::git_operations::commit::git_commit(
            require_workspace(ctx, &params)?,
            require_string(&params, "message")?,
            optional(&params, "stageAll")?,
            git_pathspecs(&params)?,
            optional(&params, "allowEmpty")?,
        ).await),
        "git/branchList" => json_ok(codepapr_core::git_operations::branch::git_branch_list(require_workspace(ctx, &params)?).await),
        "git/branchCheckout" => json_ok(codepapr_core::git_operations::branch::git_branch_checkout(
            require_workspace(ctx, &params)?,
            require_string(&params, "branchName")?,
            optional(&params, "create")?,
            optional(&params, "createIfMissing")?,
            optional(&params, "startPoint")?,
        ).await),
        "git/restoreFilesPlan" => json_ok(codepapr_core::git_operations::restore_files::git_restore_files_plan(
            require_workspace(ctx, &params)?,
            git_pathspecs(&params)?,
            optional(&params, "source")?,
            optional(&params, "includeUntracked")?,
        ).await?),
        "git/restoreFiles" => json_ok(codepapr_core::git_operations::restore_files::git_restore_files(
            require_workspace(ctx, &params)?,
            git_pathspecs(&params)?,
            optional(&params, "source")?,
            optional(&params, "includeUntracked")?,
            optional(&params, "expectedWorkspaceState")?,
        ).await),

        method if method.starts_with("shell/") => shell::handle(ctx, client, method, params).await,

        // ── Agent ─────────────────────────────────────────────────────────
        "agent/start" => {
            let resource_dir = opt_string(&params, "resourceDir").map(std::path::PathBuf::from);
            let runtime_id = client.start_agent(resource_dir).await?;
            Ok(json!({ "runtimeId": runtime_id }))
        }
        "agent/send" => {
            client.send_agent(
                require_string(&params, "runtimeId")?,
                require_string(&params, "line")?,
            ).await?;
            Ok(json!({ "success": true }))
        }
        "agent/stop" => {
            client.stop_agent(Some(require_string(&params, "runtimeId")?)).await?;
            Ok(json!({ "success": true }))
        }
        "agent/respondPermission" => {
            client.respond(
                require_string(&params, "requestId")?,
                opt_bool(&params, "approved").unwrap_or(false),
                // Least privilege: a client that omits `scope` approves only
                // this operation; persisted grants must be asked for by name.
                opt_string(&params, "scope").unwrap_or_else(|| "once".to_string()),
            )?;
            Ok(json!({ "success": true }))
        }
        "agent/stopAll" => {
            client.stop_agent(None).await?;
            Ok(json!({ "ok": true }))
        }

        // ── DB ────────────────────────────────────────────────────────────
        m if m.starts_with("db/") => db::handle(ctx, m, params).await,

        // ── Snapshot ──────────────────────────────────────────────────────
        "snapshot/ensure" => json_ok(codepapr_core::snapshot::snapshot_ensure(require_workspace(ctx, &params)?).await),
        "snapshot/create" => json_ok(codepapr_core::snapshot::snapshot_create(require_workspace(ctx, &params)?, require_string(&params, "label")?).await?),
        "snapshot/list" => json_ok(codepapr_core::snapshot::snapshot_list(require_workspace(ctx, &params)?, opt_usize(&params, "limit")).await?),
        "snapshot/headSha" => Ok(json!(codepapr_core::snapshot::snapshot_head_sha(require_workspace(ctx, &params)?).await)),
        "snapshot/restorePlan" => json_ok(codepapr_core::snapshot::restore_plan(require_workspace(ctx, &params)?, require_string(&params, "targetSha")?).await?),
        "snapshot/restoreExecute" => json_ok(codepapr_core::snapshot::restore_execute_checked(
            require_workspace(ctx, &params)?, require_string(&params, "targetSha")?,
            optional(&params, "expectedWorkspaceState")?,
        ).await?),
        "snapshot/restoreUndo" => json_ok(codepapr_core::snapshot::restore_undo_checked(
            require_workspace(ctx, &params)?, optional(&params, "expectedBackupSha")?,
            optional(&params, "expectedWorkspaceState")?,
        ).await?),
        "snapshot/changedFiles" => json_ok(codepapr_core::snapshot::snapshot_changed_files(require_workspace(ctx, &params)?, require_string(&params, "sha")?).await?),
        "snapshot/diff" => json_ok(codepapr_core::snapshot::diff_snapshots(require_workspace(ctx, &params)?, require_string(&params, "fromSha")?, require_string(&params, "toSha")?).await?),
        "snapshot/fileContent" => json_ok(codepapr_core::snapshot::snapshot_file_preview(
            require_workspace(ctx, &params)?, Some(require_string(&params, "sha")?),
            require_string(&params, "path")?, optional(&params, "maxBytes")?,
        ).await?),
        "snapshot/indexFileContent" => json_ok(codepapr_core::snapshot::snapshot_file_preview(
            require_workspace(ctx, &params)?, None,
            require_string(&params, "path")?, optional(&params, "maxBytes")?,
        ).await?),

        // ── LSP / symbols ─────────────────────────────────────────────────
        "lsp/startServer" => json_ok(codepapr_core::lsp::lsp_start_server(require_workspace(ctx, &params)?, require_string(&params, "languageId")?).await?),
        "lsp/queryAvailability" => json_ok(codepapr_core::lsp::lsp_query_availability(require_workspace(ctx, &params)?, require_string(&params, "languageId")?).await?),
        "lsp/listComponents" => json_ok(codepapr_core::lsp::lsp_list_components().await?),
        "lsp/setDisabledFamilies" => { codepapr_core::lsp::lsp_set_disabled_families(string_list(&params, "families")?.unwrap_or_default()).await?; Ok(json!({ "ok": true })) }
        "lsp/openDocument" => {
            let workspace = require_workspace(ctx, &params)?;
            let sink = client.event_sink();
            json_ok(client.lsp.run_blocking(move || {
                codepapr_core::lsp::lsp_open_document_with_sink(
                    Some(sink.as_ref()), workspace,
                    require_string(&params, "languageId")?,
                    require_string(&params, "relativePath")?,
                    require_string(&params, "content")?,
                    opt_i64(&params, "version").unwrap_or(1) as i32,
                    opt_u64(&params, "diagWaitMs"),
                )
            }).await?)
        }
        "lsp/closeDocument" => json_ok(codepapr_core::lsp::lsp_close_document(require_workspace(ctx, &params)?, require_string(&params, "languageId")?, require_string(&params, "relativePath")?).await?),
        "lsp/request" => json_ok(codepapr_core::lsp::lsp_request(require_workspace(ctx, &params)?, require_string(&params, "languageId")?, require_string(&params, "lspMethod").or_else(|_| require_string(&params, "method"))?, params.get("lspParams").or_else(|| params.get("params")).cloned().unwrap_or(Value::Null)).await?),
        "lsp/diagnostics" => json_ok(codepapr_core::lsp::lsp_get_diagnostics(require_workspace(ctx, &params)?, require_string(&params, "languageId")?, opt_string(&params, "relativePath")).await?),
        "lsp/requestDocument" => {
            let workspace = require_workspace(ctx, &params)?;
            let method = require_nonempty(&params, "method")?;
            let sink = client.event_sink();
            client.lsp.run_blocking(move || {
                let input = serde::Deserialize::deserialize(&params["document"]).map_err(|e| e.to_string())?;
                codepapr_core::agent_runtime_lsp::request_document(
                    Some(sink.as_ref()), &workspace, &input, &method, params["params"].clone(),
                )
            }).await
        }
        "lsp/workspaceDiagnostics" => {
            let workspace = require_workspace(ctx, &params)?;
            let sink = client.event_sink();
            client.lsp.run_blocking(move || {
                let input: Option<codepapr_core::lsp::LspDocumentInput> =
                    serde::Deserialize::deserialize(&params["document"]).map_err(|e| e.to_string())?;
                codepapr_core::agent_runtime_lsp::workspace_diagnostics(
                    Some(sink.as_ref()), &workspace, input.as_ref(), 5,
                )
            }).await
        }
        "lsp/stopServer" => {
            let workspace = require_workspace(ctx, &params)?;
            let language = require_string(&params, "languageId")?;
            if opt_bool(&params, "onlyIfIdle").unwrap_or(false) {
                json_ok(codepapr_core::lsp::lsp_stop_idle_server(workspace, language).await?)
            } else {
                json_ok(codepapr_core::lsp::lsp_stop_server(workspace, language).await?)
            }
        }
        "lsp/stopAll" => {
            client.lsp.stop_all().await?;
            Ok(json!({ "ok": true }))
        }
        "lsp/batchSymbols" => {
            let files: Vec<LspBatchSymbolInput> = serde_json::from_value(params.get("files").cloned().unwrap_or(json!([]))).map_err(|e| e.to_string())?;
            json_ok(codepapr_core::lsp::lsp_batch_symbols(require_workspace(ctx, &params)?, files).await?)
        }
        "lsp/batchEnrich" => {
            let files: Vec<codepapr_core::lsp::LspBatchEnrichFile> = serde_json::from_value(params.get("files").cloned().unwrap_or(json!([]))).map_err(|e| e.to_string())?;
            json_ok(codepapr_core::lsp::lsp_batch_enrich(require_workspace(ctx, &params)?, files).await?)
        }
        "symbols/resolveProvider" => json_ok(codepapr_core::symbol_provider::resolve_symbol_provider(require_string(&params, "languageId")?)?),
        "symbols/listProviders" => json_ok(codepapr_core::symbol_provider::list_available_symbol_providers()?),
        "symbols/resolve" => json_ok(codepapr_core::symbol_provider::resolve_symbols(require_string(&params, "languageId")?, require_string(&params, "path")?, require_string(&params, "content")?)?),
        "symbols/hover" => json_ok(codepapr_core::symbol_provider::resolve_symbol_hover(require_string(&params, "languageId")?, require_string(&params, "path")?, require_string(&params, "content")?, opt_u64(&params, "line").unwrap_or(0) as usize, opt_u64(&params, "character").unwrap_or(0) as usize)?),
        "symbols/definition" => json_ok(codepapr_core::symbol_provider::resolve_symbol_definition(require_string(&params, "languageId")?, require_string(&params, "path")?, require_string(&params, "content")?, opt_u64(&params, "line").unwrap_or(0) as usize, opt_u64(&params, "character").unwrap_or(0) as usize)?),
        "symbols/references" => json_ok(codepapr_core::symbol_provider::resolve_symbol_references(require_string(&params, "languageId")?, require_string(&params, "path")?, require_string(&params, "content")?, opt_u64(&params, "line").unwrap_or(0) as usize, opt_u64(&params, "character").unwrap_or(0) as usize)?),
        "symbols/checkSyntax" => json_ok(codepapr_core::symbol_provider::check_syntax(require_string(&params, "languageId")?, require_string(&params, "content")?)?),
        "symbols/extractFileSymbols" => json_ok(codepapr_core::symbol_provider::extract_file_symbols(require_string(&params, "languageId")?, require_string(&params, "content")?)?),

        // ── MCP ───────────────────────────────────────────────────────────
        method if method.starts_with("mcp/") => mcp::handle(client, method, &params).await,

        // ── Web ───────────────────────────────────────────────────────────
        "web/search" => json_ok(codepapr_core::web::search::search_web(
            require_string(&params, "query")?,
            opt_usize(&params, "maxResults"),
            opt_bool(&params, "searxngEnabled"),
            opt_string(&params, "searxngBaseUrl"),
            opt_string(&params, "searxngCategories"),
            opt_string(&params, "searxngTimeRange"),
            opt_string(&params, "searxngLanguage"),
            opt_u64(&params, "searxngSafeSearch").map(|v| v as u8),
            opt_string(&params, "searxngEngines"),
        ).await?),
        "web/fetchUrl" => json_ok(codepapr_core::web::fetch::fetch_web_url(require_string(&params, "url")?, opt_usize(&params, "maxBytes")).await?),
        "web/testSearxng" => json_ok(codepapr_core::web::search::probe_searxng(require_string(&params, "baseUrl")?).await),
        "web/downloadFile" => json_ok(codepapr_core::web::fetch::download_web_file(require_workspace(ctx, &params)?, require_string(&params, "url")?, opt_string(&params, "relativePath")).await?),

        // ── Task queue ────────────────────────────────────────────────────
        "task/enqueue" => task::enqueue(ctx, client, &params),
        "task/poll" => client.tasks.poll(task::id(&params)?),
        "task/cancel" => Ok(json!(client.tasks.cancel(task::id(&params)?))),

        unknown => Err(format!("Unknown JSON-RPC method: {unknown}")),
    }
}

fn json_ok(value: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}
