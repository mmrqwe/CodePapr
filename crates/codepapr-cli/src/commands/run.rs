//! `codepapr run` — thin harness client.
//!
//! Contract (CLI 运行时对等方案 §3): argv parsing, capability handshake
//! (harness/ping), init/run frame forwarding, NDJSON event persistence,
//! result-json writing and process lifecycle/exit codes. ALL agent-runtime
//! decisions (mode filtering, tool surface, prompt assembly, UI-bound
//! policies) live in the desktop-sidecar TS runtime; this file must never
//! grow a tool table or agent loop of its own.

use crate::commands::chat::{load_saved_settings, resolve_llm_config, ResolvedLlmConfig};
use crate::harness::allowlist::Allowlist;
use crate::harness::events::{EventWriter, PROTOCOL_VERSION};
use crate::harness::files;
use crate::harness::tool_trace::ToolTrace;
use crate::rpc_client::{JsonRpcNotification, RpcClient};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

mod handshake;
mod history;
mod memory;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod transport_tests;
mod turn;

use history::{load_session_history, persist_session_history, SessionWriteError};
use memory::latest_user_turn_is_roleplay;

pub const EXIT_OK: i32 = 0;
pub const EXIT_RUNTIME_ERROR: i32 = 1;
pub const EXIT_TIMEOUT: i32 = 2;
pub const EXIT_DENIED: i32 = 3;
pub const EXIT_INTERRUPTED: i32 = 130;

const HOST_RPC_TIMEOUT: Duration = Duration::from_secs(30);
const SESSION_RPC_TIMEOUT: Duration = Duration::from_secs(60);
const MEMORY_RPC_TIMEOUT: Duration = Duration::from_secs(3);
const RUNTIME_EXIT_EVENT: &str = "agent-runtime://exit";

#[derive(clap::Args, Debug)]
pub struct RunArgs {
    #[arg(help = "Prompt for the agent (or piped via stdin)")]
    pub prompt: Option<String>,

    #[arg(long, value_parser = ["ask", "plan", "agent"], default_value = "agent")]
    pub mode: String,

    #[arg(short = 'm', long)]
    pub model: Option<String>,

    #[arg(short = 'p', long)]
    pub provider: Option<String>,

    #[arg(long)]
    pub api_key: Option<String>,

    #[arg(long)]
    pub base_url: Option<String>,

    #[arg(long)]
    pub system_prompt: Option<String>,

    #[arg(
        long,
        help = "Auto-approve all permission requests (evaluation default)"
    )]
    pub yolo: bool,

    #[arg(long, help = "JSON allowlist of permission rules; deny otherwise")]
    pub permission: Option<PathBuf>,

    #[arg(
        long,
        help = "Plan-mode question policy: answer with the provided JSON map or the first option"
    )]
    pub question_auto: bool,

    #[arg(long, value_parser = ["default", "minimal"], help = "Agent tool surface: default = full desktop tool set (mode-filtered), minimal = 7 core tools (read/edit/write/grep/bash/websearch/webfetch). Overrides the saved desktop setting when given")]
    pub tools_preset: Option<String>,

    #[arg(
        long,
        help = "JSON object mapping question text to answers (implies --question-auto)"
    )]
    pub question_answers: Option<PathBuf>,

    #[arg(
        long,
        help = "Run deadline in milliseconds after harness startup (exit 2 on timeout). Cleanup and session saves have separate limits"
    )]
    pub timeout_ms: Option<u64>,

    #[arg(long, help = "Session id for the run (default: generated)")]
    pub session_id: Option<String>,

    #[arg(long, help = "Append versioned NDJSON event trace to this file")]
    pub events_jsonl: Option<PathBuf>,

    #[arg(long, help = "Write the machine-readable result document to this file")]
    pub result_json: Option<PathBuf>,
}

