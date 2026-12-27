//! MCP settings, confirmations and connections belong to one caller.
use super::*;

struct PendingConfirmation<'a> {
    session: &'a McpSession,
    id: String,
    notify: Option<&'a SharedEventSink>,
}

impl Drop for PendingConfirmation<'_> {
    fn drop(&mut self) {
        // A timeout, configuration change or a cancelled future can leave a
        // dialog open. A normal response already removed it from both sides.
        if let Some(sink) = self.notify {
            crate::shared::lock(&self.session.pending).remove(&self.id);
            sink.emit(
                MCP_CONFIRM_CANCEL_EVENT,
                serde_json::json!({"requestId": self.id}),
            );
        }
    }
}

impl McpSession {
    pub async fn update_settings(&self, settings: McpSettings) {
        {
            let mut stored = self.settings.lock().await;
            crate::shared::lock(&self.pending)
                .retain(|_, pending| settings.contains_active(&pending.server));
            *stored = Some(settings.clone());
        }
        self.retain_configured(&settings).await;
    }

    async fn resolve_settings(&self, explicit: Option<McpSettings>) -> Result<McpSettings, String> {
        if let Some(s) = explicit {
            self.update_settings(s.clone()).await;
            return Ok(s);
        }
        self.settings.lock().await.clone().ok_or_else(|| {
            "MCP settings not initialized. Call list_tools or update_settings first.".to_string()
        })
    }

    pub(super) fn cancel_confirmations(&self, server_id: Option<&str>) {
        crate::shared::lock(&self.pending).retain(|_, pending| {
            server_id.is_some_and(|requested| requested != sanitize_name_part(&pending.server.id))
        });
    }

    pub fn resolve_confirmation(
        &self,
        owner: &SharedEventSink,
        request_id: String,
        approved: bool,
    ) -> Result<(), String> {
        // Match and consume atomically. A late answer from a different window
        // must not consume the original caller's pending prompt.
        let sender = match crate::shared::lock(&self.pending).entry(request_id) {
            std::collections::hash_map::Entry::Occupied(entry)
                if Arc::ptr_eq(&entry.get().owner, owner) =>
            {
                entry.remove().sender
            }
            _ => return Err("No pending confirmation on this connection".into()),
        };
        sender
            .send(approved)
            .map_err(|_| "Confirmation channel closed".to_string())
    }

    pub async fn list_tools(
        &self,
        settings: McpSettings,
        refresh: bool,
    ) -> Result<McpListToolsResult, String> {
        self.update_settings(settings.clone()).await;

        if !settings.enabled || !settings.expose_tools {
            let _ = self.disconnect_all().await;
            return Ok(McpListToolsResult {
                tools: vec![],
                errors: vec![],
            });
        }

        let enabled_servers: Vec<McpServerConfig> = settings
            .servers
            .iter()
            .filter(|server| server.enabled)
            .cloned()
            .collect();

        if refresh {
            self.refresh(&enabled_servers).await;
        }

        let futures = enabled_servers.iter().map(|server| async move {
            let result = with_server_timeout(server, "listing tools", async {
                let client = self.get_or_connect_client(server).await?;
                list_client_tools(&client).await
            })
            .await;
            (server, result)
        });

        Ok(tool_listing(join_all(futures).await))
    }

