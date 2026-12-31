//! Native Node sidecar, language servers and syntax providers, absent in Lite.
use super::{json_ok, params::*, ServerContext};
use crate::client::ClientSession;
use codepapr_core::lsp::LspBatchSymbolInput;
use serde_json::{json, Value};
use std::sync::Arc;

pub(super) async fn handle(
    ctx: &Arc<ServerContext>,
    client: &Arc<ClientSession>,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    match method {
        // ── Agent ─────────────────────────────────────────────────────────
        "agent/start" => {
            let resource_dir = opt_string(&params, "resourceDir").map(std::path::PathBuf::from);
            let runtime_id = client.start_agent(resource_dir).await?;
            Ok(json!({ "runtimeId": runtime_id }))
        }
        "agent/send" => {
            client
                .send_agent(
                    require_string(&params, "runtimeId")?,
                    require_string(&params, "line")?,
                )
                .await?;
            Ok(json!({ "success": true }))
        }
        "agent/stop" => {
            client
                .stop_agent(Some(require_string(&params, "runtimeId")?))
                .await?;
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

        // ── LSP / symbols ─────────────────────────────────────────────────
        "lsp/startServer" => json_ok(
            codepapr_core::lsp::lsp_start_server(
                require_workspace(ctx, &params)?,
                require_string(&params, "languageId")?,
            )
            .await?,
        ),
        "lsp/queryAvailability" => json_ok(
            codepapr_core::lsp::lsp_query_availability(
                require_workspace(ctx, &params)?,
                require_string(&params, "languageId")?,
            )
            .await?,
        ),
        "lsp/listComponents" => json_ok(codepapr_core::lsp::lsp_list_components().await?),
        "lsp/setDisabledFamilies" => {
            codepapr_core::lsp::lsp_set_disabled_families(
                string_list(&params, "families")?.unwrap_or_default(),
            )
            .await?;
            Ok(json!({ "ok": true }))
        }
        "lsp/openDocument" => {
            let workspace = require_workspace(ctx, &params)?;
            let sink = client.event_sink();
            json_ok(
                client
                    .lsp
                    .run_blocking(move || {
                        codepapr_core::lsp::lsp_open_document_with_sink(
                            Some(sink.as_ref()),
                            workspace,
                            require_string(&params, "languageId")?,
                            require_string(&params, "relativePath")?,
                            require_string(&params, "content")?,
                            opt_i64(&params, "version").unwrap_or(1) as i32,
                            opt_u64(&params, "diagWaitMs"),
                        )
                    })
                    .await?,
            )
        }
        "lsp/closeDocument" => json_ok(
            codepapr_core::lsp::lsp_close_document(
                require_workspace(ctx, &params)?,
                require_string(&params, "languageId")?,
                require_string(&params, "relativePath")?,
            )
            .await?,
        ),
        "lsp/request" => json_ok(
            codepapr_core::lsp::lsp_request(
                require_workspace(ctx, &params)?,
                require_string(&params, "languageId")?,
                require_string(&params, "lspMethod")
                    .or_else(|_| require_string(&params, "method"))?,
                params
                    .get("lspParams")
                    .or_else(|| params.get("params"))
                    .cloned()
                    .unwrap_or(Value::Null),
            )
            .await?,
        ),
        "lsp/diagnostics" => json_ok(
            codepapr_core::lsp::lsp_get_diagnostics(
                require_workspace(ctx, &params)?,
                require_string(&params, "languageId")?,
                opt_string(&params, "relativePath"),
            )
            .await?,
        ),
        "lsp/requestDocument" => {
            let workspace = require_workspace(ctx, &params)?;
            let method = require_nonempty(&params, "method")?;
            let sink = client.event_sink();
            client
                .lsp
                .run_blocking(move || {
                    let input = serde::Deserialize::deserialize(&params["document"])
                        .map_err(|e| e.to_string())?;
                    codepapr_core::agent_runtime_lsp::request_document(
                        Some(sink.as_ref()),
                        &workspace,
                        &input,
                        &method,
                        params["params"].clone(),
                    )
                })
                .await
        }
        "lsp/workspaceDiagnostics" => {
            let workspace = require_workspace(ctx, &params)?;
            let sink = client.event_sink();
            client
                .lsp
                .run_blocking(move || {
                    let input: Option<codepapr_core::lsp::LspDocumentInput> =
                        serde::Deserialize::deserialize(&params["document"])
                            .map_err(|e| e.to_string())?;
                    codepapr_core::agent_runtime_lsp::workspace_diagnostics(
                        Some(sink.as_ref()),
                        &workspace,
                        input.as_ref(),
                        5,
                    )
                })
                .await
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
            let files: Vec<LspBatchSymbolInput> =
                serde_json::from_value(params.get("files").cloned().unwrap_or(json!([])))
                    .map_err(|e| e.to_string())?;
            json_ok(
                codepapr_core::lsp::lsp_batch_symbols(require_workspace(ctx, &params)?, files)
                    .await?,
            )
        }
        "lsp/batchEnrich" => {
            let files: Vec<codepapr_core::lsp::LspBatchEnrichFile> =
                serde_json::from_value(params.get("files").cloned().unwrap_or(json!([])))
                    .map_err(|e| e.to_string())?;
            json_ok(
                codepapr_core::lsp::lsp_batch_enrich(require_workspace(ctx, &params)?, files)
                    .await?,
            )
        }
        "symbols/resolveProvider" => {
            json_ok(codepapr_core::symbol_provider::resolve_symbol_provider(
                require_string(&params, "languageId")?,
            )?)
        }
        "symbols/listProviders" => {
            json_ok(codepapr_core::symbol_provider::list_available_symbol_providers()?)
        }
        "symbols/resolve" => json_ok(codepapr_core::symbol_provider::resolve_symbols(
            require_string(&params, "languageId")?,
            require_string(&params, "path")?,
            require_string(&params, "content")?,
        )?),
        "symbols/hover" => json_ok(codepapr_core::symbol_provider::resolve_symbol_hover(
            require_string(&params, "languageId")?,
            require_string(&params, "path")?,
            require_string(&params, "content")?,
            opt_u64(&params, "line").unwrap_or(0) as usize,
            opt_u64(&params, "character").unwrap_or(0) as usize,
        )?),
        "symbols/definition" => json_ok(codepapr_core::symbol_provider::resolve_symbol_definition(
            require_string(&params, "languageId")?,
            require_string(&params, "path")?,
            require_string(&params, "content")?,
            opt_u64(&params, "line").unwrap_or(0) as usize,
            opt_u64(&params, "character").unwrap_or(0) as usize,
        )?),
        "symbols/references" => json_ok(codepapr_core::symbol_provider::resolve_symbol_references(
            require_string(&params, "languageId")?,
            require_string(&params, "path")?,
            require_string(&params, "content")?,
            opt_u64(&params, "line").unwrap_or(0) as usize,
            opt_u64(&params, "character").unwrap_or(0) as usize,
        )?),
        "symbols/checkSyntax" => json_ok(codepapr_core::symbol_provider::check_syntax(
            require_string(&params, "languageId")?,
            require_string(&params, "content")?,
        )?),
        "symbols/extractFileSymbols" => {
            json_ok(codepapr_core::symbol_provider::extract_file_symbols(
                require_string(&params, "languageId")?,
                require_string(&params, "content")?,
            )?)
        }

        unknown => Err(format!("Unknown JSON-RPC method: {unknown}")),
    }
}