#[derive(Default)]
struct RunState {
    tools: ToolTrace,
    final_text: String,
    usage: Option<Value>,
    /// Canonical conversation (no bootstrap message). Seeded from the host
    /// DB when `--session-id` resumes a run, extended from each result
    /// frame, written back so the next invocation can continue the turn.
    session_mirror: Vec<Value>,
    context_message_ids: Option<Vec<String>>,
    has_history_update: bool,
    session_persistence: Option<&'static str>,
}

impl RunState {
    fn record_session_persistence(&mut self, events: &mut EventWriter, status: &'static str) {
        self.session_persistence = Some(status);
        events.line(json!({ "type": "session.persistence", "status": status }));
    }
}

pub async fn run(
    client: &RpcClient,
    workspace: &str,
    args: RunArgs,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    json_mode: bool,
) -> i32 {
    if let Err(message) = files::validate(
        args.events_jsonl.as_deref(),
        args.result_json.as_deref(),
        [args.permission.as_deref(), args.question_answers.as_deref()],
    ) {
        eprintln!("Invalid output: {message}");
        return EXIT_RUNTIME_ERROR;
    }
    let session_id = args
        .session_id
        .clone()
        .unwrap_or_else(|| format!("cli-run-{}", std::process::id()));
    if session_id.trim().is_empty() {
        eprintln!("Expected a nonempty --session-id");
        return EXIT_RUNTIME_ERROR;
    }
    let mut events = match args.events_jsonl.as_deref() {
        Some(path) => match EventWriter::new(path, session_id) {
            Ok(writer) => writer,
            Err(err) => {
                eprintln!("failed to create events file: {err}");
                return EXIT_RUNTIME_ERROR;
            }
        },
        None => EventWriter::null(session_id),
    };

    let code = match drive(client, workspace, &args, event_rx, &mut events, json_mode).await {
        Ok(code) => code,
        Err(message) => {
            eprintln!("run failed: {message}");
            EXIT_RUNTIME_ERROR
        }
    };
    if let Some(error) = events.error() {
        eprintln!("failed to write event trace: {error}");
        if code == EXIT_OK {
            return EXIT_RUNTIME_ERROR;
        }
    }
    code
}