    pub async fn call_tool(
        &self,
        event_sink: Option<SharedEventSink>,
        settings: Option<McpSettings>,
        server_id: String,
        tool_name: String,
        arguments: Value,
    ) -> Result<McpCallToolResult, String> {
        let settings = self.resolve_settings(settings).await?;

        if !settings.enabled || !settings.expose_tools {
            let _ = self.disconnect_all().await;
            return Err("MCP is disabled".to_string());
        }
        let server = find_server(&settings, &server_id)
            .map(Arc::new)
            .ok_or_else(|| format!("MCP server not found: {server_id}"))?;
        validate_tool_policy(&server, &tool_name)?;

        // #20：read-only 模式不再整体跳过确认。read-only 下变更工具默认被策略
        // 拦截（无需确认），但 allowed_tools 显式放行的变更工具仍会执行——此时
        // require_confirmation 必须生效，否则配合 allowed_tools 可无确认执行变更。
        // Dangerous 强制确认，且忽略 force_readonly。
        if confirmation_required(&server, &tool_name) {
            // Fail-closed：没有 UI 通道就无法向用户要确认。旧实现在 app 为 None
            // 时直接跳过确认执行，会把需要确认的工具放行。
            let Some(sink) = &event_sink else {
                return Err(format!(
                "MCP tool '{tool_name}' on server '{}' requires user confirmation, but no UI channel is available",
                server.name
            ));
            };
            let request_id = format!(
                "mcp_{}_{}",
                sanitize_name_part(&server_id),
                crate::shared::unique_id()
            );
            let (tx, rx) = tokio::sync::oneshot::channel::<bool>();
            crate::shared::lock(&self.pending).insert(
                request_id.clone(),
                Confirmation {
                    server: Arc::clone(&server),
                    owner: Arc::clone(sink),
                    sender: tx,
                },
            );
            let mut pending = PendingConfirmation {
                session: self,
                id: request_id.clone(),
                notify: Some(sink),
            };

            sink.emit(
                MCP_CONFIRM_REQUEST_EVENT,
                serde_json::to_value(McpConfirmRequest {
                    request_id: request_id.clone(),
                    server_id: sanitize_name_part(&server_id),
                    server_name: server.name.clone(),
                    tool_name: tool_name.clone(),
                    arguments: arguments.clone(),
                })
                .unwrap_or_default(),
            );

            let approved = match tokio::time::timeout(Duration::from_secs(120), rx).await {
                Ok(Ok(approved)) => {
                    pending.notify = None;
                    approved
                }
                Ok(Err(_)) => return Err("Confirmation channel closed".to_string()),
                Err(_) => return Err("Confirmation timed out".to_string()),
            };

            if !approved {
                return Err(format!(
                    "MCP tool '{tool_name}' on server '{}' was denied by user",
                    server.name
                ));
            }
            // Approval can race a settings change after the sender left the map.
            // An old approval never applies to a replaced endpoint or policy.
            if !self
                .settings
                .lock()
                .await
                .as_ref()
                .is_some_and(|s| s.contains_active(&server))
            {
                return Err("MCP server configuration changed while awaiting confirmation".into());
            }
        }

        let max_bytes = settings
            .result_max_bytes
            .unwrap_or(DEFAULT_RESULT_MAX_BYTES)
            .clamp(1_000, 5_000_000);
        let args_object = match arguments {
            Value::Object(map) => map,
            _ => object!({}),
        };

        let timeout = server_timeout(&server);
        let mut last_err = String::new();
        let mut result_value = None;

        for attempt in 0..2 {
            let client = match with_server_timeout(
                &server,
                "connecting",
                self.get_or_connect_client(&server),
            )
            .await
            {
                Ok(c) => c,
                Err(e) => {
                    last_err = e;
                    break;
                }
            };

            let deadline = tokio::time::Instant::now() + timeout;
            let call_res = tokio::time::timeout_at(deadline, async {
                client
                    .call_tool(
                        CallToolRequestParams::new(tool_name.clone())
                            .with_arguments(args_object.clone()),
                    )
                    .await
            })
            .await;

            match call_res {
                Ok(Ok(result)) => {
                    let result = if result.is_error == Some(true) {
                        mcp_duckduckgo::fallback(&server, &tool_name, &args_object, deadline)
                            .await
                            .unwrap_or(result)
                    } else {
                        result
                    };
                    result_value = Some(
                        serde_json::to_value(result)
                            .map_err(|err| format!("Failed to encode MCP result: {err}"))?,
                    );
                    break;
                }
                Ok(Err(err)) => {
                    last_err = format!("Failed to call MCP tool: {err}");
                    let current = self.invalidate_cached_client(&server, &client);
                    let mutating = is_mutating_with_overrides(&server, &tool_name);
                    let retryable = is_retryable_transport_error(&err.to_string());
                    if current && attempt == 0 && !mutating && retryable {
                        eprintln!(
                        "[MCP] Tool call failed on transport ({err}), invalidating client and retrying once..."
                    );
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    } else {
                        break;
                    }
                }
                Err(_) => {
                    last_err = format!("Timed out calling MCP tool '{tool_name}'");
                    self.invalidate_cached_client(&server, &client);
                    break; // Do not retry if timed out
                }
            }
        }

        let value = match result_value {
            Some(v) => v,
            None => return Err(last_err),
        };

        Ok(McpCallToolResult {
            server_id: sanitize_name_part(&server_id),
            tool_name,
            result: truncate_json(value, max_bytes),
        })
    }

    /** Test connection to a single server: connect, list tools, return summary.
     *  Used by the per-server "Test" button in the UI. */
    pub async fn test_server(
        &self,
        settings: McpSettings,
        server_id: String,
    ) -> Result<McpTestServerResult, String> {
        let server = find_server_any(&settings, &server_id)
            .ok_or_else(|| format!("MCP server not found: {server_id}"))?;
        let server_id_sanitized = sanitize_name_part(&server.id);

        if !server.enabled {
            return Ok(McpTestServerResult {
                server_id: server_id_sanitized,
                server_name: server.name.clone(),
                success: false,
                tool_count: 0,
                filtered_count: 0,
                message:
                    "Server is disabled — enable it and configure the transport before testing."
                        .to_string(),
            });
        }

        let result = with_server_timeout(&server, "testing connection", async {
            let client = self.get_or_connect_client(&server).await?;
            let tools = list_client_tools(&client).await?;
            let total = tools.len();
            let allowed = tools
                .iter()
                .filter(|tool| validate_tool_policy(&server, &tool.name).is_ok())
                .count();
            if uses_npx_package(&server, "postgres", "@modelcontextprotocol/server-postgres")
                && tools.iter().any(|tool| tool.name == "query")
                && validate_tool_policy(&server, "query").is_ok()
                && !confirmation_required(&server, "query")
            {
                let probe = CallToolRequestParams::new("query")
                    .with_arguments(object!({ "sql": "SELECT 1" }));
                let response = client.call_tool(probe).await;
                if !matches!(response, Ok(result) if result.is_error != Some(true)) {
                    return Err(concat!(
                    "MCP initialized, but the Postgres database check failed. ",
                    "Check that Postgres is running and verify the connection URL and credentials."
                )
                    .to_string());
                }
            }
            Ok((total, total - allowed))
        })
        .await;

        match result {
            Ok((total, filtered)) => Ok(McpTestServerResult {
                server_id: server_id_sanitized,
                server_name: server.name.clone(),
                success: true,
                tool_count: total - filtered,
                filtered_count: filtered,
                message: format!(
                    "Connected. {} tool(s) available{}",
                    total - filtered,
                    if filtered > 0 {
                        format!(", {filtered} filtered by policy")
                    } else {
                        String::new()
                    }
                ),
            }),
            Err(err) => Ok(McpTestServerResult {
                server_id: server_id_sanitized,
                server_name: server.name.clone(),
                success: false,
                tool_count: 0,
                filtered_count: 0,
                message: err,
            }),
        }
    }
}
