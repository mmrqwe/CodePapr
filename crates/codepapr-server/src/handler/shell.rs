//! Shell I/O, process creation and shutdown can block even for a local client.
use super::{json_ok, params::*, ServerContext};
use crate::client::{ClientSession, Transport};
use codepapr_core::{shared::run_blocking_workspace_task, shell};
use serde_json::{json, Value};
use std::sync::Arc;

fn workspace_filter(params: &Value) -> Result<Option<String>, String> {
    match pget(params, "workspacePath") {
        None | Some(Value::Null) => Ok(None),
        _ => require_nonempty(params, "workspacePath").map(Some),
    }
}

fn require_pid(params: &Value) -> Result<u32, String> {
    optional::<u32>(params, "pid")?
        .filter(|pid| *pid != 0)
        .ok_or_else(|| "Invalid parameter pid, expected a positive 32-bit integer".into())
}

pub(super) async fn handle(
    ctx: &Arc<ServerContext>,
    client: &ClientSession,
    method: &str,
    params: Value,
) -> Result<Value, String> {
    if method == "shell/cancel" {
        let token = client.command_token(&require_nonempty(&params, "token")?);
        return json_ok(shell::background::cancel_running_command(token)?);
    }
    if !matches!(method, "shell/execute" | "shell/executeShell") {
        let ctx = Arc::clone(ctx);
        let method = method.to_owned();
        return run_blocking_workspace_task(move || handle_blocking(&ctx, &method, params)).await;
    }

    // A TCP request owns its foreground process. Closing stdin on a private
    // stdio server still allows callers to collect a piped command's result.
    let token = optional::<String>(&params, "cancelToken")?
        .filter(|token| !token.trim().is_empty())
        .map(|token| client.command_token(&token));
    tokio::select! {
        biased;
        _ = client.disconnected(), if client.transport == Transport::Tcp => Err("Command caller disconnected".into()),
        result = execute(ctx, method, params, token) => result,
    }
}

async fn execute(
    ctx: &Arc<ServerContext>,
    method: &str,
    params: Value,
    token: Option<String>,
) -> Result<Value, String> {
    match method {
        "shell/execute" => json_ok(
            shell::run_workspace_command(
                require_workspace(ctx, &params)?,
                require_string(&params, "command")?,
                string_list(&params, "args")?,
                optional(&params, "timeoutSeconds")?,
                optional(&params, "workdir")?,
                token,
            )
            .await?,
        ),
        "shell/executeShell" => json_ok(
            shell::background::run_workspace_shell_command(
                require_workspace(ctx, &params)?,
                require_string(&params, "command")?,
                optional(&params, "workdir")?,
                optional(&params, "timeoutSeconds")?,
                optional(&params, "sandbox")?,
                token,
            )
            .await?,
        ),
        _ => unreachable!(),
    }
}

fn handle_blocking(ctx: &Arc<ServerContext>, method: &str, params: Value) -> Result<Value, String> {
    match method {
        "shell/startBackground" => json_ok(shell::background::start_workspace_background_command(
            require_workspace(ctx, &params)?,
            require_string(&params, "command")?,
            string_list(&params, "args")?,
            optional(&params, "workdir")?,
            optional(&params, "previewUrl")?,
            optional(&params, "sandbox")?,
            optional(&params, "env")?,
        )?),
        // papr 后端 app 专用：cwd 由服务端 resolve_app_dir 按 appId 解析，
        // global 应用无需工作区也能启动（workspacePath 可为空）。
        "shell/startAppBackground" => json_ok(shell::background::start_app_background_command(
            optional(&params, "workspacePath")?.unwrap_or_default(),
            require_string(&params, "appId")?,
            require_string(&params, "command")?,
            string_list(&params, "args")?,
            optional(&params, "previewUrl")?,
            optional(&params, "sandbox")?,
            optional(&params, "env")?,
        )?),
        "shell/startShellBackground" => {
            json_ok(shell::background::start_workspace_shell_background_command(
                require_workspace(ctx, &params)?,
                require_string(&params, "command")?,
                optional(&params, "workdir")?,
                optional(&params, "previewUrl")?,
                optional(&params, "sandbox")?,
            )?)
        }
        "shell/listBackground" => json_ok(shell::background::list_background_processes(
            workspace_filter(&params)?,
        )?),
        "shell/logUiEvent" => {
            shell::background::log_ui_event(
                require_workspace(ctx, &params)?,
                require_string(&params, "message")?,
            );
            Ok(json!({ "ok": true }))
        }
        "shell/backgroundAlive" => Ok(json!(shell::background::background_process_alive(
            require_pid(&params)?,
        ))),
        "shell/backgroundExitInfo" => json_ok(shell::background::background_process_exit_info(
            require_pid(&params)?,
        )?),
        "shell/stopBackground" => json_ok(shell::background::stop_background_process_if_matches(
            require_pid(&params)?,
            optional(&params, "source")?,
            workspace_filter(&params)?,
            optional(&params, "startedAt")?,
        )?),
        "shell/stopAppBackground" => {
            let app_dir = require_nonempty(&params, "appDir")?;
            let stopped =
                shell::background::stop_app_background_processes(std::path::Path::new(&app_dir))?;
            Ok(json!({ "stopped": stopped }))
        }
        "shell/stopWorkspaceAppBackground" => {
            let app_dir = require_nonempty(&params, "appDir")?;
            let workspace = require_nonempty(&params, "workspacePath")?;
            let stopped = shell::background::stop_workspace_app_background_processes(
                std::path::Path::new(&app_dir),
                &workspace,
            )?;
            Ok(json!({ "stopped": stopped }))
        }
        "shell/stopAllBackground" => {
            if matches!(pget(&params, "processes"), Some(Value::Null)) {
                return Err("Invalid parameter processes: expected an array".into());
            }
            json_ok(shell::background::stop_background_processes_if_listed(
                workspace_filter(&params)?,
                optional(&params, "source")?,
                optional(&params, "processes")?,
            )?)
        }
        "shell/stopAllSessions" => {
            shell::session::stop_all_shell_sessions();
            Ok(json!({ "ok": true }))
        }
        "shell/openSession" => json_ok(shell::session::open_shell_session(
            require_workspace(ctx, &params)?,
            optional(&params, "shell")?,
        )?),
        "shell/listSessions" => json_ok(shell::session::list_shell_sessions(workspace_filter(
            &params,
        )?)?),
        "shell/sendCommand" => json_ok(shell::session::send_shell_command(
            require_string(&params, "sessionId")?,
            require_string(&params, "command")?,
            string_list(&params, "args")?,
        )?),
        "shell/sendInput" => json_ok(shell::session::send_shell_input(
            require_string(&params, "sessionId")?,
            require_string(&params, "input")?,
        )?),
        "shell/readOutput" => json_ok(shell::session::read_shell_output(require_string(
            &params,
            "sessionId",
        )?)?),
        "shell/closeSession" => json_ok(shell::session::close_shell_session(require_string(
            &params,
            "sessionId",
        )?)?),
        unknown => Err(format!("Unknown JSON-RPC method: {unknown}")),
    }
}