async fn drive(
    client: &RpcClient,
    workspace: &str,
    args: &RunArgs,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    events: &mut EventWriter,
    json_mode: bool,
) -> Result<i32, Box<dyn std::error::Error>> {
    let session_id = events.session_id().to_owned();
    let allowlist = match args.permission.as_deref() {
        Some(path) => Some(Allowlist::load(path)?),
        None => None,
    };
    let question_answers = match args.question_answers.as_deref() {
        Some(path) => Some(load_question_answers(path)?),
        None => None,
    };

    // An explicit run argument takes precedence over a redirected stream.
    let piped = if args.prompt.is_none() {
        super::input::piped_prompt()?
    } else {
        None
    };
    let prompt = args.prompt.as_deref().or(piped.as_deref())
        .ok_or("no prompt provided (argument or piped stdin)")?;

    // Resolve the route and worker overrides from one consistent snapshot.
    let saved = tokio::time::timeout(HOST_RPC_TIMEOUT, load_saved_settings(client))
        .await
        .map_err(|_| "Timed out loading settings from the host")??;
    let config = resolve_llm_config(
        saved.as_ref(),
        args.provider.as_deref(),
        args.api_key.as_deref(),
        args.base_url.as_deref(),
        args.model.as_deref(),
    )?;

    let mut state = RunState::default();
    // An absent session is a checked snapshot too. Any unavailable or malformed
    // snapshot must stop here before the sidecar can run the model.
    let (expected_revision, expected_context_revision) = if args.session_id.is_some() {
        match load_session_history(client, workspace, &session_id).await {
            Ok(snapshot) => {
                state.session_mirror = snapshot.messages;
                state.context_message_ids = snapshot.context_message_ids;
                (snapshot.revision, snapshot.context_revision)
            }
            Err(error) => {
                let reason = "session-history-restore-failed";
                let detail = format!("Could not restore named session history. {error}");
                eprintln!("{detail}");
                events.run_start(&args.mode, &config.model, &config.provider, workspace, &[]);
                events.line(json!({ "type": "error", "error": detail }));
                state.record_session_persistence(events, "restore-failed");
                let result =
                    build_result_json(&session_id, args, &config, workspace, &state, reason);
                return emit_run_result(
                    args,
                    events,
                    json_mode,
                    result,
                    reason,
                    EXIT_RUNTIME_ERROR,
                );
            }
        }
    } else {
        (None, None)
    };

    let settings_override = handshake::apply_tools_preset(
        handshake::harness_settings_override(&config, saved.as_ref()),
        args.tools_preset.as_deref(),
    );
    let mut policy = json!({});
    if args.question_auto || question_answers.is_some() {
        let mut question = json!({ "mode": "auto-default" });
        if let Some(answers) = question_answers {
            question["answers"] = answers;
        }
        policy["question"] = question;
    }
    let init_payload = json!({
        "requestId": format!("hinit-{}", std::process::id()),
        "workspacePath": workspace,
        "mode": args.mode,
        "settingsOverride": settings_override,
        "systemPromptOverride": args.system_prompt,
        "policy": policy,
    });
    let allow_project_memory = !latest_user_turn_is_roleplay(&state.session_mirror);
    let (runtime_id, tool_names, memory_maintenance) = match handshake::start(
        client,
        event_rx,
        workspace,
        init_payload,
        allow_project_memory,
    )
    .await
    {
        Ok(ready) => ready,
        Err(error) => {
            eprintln!("{error}");
            events.run_start(&args.mode, &config.model, &config.provider, workspace, &[]);
            events.line(json!({ "type": "error", "error": error }));
            if args.session_id.is_some() {
                state.record_session_persistence(events, "not-attempted");
            }
            let result = build_result_json(&session_id, args, &config, workspace, &state, "error");
            return emit_run_result(args, events, json_mode, result, "error", EXIT_RUNTIME_ERROR);
        }
    };

    // Only the live turn spends --timeout-ms. Setup and the final session
    // commit get their own limits so neither inflates nor cuts into that budget.
    let deadline = args
        .timeout_ms
        .map(|ms| Instant::now() + turn::run_timeout(ms));
    events.run_start(
        &args.mode,
        &config.model,
        &config.provider,
        workspace,
        &tool_names,
    );
    let run_request_id = format!("hrun-{}", std::process::id());
    let turn = turn::Turn {
        client,
        workspace,
        args,
        runtime_id: &runtime_id,
        request_id: &run_request_id,
        allowlist: allowlist.as_ref(),
        memory_maintenance,
        deadline,
    };
    let (mut exit_reason, mut exit_code) =
        turn.execute(prompt, event_rx, events, &mut state).await;
    for line in state.tools.finish(exit_reason) {
        events.line(line);
    }
    turn::stop(client, &runtime_id).await;

    if args.session_id.is_some() {
        let status = if exit_code != EXIT_OK {
            "not-attempted"
        } else {
            let persist = if state.has_history_update {
                persist_session_history(
                    client,
                    workspace,
                    &config,
                    &session_id,
                    &state,
                    expected_revision.as_deref(),
                    expected_context_revision.as_deref(),
                )
                .await
            } else {
                Err(SessionWriteError::Failed(
                    "The agent did not return a usable history update".into(),
                ))
            };
            match persist {
                Ok(()) => "saved",
                Err(error) => {
                    let (reason, status, detail) = match error {
                        SessionWriteError::Conflict => (
                            "session-history-conflict",
                            "conflict",
                            "Another process saved this session first. The saved history keeps that run’s changes.".to_string(),
                        ),
                        SessionWriteError::Failed(error) => (
                            "session-history-save-failed",
                            "write-failed",
                            format!("Could not confirm the session save. {error}"),
                        ),
                    };
                    eprintln!("{detail}");
                    events.line(json!({ "type": "error", "error": detail }));
                    exit_reason = reason;
                    exit_code = EXIT_RUNTIME_ERROR;
                    status
                }
            }
        };
        state.record_session_persistence(events, status);
    }

    let result = build_result_json(&session_id, args, &config, workspace, &state, exit_reason);
    emit_run_result(args, events, json_mode, result, exit_reason, exit_code)
}

fn emit_run_result(
    args: &RunArgs,
    events: &mut EventWriter,
    json_mode: bool,
    mut result: Value,
    exit_reason: &str,
    exit_code: i32,
) -> Result<i32, Box<dyn std::error::Error>> {
    let mut code = exit_code;
    let mut reason = exit_reason;
    if code == EXIT_OK && events.error().is_some() {
        code = EXIT_RUNTIME_ERROR;
        reason = "trace-write-failed";
        result["exitReason"] = json!(reason);
    }
    if let Some(path) = args.result_json.as_deref() {
        if let Err(err) = files::write_result(path, &result) {
            let detail = format!("failed to write result json: {err}");
            eprintln!("{detail}");
            events.line(json!({ "type": "error", "error": detail }));
            if code == EXIT_OK {
                code = EXIT_RUNTIME_ERROR;
                reason = "result-write-failed";
                result["exitReason"] = json!(reason);
            }
        }
    }
    if json_mode {
        println!("{}", serde_json::to_string(&result)?);
    } else if let Some(text) = result["finalText"].as_str().filter(|text| !text.is_empty()) {
        println!("{text}");
    }
    events.run_end(reason, Some(json!({ "exitCode": code })));
    Ok(code)
}

fn valid_hex_revision(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn load_question_answers(path: &std::path::Path) -> Result<Value, Box<dyn std::error::Error>> {
    let text = std::fs::read_to_string(path)?;
    let value: Value = serde_json::from_str(&text)?;
    if !value.is_object() {
        return Err("question answers file must be a JSON object".into());
    }
    Ok(value)
}

async fn send_frame(
    client: &RpcClient,
    runtime_id: &str,
    frame: &Value,
) -> Result<(), Box<dyn std::error::Error>> {
    client
        .call("agent/send", frame_params(runtime_id, frame)?)
        .await?;
    Ok(())
}

fn frame_params(runtime_id: &str, frame: &impl serde::Serialize) -> serde_json::Result<Value> {
    let mut params = json!({ "runtimeId": runtime_id });
    params["line"] = Value::String(serde_json::to_string(frame)?);
    Ok(params)
}

pub(super) fn runtime_exit_error(
    event_name: &str,
    payload: &Value,
    runtime_id: &str,
) -> Option<String> {
    if event_name != RUNTIME_EXIT_EVENT
        || payload.get("runtimeId").and_then(Value::as_str) != Some(runtime_id)
    {
        return None;
    }
    let detail = if let Some(error) = payload.get("error").and_then(Value::as_str) {
        error.to_string()
    } else if let Some(signal) = payload.get("signal").and_then(Value::as_str) {
        format!("signal {signal}")
    } else if let Some(code) = payload.get("code").and_then(Value::as_i64) {
        format!("exit {code}")
    } else {
        "exit status unknown".to_string()
    };
    Some(format!("Agent sidecar exited ({detail})"))
}

fn build_result_json(
    session_id: &str,
    args: &RunArgs,
    config: &ResolvedLlmConfig,
    workspace: &str,
    state: &RunState,
    exit_reason: &str,
) -> Value {
    let tool_calls: Vec<Value> = state
        .tools
        .completed
        .iter()
        .map(|(name, ok, ms)| json!({ "name": name, "ok": ok, "ms": ms }))
        .collect();
    let mut result = json!({
        "v": PROTOCOL_VERSION,
        "sessionId": session_id,
        "mode": args.mode,
        "model": config.model,
        "provider": config.provider,
        "workspace": workspace,
        "finalText": state.final_text,
        "toolCalls": tool_calls,
        "usage": state.usage,
        "exitReason": exit_reason,
    });
    if let Some(status) = state.session_persistence {
        result["sessionPersistence"] = json!({ "status": status });
    }
    result
}
