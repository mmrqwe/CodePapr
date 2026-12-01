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
use crate::harness::events::{frame_to_lines, EventWriter, ToolEventDeduper, PROTOCOL_VERSION};
use crate::rpc_client::{JsonRpcError, JsonRpcNotification, RpcClient};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::io::IsTerminal;
use std::path::PathBuf;
use std::time::{Duration, Instant};
use tokio::sync::mpsc;

pub const EXIT_OK: i32 = 0;
pub const EXIT_RUNTIME_ERROR: i32 = 1;
pub const EXIT_TIMEOUT: i32 = 2;
pub const EXIT_DENIED: i32 = 3;
pub const EXIT_INTERRUPTED: i32 = 130;

const HARNESS_HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const MEMORY_FINALIZE_TIMEOUT: Duration = Duration::from_secs(22);
const MEMORY_RPC_TIMEOUT: Duration = Duration::from_secs(3);
const RUNTIME_EXIT_EVENT: &str = "agent-runtime://exit";
/// After a local cancel we let in-flight tool-host activity settle so every
/// tool.start gets an end/cancel line before we give up on the runtime.
const CANCEL_GRACE: Duration = Duration::from_secs(10);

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

    #[arg(long, help = "Auto-approve all permission requests (evaluation default)")]
    pub yolo: bool,

    #[arg(long, help = "JSON allowlist of permission rules; deny otherwise")]
    pub permission: Option<PathBuf>,

    #[arg(long, help = "Plan-mode question policy: answer with the provided JSON map or the first option")]
    pub question_auto: bool,

    #[arg(long, value_parser = ["default", "minimal"], help = "Agent tool surface: default = full desktop tool set (mode-filtered), minimal = 7 core tools (read/edit/write/grep/bash/websearch/webfetch). Overrides the saved desktop setting when given")]
    pub tools_preset: Option<String>,

    #[arg(long, help = "JSON object mapping question text to answers (implies --question-auto)")]
    pub question_answers: Option<PathBuf>,

    #[arg(long, help = "Overall run deadline in milliseconds (2 -> exit code on hit)")]
    pub timeout_ms: Option<u64>,

    #[arg(long, help = "Session id for the run (default: generated)")]
    pub session_id: Option<String>,

    #[arg(long, help = "Append versioned NDJSON event trace to this file")]
    pub events_jsonl: Option<PathBuf>,

    #[arg(long, help = "Write the machine-readable result document to this file")]
    pub result_json: Option<PathBuf>,
}

struct ToolCallRecord {
    name: String,
    started: Instant,
    finished: bool,
    ok: bool,
}

struct RunState {
    tool_calls_by_id: HashMap<String, ToolCallRecord>,
    tool_calls: Vec<(String, bool, u128)>,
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

const BOOTSTRAP_MESSAGE_ID: &str = "session-bootstrap";

fn valid_session_message(message: &Value) -> bool {
    message["id"].as_str().is_some_and(|id| !id.trim().is_empty())
        && matches!(
            message["role"].as_str(),
            Some("system" | "user" | "assistant" | "tool" | "error")
        )
        && message["content"].is_string()
        && message["timestamp"].is_i64()
}

fn strip_bootstrap(messages: &mut Vec<Value>) {
    messages.retain(|item| item["id"].as_str() != Some(BOOTSTRAP_MESSAGE_ID));
}

fn read_context_message_ids(value: Option<&Value>) -> Result<Option<Vec<String>>, &'static str> {
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Array(ids)) => ids
            .iter()
            .map(|id| id.as_str().map(str::to_owned).ok_or("Invalid context message id"))
            .collect::<Result<Vec<_>, _>>()
            .map(Some),
        _ => Err("Invalid session context projection"),
    }
}

fn valid_context_projection(ids: &[String], archive_ids: &HashSet<&str>) -> bool {
    let mut seen = HashSet::with_capacity(ids.len());
    ids.iter()
        .all(|id| archive_ids.contains(id.as_str()) && seen.insert(id.as_str()))
}

fn place_session_checkpoints(archive: &mut Vec<Value>, ids: &[String], addition_start: usize) {
    let checkpoints: Vec<_> = archive[addition_start..]
        .iter()
        .filter(|row| row["role"] == "assistant" && row["hidden"] == true && row["synthetic"] == true)
        .filter_map(|row| {
            let id = row["id"].as_str()?;
            let checkpoint = row["contextCheckpoint"].as_object()?;
            let next = ids
                .iter()
                .position(|active| active == id)
                .and_then(|index| ids.get(index + 1))
                .map(String::as_str)
                .or_else(|| checkpoint.get("retainedTailStartMessageId").and_then(Value::as_str))?;
            Some((id.to_owned(), next.to_owned()))
        })
        .collect();
    for (id, next) in checkpoints {
        let from = archive.iter().position(|row| row["id"] == id);
        let to = archive.iter().position(|row| row["id"] == next);
        if let (Some(from), Some(to)) = (from, to) {
            if to < from {
                let row = archive.remove(from);
                archive.insert(to, row);
            }
        }
    }
}

impl RunState {
    fn new() -> Self {
        Self {
            tool_calls_by_id: HashMap::new(),
            tool_calls: Vec::new(),
            final_text: String::new(),
            usage: None,
            session_mirror: Vec::new(),
            context_message_ids: None,
            has_history_update: false,
            session_persistence: None,
        }
    }

    /// The runtime log can drop folded messages. Only raw additions can
    /// extend the saved transcript, while the projection selects model input.
    fn absorb_result_messages(&mut self, message: &Value) {
        let compacted = message["compacted"].as_bool() == Some(true);
        let Ok(context_ids) = read_context_message_ids(message.get("contextMessageIds")) else {
            return;
        };
        if (compacted || self.context_message_ids.is_some()) && context_ids.is_none() {
            return;
        }
        let archive_delta = match message.get("archiveMessages") {
            Some(delta) => delta.as_array(),
            None if !compacted && context_ids.is_none() => message["deltaMessages"].as_array(),
            None => None,
        };
        let Some(messages) = archive_delta else { return };
        if !messages.iter().all(valid_session_message) {
            return;
        }
        let mut messages = messages.clone();
        strip_bootstrap(&mut messages);
        if messages.is_empty() {
            return;
        }
        let mut archive_ids: HashSet<_> = self.session_mirror
            .iter()
            .filter_map(|row| row["id"].as_str())
            .collect();
        if !messages.iter().all(|row| row["id"].as_str().is_some_and(|id| archive_ids.insert(id))) {
            return;
        }
        if context_ids.as_ref().is_some_and(|ids| !valid_context_projection(ids, &archive_ids)) {
            return;
        }
        let addition_start = self.session_mirror.len();
        self.session_mirror.extend(messages);
        if let Some(ids) = &context_ids {
            place_session_checkpoints(&mut self.session_mirror, ids, addition_start);
        }
        self.context_message_ids = context_ids;
        self.has_history_update = true;
    }

    fn record_session_persistence(&mut self, events: &mut EventWriter, status: &'static str) {
        self.session_persistence = Some(status);
        events.line(json!({ "type": "session.persistence", "status": status }));
    }

    fn track_stream_event(&mut self, event: &Value) {
        let event_type = event.get("type").and_then(Value::as_str).unwrap_or("");
        match event_type {
            "tool-call-start" => {
                let id = event.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string();
                let name = event.get("toolName").and_then(Value::as_str).unwrap_or("unknown").to_string();
                if !id.is_empty() && !self.tool_calls_by_id.contains_key(&id) {
                    self.tool_calls_by_id.insert(
                        id,
                        ToolCallRecord { name, started: Instant::now(), finished: false, ok: false },
                    );
                }
            }
            "tool-call-end" => {
                let id = event.get("toolCallId").and_then(Value::as_str).unwrap_or("").to_string();
                if let Some(record) = self.tool_calls_by_id.get_mut(&id) {
                    record.finished = true;
                    record.ok = event.get("success").and_then(Value::as_bool).unwrap_or(true);
                    self.tool_calls.push((
                        record.name.clone(),
                        record.ok,
                        record.started.elapsed().as_millis(),
                    ));
                }
            }
            _ => {}
        }
    }

    /// Close calls that never received an end event. Returns the closed
    /// `(toolCallId, toolName, elapsedMs)` triples so the caller can emit
    /// matching synthetic `tool.end` trace lines: the v1 protocol promises
    /// every started tool gets an end/cancel line on timeout/cancel.
    fn close_unfinished_tool_calls(&mut self) -> Vec<(String, String, u128)> {
        let ids: Vec<String> = self.tool_calls_by_id.keys().cloned().collect();
        let mut closed = Vec::new();
        for id in ids {
            if let Some(record) = self.tool_calls_by_id.get_mut(&id) {
                if !record.finished {
                    record.finished = true;
                    let elapsed = record.started.elapsed().as_millis();
                    closed.push((id, record.name.clone(), elapsed));
                    self.tool_calls.push((record.name.clone(), false, elapsed));
                }
            }
        }
        closed
    }
}

pub async fn run(
    client: &RpcClient,
    workspace: &str,
    args: RunArgs,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    json_mode: bool,
) -> i32 {
    let mut events = match args.events_jsonl.as_deref() {
        Some(path) => match EventWriter::new(path, args.session_id.clone().unwrap_or_default()) {
            Ok(writer) => writer,
            Err(err) => {
                eprintln!("failed to create events file: {err}");
                return EXIT_RUNTIME_ERROR;
            }
        },
        None => EventWriter::null(String::new()),
    };

    match drive(client, workspace, &args, event_rx, &mut events, json_mode).await {
        Ok(code) => code,
        Err(message) => {
            eprintln!("run failed: {message}");
            EXIT_RUNTIME_ERROR
        }
    }
}

async fn drive(
    client: &RpcClient,
    workspace: &str,
    args: &RunArgs,
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    events: &mut EventWriter,
    json_mode: bool,
) -> Result<i32, Box<dyn std::error::Error>> {
    let session_id = args
        .session_id
        .clone()
        .unwrap_or_else(|| format!("cli-run-{}", std::process::id()));
    let allowlist = match args.permission.as_deref() {
        Some(path) => Some(Allowlist::load(path)?),
        None => None,
    };
    let question_answers = match args.question_answers.as_deref() {
        Some(path) => Some(load_question_answers(path)?),
        None => None,
    };

    let config = resolve_llm_config(
        client,
        args.provider.as_deref(),
        args.api_key.as_deref(),
        args.base_url.as_deref(),
        args.model.as_deref(),
    )
    .await?;

    let prompt = match resolve_prompt(args.prompt.as_deref()) {
        Some(prompt) => prompt,
        None => {
            return Err("no prompt provided (argument or piped stdin)".into());
        }
    };

    let mut state = RunState::new();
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
                let result = build_result_json(
                    &session_id, args, &config, workspace, question_answers.as_ref(), &state, reason,
                );
                return emit_run_result(args, events, json_mode, &result, reason, EXIT_RUNTIME_ERROR);
            }
        }
    } else {
        (None, None)
    };

    let start_res = client.call("agent/start", json!({})).await?;
    let runtime_id = start_res
        .get("runtimeId")
        .and_then(|v| v.as_str())
        .ok_or("agent/start returned no runtimeId")?
        .to_string();

    // ── Capability handshake: no silent fallback to legacy frames ──
    let init_request_id = format!("hinit-{}", std::process::id());
    let run_request_id = format("hrun", std::process::id());
    send_frame(client, &runtime_id, &json!({ "type": "harness/ping" })).await?;
    if let Err(err) = wait_for_frames(event_rx, HARNESS_HANDSHAKE_TIMEOUT, &runtime_id, &mut |message| {
        message.get("type").and_then(Value::as_str) == Some("harness-pong")
    })
    .await
    {
        let _ = client.call("agent/stop", json!({ "runtimeId": runtime_id })).await;
        return Err(format!(
            "{err}: sidecar lacks harness capability. Build it first: npm run build:sidecar (and upgrade codepapr-server). NOT falling back to the legacy tool table."
        )
        .into());
    }

    let saved = load_saved_settings(client).await;
    let settings_override =
        apply_tools_preset(harness_settings_override(&config, saved.as_ref()), args.tools_preset.as_deref());
    let mut policy = json!({});
    if args.question_auto || question_answers.is_some() {
        let mut question = json!({ "mode": "auto-default" });
        if let Some(answers) = &question_answers {
            question["answers"] = answers.clone();
        }
        policy["question"] = question;
    }
    let mut init_payload = json!({
        "requestId": init_request_id,
        "workspacePath": workspace,
        "mode": args.mode,
        "settingsOverride": settings_override,
        "systemPromptOverride": args.system_prompt,
        "policy": policy,
    });
    let allow_project_memory = !latest_user_turn_is_roleplay(&state.session_mirror);
    if allow_project_memory && init_payload["settingsOverride"]["agentToolProfile"].as_str() != Some("minimal") {
        match load_project_memory(client, workspace).await {
            Ok(content) => init_payload["memorySection"] = json!(content),
            Err(_) => eprintln!("warning: project memory could not be read; continuing with the available context"),
        }
    }
    init_payload["memoryMaintenance"] = json!(allow_project_memory);
    send_frame(client, &runtime_id, &json!({ "type": "harness/init", "payload": init_payload })).await?;
    // harness-ready carries the effective LLM tool surface; record it in
    // run.start so evaluation tooling can verify profile/mode filtering
    // end-to-end (e.g. --tools-preset minimal => exactly the 7 allowlist ids).
    let mut harness_tool_names: Vec<String> = Vec::new();
    let mut memory_maintenance = false;
    if let Err(err) = wait_for_frames(event_rx, HARNESS_HANDSHAKE_TIMEOUT, &runtime_id, &mut |message| {
        if message.get("type").and_then(Value::as_str) != Some("harness-ready") {
            return false;
        }
        if let Some(names) = message.get("toolNames").and_then(Value::as_array) {
            harness_tool_names = names.iter().filter_map(Value::as_str).map(str::to_string).collect();
        }
        memory_maintenance = allow_project_memory
            && message.get("memoryMaintenance").and_then(Value::as_bool) == Some(true);
        true
    })
    .await
    {
        let _ = client.call("agent/stop", json!({ "runtimeId": runtime_id })).await;
        return Err(format!("harness/init handshake failed: {err}").into());
    }

    let deadline = args
        .timeout_ms
        .map(|ms| Instant::now() + Duration::from_millis(ms.min(24 * 3600 * 1000)));

    // Host-level yolo silently defeats the harness permission policy: the
    // host auto-approves external paths, so --permission rules and the
    // deny-by-default exit-3 contract never fire. Make that visible.
    if !args.yolo {
        if let Ok(policy) = client.call("fs/getExternalAccessPolicy", json!({})).await {
            if policy.get("yolo").and_then(Value::as_bool) == Some(true) {
                eprintln!(
                    "warning: host external-access policy has yolo=true; external paths will be \
                     auto-approved and --permission rules will never fire. Disable YOLO in the \
                     desktop permission settings for strict harness semantics."
                );
            }
        }
    }

    events.run_start(&args.mode, &config.model, &config.provider, workspace, &harness_tool_names);

    let mut run_payload = json!({
        "requestId": run_request_id,
        "sessionId": session_id,
        "prompt": prompt,
        "captureTranscript": args.session_id.is_some(),
    });
    if args.session_id.is_some() {
        run_payload["history"] = Value::Array(state.session_mirror.clone());
    }
    if let Some(ids) = &state.context_message_ids {
        run_payload["contextMessageIds"] = json!(ids);
    }
    send_frame(
        client,
        &runtime_id,
        &json!({ "type": "harness/run", "payload": run_payload }),
    )
    .await?;

    let mut dedup = ToolEventDeduper::default();
    let mut exit_reason: &'static str = "error";
    let mut exit_code = EXIT_RUNTIME_ERROR;
    let mut denied = false;
    let mut timed_out = false;
    let mut interrupted = false;
    let mut memory_deadline: Option<Instant> = None;

    loop {
        let active_deadline = memory_deadline.or(deadline);
        let recv_budget = match active_deadline {
            Some(at) => at.saturating_duration_since(Instant::now()),
            None => Duration::from_secs(3600 * 24),
        };
        if active_deadline.is_some() && recv_budget.is_zero() {
            timed_out = memory_deadline.is_none();
            break;
        }
        let notified = tokio::select! {
            result = tokio::time::timeout(recv_budget, event_rx.recv()) => result,
            _ = tokio::signal::ctrl_c() => {
                interrupted = memory_deadline.is_none();
                break;
            }
        };
        let notif = match notified {
            Ok(Some(notif)) => notif,
            Ok(None) => {
                // server channel closed mid-run: treat as a runtime error and
                // let the finalizer below normalize state.
                break;
            }
            Err(_elapsed) => {
                timed_out = memory_deadline.is_none();
                break;
            }
        };
        if notif.method != "event" {
            continue;
        }
        let event_name = notif.params.get("event").and_then(Value::as_str).unwrap_or("");
        let payload = notif.params.get("payload").cloned().unwrap_or(Value::Null);
        let frame_runtime = payload.get("runtimeId").and_then(Value::as_str).unwrap_or("");
        if !frame_runtime.is_empty() && frame_runtime != runtime_id {
            continue;
        }

        if let Some(error) = runtime_exit_error(event_name, &payload, &runtime_id) {
            if memory_deadline.is_some() {
                break;
            }
            eprintln!("{error}");
            events.line(json!({ "type": "error", "error": error }));
            break;
        }

        if event_name == "agent-runtime://permission-request" {
            let request_id = payload.get("requestId").and_then(Value::as_str).unwrap_or("").to_string();
            let kind = payload.get("kind").and_then(Value::as_str).unwrap_or("externalPath");
            let operation = payload.get("operation").and_then(Value::as_str).unwrap_or("unknown");
            let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
            let tool = payload.get("toolName").and_then(Value::as_str);
            // dangerousCommand：path 承载命令文本，展示 reason 便于日志核对。
            let command_text = payload.get("command").and_then(Value::as_str);
            let approved = args.yolo
                || allowlist
                    .as_ref()
                    .is_some_and(|list| list.is_allowed(tool, Some(operation), Some(path)));
            events.line(json!({
                "type": "permission",
                "kind": kind,
                "operation": operation,
                "path": path,
                "command": command_text,
                "reason": payload.get("reason").and_then(Value::as_str),
                "toolName": tool,
                "approved": approved,
            }));
            let _ = client
                .call(
                    "agent/respondPermission",
                    json!({ "requestId": request_id, "approved": approved, "scope": "once" }),
                )
                .await;
            if !approved {
                // dangerousCommand 在无人值守模式默认拒绝：只把拒绝作为工具错误
                // 回给 agent（agent 可改走非破坏性路径继续），不像外部路径拒绝
                // 那样中断整个 run —— 后者会破坏「Block 只报错不中止」的旧语义。
                if kind != "dangerousCommand" {
                    denied = true;
                    break;
                }
                continue;
            }
            continue;
        }

        if event_name != "agent-runtime://frame" {
            continue;
        }
        let Some(message) = payload.get("message") else { continue };
        let frame_type = message.get("type").and_then(Value::as_str).unwrap_or("");

        if memory_maintenance && frame_runtime == runtime_id {
            let own_memory_frame = message.get("requestId").and_then(Value::as_str)
                == Some(run_request_id.as_str());
            if own_memory_frame && frame_type == "harness-memory-request" {
                let remaining = active_deadline
                    .map(|at| at.saturating_duration_since(Instant::now()))
                    .unwrap_or(MEMORY_RPC_TIMEOUT);
                let rpc_timeout = remaining.min(MEMORY_RPC_TIMEOUT);
                let _ = tokio::time::timeout(
                    rpc_timeout,
                    answer_memory_request(client, &runtime_id, workspace, &run_request_id, message, rpc_timeout),
                )
                .await;
                continue;
            }
            if own_memory_frame && frame_type == "harness-memory-finished" && memory_deadline.is_some() {
                let outcome = message.get("outcome").and_then(Value::as_str).unwrap_or("failed");
                let outcome = match outcome {
                    "updated" | "nochange" | "rejected" | "timeout" | "skipped" => outcome,
                    _ => "failed",
                };
                events.line(json!({ "type": "memory.maintenance", "outcome": outcome }));
                if matches!(outcome, "failed" | "rejected" | "timeout") {
                    eprintln!("warning: project memory maintenance ended with {outcome}");
                }
                memory_deadline = None;
                break;
            }
        }
        if memory_deadline.is_some() {
            continue;
        }

        if frame_type == "stream" {
            if let Some(event) = message.get("event") {
                state.track_stream_event(event);
            }
        }
        for line in dedup.filter(frame_to_lines(message)) {
            events.line(line);
        }

        match frame_type {
            "result" if message["requestId"].as_str() == Some(run_request_id.as_str()) => {
                if let Some(content) = message
                    .pointer("/response/content")
                    .and_then(Value::as_str)
                {
                    state.final_text = content.to_string();
                }
                state.usage = message.pointer("/response/cacheStats").cloned();
                if args.session_id.is_some() {
                    state.absorb_result_messages(message);
                }
                exit_reason = "completed";
                exit_code = EXIT_OK;
                if memory_maintenance {
                    let at = Instant::now() + MEMORY_FINALIZE_TIMEOUT;
                    memory_deadline = Some(deadline.map_or(at, |run_at| at.min(run_at)));
                    continue;
                }
                break;
            }
            "error" => {
                let error = message.get("error").and_then(Value::as_str).unwrap_or("agent error");
                eprintln!("agent error: {error}");
                events.line(json!({ "type": "error", "error": error }));
                exit_reason = "error";
                exit_code = EXIT_RUNTIME_ERROR;
                break;
            }
            "cancelled" => {
                exit_reason = if timed_out {
                    "timeout"
                } else if interrupted {
                    "cancelled"
                } else {
                    "error"
                };
                break;
            }
            "harness-pong" | "harness-ready" => {}
            _ => {}
        }
    }
    if memory_deadline.is_some() {
        events.line(json!({ "type": "memory.maintenance", "outcome": "unconfirmed" }));
        eprintln!("warning: project memory maintenance did not confirm completion");
    }

    // Normalize exit state after the loop: cancel/timeout/deny override the
    // "error" default; an explicit `completed` from the result arm stands.
    if timed_out {
        exit_reason = "timeout";
        exit_code = EXIT_TIMEOUT;
    } else if denied {
        exit_reason = "denied";
        exit_code = EXIT_DENIED;
    } else if interrupted {
        exit_reason = "cancelled";
        exit_code = EXIT_INTERRUPTED;
    }

    // Best-effort cancel + grace so hosted tools emit end events on timeout.
    if timed_out || interrupted || denied {
        let _ = send_frame(
            client,
            &runtime_id,
            &json!({ "type": "cancel-session", "requestId": run_request_id }),
        )
        .await;
        let grace_deadline = Instant::now() + CANCEL_GRACE;
        while Instant::now() < grace_deadline {
            let Ok(maybe) =
                tokio::time::timeout(Duration::from_millis(200), event_rx.recv()).await
            else {
                break;
            };
            let Some(notif) = maybe else { break };
            if notif.method != "event" {
                continue;
            }
            let payload = notif.params.get("payload").cloned().unwrap_or(Value::Null);
            let event_name = notif.params.get("event").and_then(Value::as_str).unwrap_or("");
            let frame_runtime = payload.get("runtimeId").and_then(Value::as_str).unwrap_or("");
            if !frame_runtime.is_empty() && frame_runtime != runtime_id {
                continue;
            }
            if event_name == RUNTIME_EXIT_EVENT && frame_runtime == runtime_id {
                break;
            }
            if event_name == "agent-runtime://frame" {
                if let Some(message) = payload.get("message") {
                    let frame_type = message.get("type").and_then(Value::as_str).unwrap_or("");
                    if frame_type == "stream" {
                        if let Some(event) = message.get("event") {
                            state.track_stream_event(event);
                        }
                    }
                    for line in dedup.filter(frame_to_lines(message)) {
                        events.line(line);
                    }
                    // Cancelled is the expected ACK; result/error mean the
                    // turn finished anyway — stop waiting either way.
                    if matches!(frame_type, "cancelled" | "result" | "error") {
                        break;
                    }
                }
            }
        }
    }
    let closed_tools = state.close_unfinished_tool_calls();
    for line in dedup.flush() {
        events.line(line);
    }
    for (tool_call_id, tool_name, ms) in closed_tools {
        events.line(json!({
            "type": "tool.end",
            "toolCallId": tool_call_id,
            "toolName": tool_name,
            "success": false,
            "errorPreview": format!(
                "tool call not completed ({}); {ms}ms elapsed",
                if timed_out { "timeout" } else { "cancel" }
            ),
        }));
    }
    let _ = client.call("agent/stop", json!({ "runtimeId": runtime_id })).await;

    if args.session_id.is_some() {
        let status = if exit_code != EXIT_OK {
            "not-attempted"
        } else {
            let persist = if state.has_history_update {
                persist_session_history(
                    client, workspace, &config, &session_id, &state,
                    expected_revision.as_deref(),
                    expected_context_revision.as_deref(),
                ).await
            } else {
                Err(SessionWriteError::Failed("The agent did not return a usable history update".into()))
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

    let result = build_result_json(
        &session_id,
        args,
        &config,
        workspace,
        question_answers.as_ref(),
        &state,
        exit_reason,
    );
    emit_run_result(args, events, json_mode, &result, exit_reason, exit_code)
}

fn emit_run_result(
    args: &RunArgs,
    events: &mut EventWriter,
    json_mode: bool,
    result: &Value,
    exit_reason: &str,
    exit_code: i32,
) -> Result<i32, Box<dyn std::error::Error>> {
    if let Some(path) = args.result_json.as_deref() {
        if let Err(err) = std::fs::write(path, serde_json::to_vec_pretty(result)?) {
            eprintln!("failed to write result json: {err}");
        }
    }
    if json_mode {
        println!("{}", serde_json::to_string(result)?);
    } else if let Some(text) = result["finalText"].as_str().filter(|text| !text.is_empty()) {
        println!("{text}");
    }
    events.run_end(exit_reason, Some(json!({ "exitCode": exit_code })));
    Ok(exit_code)
}

fn format(prefix: &str, id: u32) -> String {
    format!("{prefix}-{id}")
}

/// settingsOverride = desktop's saved settings as the base (same object the
/// desktop agent runtime boots from), with provider resolution applied on
/// top. Without this the harness would start from stock defaults whose
/// thinking/tool-round settings may not match the user's model (real-world
/// 4xx seen with `thinking` on response-format endpoints).
fn harness_settings_override(config: &ResolvedLlmConfig, saved: Option<&Value>) -> Value {
    let mut base = match saved {
        Some(Value::Object(map)) => map.clone(),
        _ => serde_json::Map::new(),
    };
    if !config.matches_saved_route(saved) {
        base.remove("extraHeaders");
        base.remove("requestBodyOverrides");
    }
    base.insert("apiMode".into(), json!(config.api_mode()));
    base.insert("apiFormat".into(), json!(config.api_format));
    base.insert("provider".into(), json!(config.provider));
    base.insert("baseURL".into(), json!(config.base_url));
    base.insert("apiKey".into(), json!(config.api_key));
    base.insert("model".into(), json!(config.model));
    Value::Object(base)
}

/// CLI explicit `--tools-preset` wins over the saved desktop `agentToolProfile`
/// (evaluation convenience); when omitted the saved/default value flows through.
fn apply_tools_preset(mut override_: Value, preset: Option<&str>) -> Value {
    if let Some(preset) = preset {
        override_["agentToolProfile"] = json!(preset);
    }
    override_
}

/// Read complete project memory through the host for the session bootstrap.
async fn load_project_memory(
    client: &RpcClient,
    workspace: &str,
) -> Result<Option<String>, Box<dyn std::error::Error>> {
    let result = client
        .call("fs/readMemoryFile", json!({ "workspacePath": workspace }))
        .await?;
    match result {
        Value::Null => Ok(None),
        Value::String(content) => Ok(Some(content)),
        _ => Err("Invalid project memory response".into()),
    }
}

fn latest_user_turn_is_roleplay(messages: &[Value]) -> bool {
    messages.iter().rev().find(|message| {
        message["role"].as_str() == Some("user")
            && message["synthetic"].as_bool() != Some(true)
            && message["hidden"].as_bool() != Some(true)
            && message["contextCheckpoint"].is_null()
            && message["metadata"]["contextCheckpoint"].is_null()
            && !is_tool_image_history_row(message)
    }).is_some_and(|message| message["projectMemoryScope"].as_str() == Some("roleplay"))
}

fn is_tool_image_history_row(message: &Value) -> bool {
    if message["metadata"]["toolImage"] == true {
        return true;
    }
    message["images"].as_array().is_some_and(|images| !images.is_empty())
        && message["content"].as_str()
            .and_then(|text| text.strip_prefix("[Image from tool "))
            .and_then(|text| text.strip_suffix(']'))
            .is_some_and(|name| !name.is_empty() && !name.contains([']', '\r', '\n']))
}

fn memory_read_reply(response: Value) -> Value {
    match response {
        // Older external hosts return just the project memory text.
        Value::Null | Value::String(_) => json!({ "ok": true, "content": response }),
        Value::Object(ref fields) if fields.get("content").is_some_and(|value| value.is_null() || value.is_string())
            && fields.get("revision").and_then(Value::as_str).is_some_and(valid_hex_revision) =>
        {
            json!({ "ok": true, "content": response["content"], "revision": response["revision"] })
        }
        _ => json!({ "ok": false, "reason": "unavailable" }),
    }
}

async fn answer_memory_request(
    client: &RpcClient,
    runtime_id: &str,
    workspace: &str,
    request_id: &str,
    frame: &Value,
    rpc_timeout: Duration,
) -> Result<(), Box<dyn std::error::Error>> {
    let operation_id = frame.get("operationId").and_then(Value::as_str).ok_or("missing memory operation id")?;
    let operation = &frame["operation"];
    let reply = match operation["kind"].as_str() {
        Some("read") => match client.call("fs/readMemoryFile", json!({
            "workspacePath": workspace,
            "withRevision": true,
        })).await {
            Ok(response) => memory_read_reply(response),
            Err(_) => json!({ "ok": false, "reason": "unavailable" }),
        },
        Some("write") => {
            let content = operation["content"].as_str().filter(|text| text.len() <= 64_000);
            let expected = operation.get("expectedContent").filter(|value| {
                value.is_null() || value.as_str().is_some_and(|text| text.len() <= 64_000)
            });
            let deadline = operation.get("deadlineUnixMs")
                .map(|value| value.as_i64().filter(|deadline| *deadline > 0).ok_or(()))
                .transpose();
            let revision = operation.get("expectedRevision")
                .map(|value| value.as_str().filter(|revision| valid_hex_revision(revision)).ok_or(()))
                .transpose();
            if let (Some(content), Some(expected), Ok(deadline), Ok(revision)) = (content, expected, deadline, revision) {
                // The host must abandon a queued write when this process stops waiting for it.
                let rpc_deadline = codepapr_core::shared::unix_millis()?
                    .saturating_add(rpc_timeout.as_millis() as i64);
                let mut expectation = json!({
                    "content": expected,
                    "deadlineUnixMs": deadline.map_or(rpc_deadline, |deadline| deadline.min(rpc_deadline)),
                });
                if let Some(revision) = revision {
                    expectation["revision"] = json!(revision);
                }
                match client.call("fs/writeTextFile", json!({
                    "workspacePath": workspace,
                    "relativePath": ".CodePapr/MEMORY.md",
                    "content": content,
                    "expectedMemory": expectation,
                })).await {
                    Ok(_) => json!({ "ok": true }),
                    Err(error) if error.downcast_ref::<JsonRpcError>()
                        .is_some_and(|rpc| rpc.message == "memory-write-conflict") => {
                        json!({ "ok": false, "reason": "conflict" })
                    }
                    Err(error) if error.downcast_ref::<JsonRpcError>()
                        .is_some_and(|rpc| rpc.message == "memory-write-expired") => {
                        json!({ "ok": false, "reason": "expired" })
                    }
                    Err(_) => json!({ "ok": false, "reason": "unavailable" }),
                }
            } else {
                json!({ "ok": false, "reason": "unavailable" })
            }
        }
        _ => json!({ "ok": false, "reason": "unavailable" }),
    };
    send_frame(client, runtime_id, &json!({
        "type": "harness/memory-response",
        "requestId": request_id,
        "operationId": operation_id,
        "reply": reply,
    })).await
}

struct SessionHistorySnapshot {
    messages: Vec<Value>,
    revision: Option<String>,
    context_message_ids: Option<Vec<String>>,
    context_revision: Option<String>,
}

async fn load_session_history(
    client: &RpcClient,
    workspace: &str,
    session_id: &str,
) -> Result<SessionHistorySnapshot, Box<dyn std::error::Error>> {
    if session_id.trim().is_empty() {
        return Err("Session id cannot be blank".into());
    }
    let response = client
        .call(
            "db/loadSessionSnapshot",
            json!({ "workspacePath": workspace, "sessionId": session_id }),
        )
        .await?;
    Ok(parse_session_history(&response)?)
}

fn valid_hex_revision(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn parse_session_history(response: &Value) -> Result<SessionHistorySnapshot, &'static str> {
    let revision = match response.get("revision") {
        Some(Value::Null) => None,
        Some(Value::String(value)) if valid_hex_revision(value) => Some(value.clone()),
        _ => return Err("Host returned a missing or invalid session revision"),
    };
    let context_revision = match response.get("contextRevision") {
        None => None,
        Some(Value::String(value)) if valid_hex_revision(value) => Some(value.clone()),
        _ => return Err("Host returned an invalid session context revision"),
    };
    let raw = response["messagesJson"]
        .as_str()
        .ok_or("Host returned no session history document")?;
    let mut messages: Vec<Value> = serde_json::from_str(raw)
        .map_err(|_| "Host returned a malformed session history document")?;
    if (revision.is_none() && !messages.is_empty()) || !messages.iter().all(valid_session_message) {
        return Err("Host returned an inconsistent or malformed session history snapshot");
    }
    strip_bootstrap(&mut messages);
    let archive_ids: HashSet<_> = messages.iter().filter_map(|row| row["id"].as_str()).collect();
    let context_message_ids = read_context_message_ids(response.get("contextMessageIds"))?;
    if archive_ids.len() != messages.len() || context_message_ids.as_ref().is_some_and(|ids| {
        revision.is_none() || context_revision.is_none() || !valid_context_projection(ids, &archive_ids)
    }) {
        return Err("Host returned an inconsistent session context snapshot");
    }
    Ok(SessionHistorySnapshot { messages, revision, context_message_ids, context_revision })
}

enum SessionWriteError {
    Conflict,
    Failed(String),
}

async fn persist_session_history(
    client: &RpcClient,
    workspace: &str,
    config: &ResolvedLlmConfig,
    session_id: &str,
    state: &RunState,
    expected_revision: Option<&str>,
    expected_context_revision: Option<&str>,
) -> Result<(), SessionWriteError> {
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let session = json!({
        "id": session_id,
        "name": session_id,
        "provider": config.provider,
        "model": config.model,
        "createdAt": now_ms,
        "updatedAt": now_ms,
    });
    let messages_json = serde_json::to_string(&state.session_mirror)
        .map_err(|error| SessionWriteError::Failed(error.to_string()))?;
    let mut params = json!({
        "workspacePath": workspace,
        "sessionId": session_id,
        "sessionJson": session.to_string(),
        "messagesJson": messages_json,
        "expectedRevision": expected_revision,
    });
    if let Some(revision) = expected_context_revision {
        params["expectedContextRevision"] = json!(revision);
    } else if state.context_message_ids.is_some() {
        return Err(SessionWriteError::Failed("The host cannot save a session context projection".into()));
    }
    if let Some(ids) = &state.context_message_ids {
        params["contextMessageIds"] = json!(ids);
    }
    match client
        .call("db/saveSessionSnapshot", params)
        .await
    {
        Ok(response) if response["ok"].as_bool() == Some(true) => Ok(()),
        Ok(_) => Err(SessionWriteError::Failed("Host did not confirm session save".into())),
        Err(error) if error.downcast_ref::<JsonRpcError>()
            .is_some_and(|rpc| rpc.message == "session-history-conflict") => {
            Err(SessionWriteError::Conflict)
        }
        Err(error) => Err(SessionWriteError::Failed(error.to_string())),
    }
}

fn resolve_prompt(arg: Option<&str>) -> Option<String> {
    if let Some(arg) = arg {
        return Some(arg.to_string());
    }
    use std::io::Read;
    if !std::io::stdin().is_terminal() {
        let mut buf = String::new();
        if std::io::stdin().read_to_string(&mut buf).is_ok() {
            let trimmed = buf.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    None
}

fn load_question_answers(path: &std::path::Path) -> Result<Value, Box<dyn std::error::Error>> {
    let text = std::fs::read_to_string(path)?;
    let value: Value = serde_json::from_str(&text)?;
    if !value.is_object() {
        return Err("question answers file must be a JSON object".into());
    }
    Ok(value)
}

async fn send_frame(client: &RpcClient, runtime_id: &str, frame: &Value) -> Result<(), Box<dyn std::error::Error>> {
    client
        .call(
            "agent/send",
            json!({ "runtimeId": runtime_id, "line": serde_json::to_string(frame)? }),
        )
        .await?;
    Ok(())
}

fn runtime_exit_error(event_name: &str, payload: &Value, runtime_id: &str) -> Option<String> {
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

async fn wait_for_frames(
    event_rx: &mut mpsc::UnboundedReceiver<JsonRpcNotification>,
    timeout: Duration,
    runtime_id: &str,
    predicate: &mut dyn FnMut(&Value) -> bool,
) -> Result<(), String> {
    let deadline = Instant::now() + timeout;
    loop {
        let budget = deadline.saturating_duration_since(Instant::now());
        if budget.is_zero() {
            return Err("timed out waiting for harness handshake frame".to_string());
        }
        let notif = match tokio::time::timeout(budget, event_rx.recv()).await {
            Ok(Some(notif)) => notif,
            Ok(None) => return Err("server disconnected during harness handshake".to_string()),
            Err(_) => return Err("timed out waiting for harness handshake frame".to_string()),
        };
        if notif.method != "event" {
            continue;
        }
        let payload = notif.params.get("payload").cloned().unwrap_or(Value::Null);
        let frame_runtime = payload.get("runtimeId").and_then(Value::as_str).unwrap_or("");
        if !frame_runtime.is_empty() && frame_runtime != runtime_id {
            continue;
        }
        let event_name = notif.params.get("event").and_then(Value::as_str).unwrap_or("");
        if let Some(error) = runtime_exit_error(event_name, &payload, runtime_id) {
            return Err(error);
        }
        if event_name != "agent-runtime://frame" {
            continue;
        }
        if let Some(message) = payload.get("message") {
            if predicate(message) {
                return Ok(());
            }
            if message.get("type").and_then(Value::as_str) == Some("error") {
                let err = message.get("error").and_then(Value::as_str).unwrap_or("unknown");
                return Err(format!("sidecar error during handshake: {err}"));
            }
        }
    }
}

fn build_result_json(
    session_id: &str,
    args: &RunArgs,
    config: &ResolvedLlmConfig,
    workspace: &str,
    _answers: Option<&Value>,
    state: &RunState,
    exit_reason: &str,
) -> Value {
    let tool_calls: Vec<Value> = state
        .tool_calls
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

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn handshake_stops_only_for_its_own_runtime_exit() {
        let (events, mut receiver) = mpsc::unbounded_channel();
        for payload in [
            json!({ "runtimeId": "other", "code": 1 }),
            json!({ "code": 2 }),
            json!({ "runtimeId": "active", "code": 7 }),
        ] {
            events
                .send(JsonRpcNotification {
                    jsonrpc: "2.0".to_string(),
                    method: "event".to_string(),
                    params: json!({ "event": RUNTIME_EXIT_EVENT, "payload": payload }),
                })
                .unwrap();
        }

        let error = wait_for_frames(&mut receiver, Duration::from_secs(1), "active", &mut |_| false)
            .await
            .unwrap_err();
        assert_eq!(error, "Agent sidecar exited (exit 7)");
    }

    #[test]
    fn settings_override_maps_deepseek_to_its_api_mode() {
        let config = ResolvedLlmConfig {
            provider: "deepseek".into(),
            model: "deepseek-flash".into(),
            api_key: "k".into(),
            base_url: "https://api.deepseek.com".into(),
            api_format: "openai".into(),
        };
        let value = harness_settings_override(&config, None);
        assert_eq!(value["apiMode"], "deepseek");
        assert_eq!(value["provider"], "deepseek");

        let config = ResolvedLlmConfig { base_url: "https://example.test/v1".into(), ..config };
        let value = harness_settings_override(&config, None);
        assert_eq!(value["apiMode"], "custom");
        assert_eq!(value["provider"], "deepseek");
        assert_eq!(value["baseURL"], "https://example.test/v1");
    }

    #[test]
    fn tools_preset_overrides_saved_and_default_profile_passes_through() {
        // No flag: saved agentToolProfile flows through untouched.
        let saved = json!({ "agentToolProfile": "minimal" });
        let passthrough = apply_tools_preset(saved.clone(), None);
        assert_eq!(passthrough["agentToolProfile"], "minimal");

        // Explicit flag wins over the saved value (evaluation convenience).
        let overridden = apply_tools_preset(saved.clone(), Some("default"));
        assert_eq!(overridden["agentToolProfile"], "default");

        // Saved default stays default when no flag given.
        let none_saved = json!({ "agentToolProfile": "default" });
        assert_eq!(apply_tools_preset(none_saved, None)["agentToolProfile"], "default");
    }

    #[test]
    fn saved_settings_are_the_base_and_flags_win() {
        let saved = json!({
            "thinkingEnabled": false,
            "maxToolRounds": 40,
            "provider": "response",
            "model": "saved-model",
            "apiKey": "saved-key"
        });
        let config = ResolvedLlmConfig {
            provider: "openai".into(),
            model: "gpt-4o".into(),
            api_key: "flag-key".into(),
            base_url: "u".into(),
            api_format: "openai".into(),
        };
        let value = harness_settings_override(&config, Some(&saved));
        assert_eq!(value["thinkingEnabled"], false);   // desktop parity base kept
        assert_eq!(value["maxToolRounds"], 40);
        assert_eq!(value["provider"], "openai");       // resolved flags override
        assert_eq!(value["apiKey"], "flag-key");
    }

    #[test]
    fn settings_override_custom_for_other_providers() {
        let config = ResolvedLlmConfig {
            provider: "claude".into(),
            model: "claude-x".into(),
            api_key: "k".into(),
            base_url: "https://api.anthropic.com".into(),
            api_format: "claude".into(),
        };
        let value = harness_settings_override(&config, None);
        assert_eq!(value["apiMode"], "custom");
        assert_eq!(value["apiFormat"], "claude");
    }

    #[test]
    fn settings_override_keeps_extra_transport_options_only_for_the_saved_route() {
        let saved = json!({
            "provider": "openai", "baseURL": "https://example.test/v1/",
            "extraHeaders": { "X-API-Key": "fixture-only" },
            "requestBodyOverrides": { "set": { "fixtureField": "fixture-value" } },
            "temperature": 0.4,
        });
        let config = ResolvedLlmConfig {
            provider: "openai".into(), model: "fixture-model".into(),
            api_key: "fixture-direct".into(), base_url: "https://example.test/v1".into(),
            api_format: "openai".into(),
        };
        let matching = harness_settings_override(&config, Some(&saved));
        assert_eq!(matching["extraHeaders"], saved["extraHeaders"]);
        assert_eq!(matching["requestBodyOverrides"], saved["requestBodyOverrides"]);
        let config = ResolvedLlmConfig { base_url: "https://example.test/v2".into(), ..config };
        let different = harness_settings_override(&config, Some(&saved));
        assert!(different.get("extraHeaders").is_none());
        assert!(different.get("requestBodyOverrides").is_none());
        assert_eq!(different["temperature"], 0.4);
    }

    #[test]
    fn result_document_shape() {
        let args = RunArgs {
            prompt: None,
            mode: "agent".into(),
            model: None,
            provider: None,
            api_key: None,
            base_url: None,
            system_prompt: None,
            yolo: true,
            permission: None,
            question_auto: false,
            question_answers: None,
            tools_preset: None,
            timeout_ms: None,
            session_id: None,
            events_jsonl: None,
            result_json: None,
        };
        let config = ResolvedLlmConfig {
            provider: "openai".into(),
            model: "gpt-4o".into(),
            api_key: "k".into(),
            base_url: "u".into(),
            api_format: "openai".into(),
        };
        let mut state = RunState::new();
        state.final_text = "done".into();
        state.tool_calls.push(("bash".into(), true, 12));
        let doc = build_result_json("s1", &args, &config, "/ws", None, &state, "completed");
        assert_eq!(doc["v"], PROTOCOL_VERSION);
        assert_eq!(doc["exitReason"], "completed");
        assert_eq!(doc["toolCalls"][0]["name"], "bash");
        assert_eq!(doc["finalText"], "done");
        assert!(doc.get("sessionPersistence").is_none());

        state.session_persistence = Some("conflict");
        let doc = build_result_json(
            "s1", &args, &config, "/ws", None, &state, "session-history-conflict",
        );
        assert_eq!(doc["sessionPersistence"]["status"], "conflict");
        assert_eq!(doc["exitReason"], "session-history-conflict");
        assert_eq!(doc["finalText"], "done");
    }

    #[test]
    fn tool_state_tracks_start_end() {
        let mut state = RunState::new();
        state.track_stream_event(&json!({"type":"tool-call-start","toolCallId":"c1","toolName":"read","arguments":{}}));
        state.track_stream_event(&json!({"type":"tool-call-end","toolCallId":"c1","toolName":"read","success":false,"error":"denied"}));
        assert_eq!(state.tool_calls.len(), 1);
        assert_eq!(state.tool_calls[0].0, "read");
        assert!(!state.tool_calls[0].1);
    }

    #[test]
    fn unfinished_tools_are_closed_on_cancel() {
        let mut state = RunState::new();
        state.track_stream_event(&json!({"type":"tool-call-start","toolCallId":"c1","toolName":"bash","arguments":{}}));
        let closed = state.close_unfinished_tool_calls();
        assert_eq!(closed, vec![("c1".to_string(), "bash".to_string(), closed[0].2)]);
        assert_eq!(state.tool_calls.len(), 1);
        assert!(!state.tool_calls[0].1);
        // closed once: a second sweep finds nothing left to report
        assert!(state.close_unfinished_tool_calls().is_empty());
    }

    #[test]
    fn memory_reply_preserves_revision_and_supports_older_hosts() {
        let revision = "ab".repeat(32);
        assert_eq!(
            memory_read_reply(json!({ "content": null, "revision": revision })),
            json!({ "ok": true, "content": null, "revision": revision }),
        );
        assert_eq!(
            memory_read_reply(json!("legacy notes")),
            json!({ "ok": true, "content": "legacy notes" }),
        );
        for malformed in [
            json!({ "content": "# Memory" }),
            json!({ "content": "", "revision": "short" }),
            json!({ "content": [], "revision": revision }),
        ] {
            assert_eq!(memory_read_reply(malformed), json!({ "ok": false, "reason": "unavailable" }));
        }
    }

    #[test]
    fn named_session_snapshot_distinguishes_absent_and_existing_empty() {
        let absent = parse_session_history(&json!({ "messagesJson": "[]", "revision": null }))
            .unwrap();
        assert!(absent.messages.is_empty());
        assert!(absent.revision.is_none());

        let revision = "ab".repeat(32);
        let empty =
            parse_session_history(&json!({ "messagesJson": "[]", "revision": revision })).unwrap();
        assert!(empty.messages.is_empty());
        assert_eq!(empty.revision.as_deref(), Some(revision.as_str()));

        let messages = json!([
            {"id": BOOTSTRAP_MESSAGE_ID, "role": "assistant", "content": "old prompt", "timestamp": 1},
            {"id": "saved", "role": "error", "content": "legacy error row", "timestamp": 2}
        ]);
        let existing = parse_session_history(&json!({
            "messagesJson": messages.to_string(),
            "revision": revision,
            "contextRevision": "cd".repeat(32),
            "contextMessageIds": ["saved"]
        })).unwrap();
        assert_eq!(existing.messages, vec![messages[1].clone()]);
        assert_eq!(existing.revision.as_deref(), Some(revision.as_str()));
        assert_eq!(existing.context_message_ids, Some(vec!["saved".into()]));
        assert_eq!(existing.context_revision, Some("cd".repeat(32)));
    }

    #[test]
    fn named_session_snapshot_rejects_malformed_or_orphan_history() {
        let revision = "a".repeat(64);
        for response in [
            json!({ "messagesJson": "[]" }),
            json!({ "messagesJson": "[]", "revision": 1 }),
            json!({ "messagesJson": "[]", "revision": "z".repeat(64) }),
            json!({ "messagesJson": "[]", "revision": revision, "contextRevision": 3 }),
            json!({ "messagesJson": "[]", "revision": revision, "contextMessageIds": [] }),
            json!({ "messagesJson": "[]", "revision": revision, "contextRevision": revision, "contextMessageIds": ["foreign"] }),
            json!({ "messagesJson": null, "revision": revision }),
            json!({ "messagesJson": "not JSON", "revision": revision }),
            json!({ "messagesJson": "{}", "revision": revision }),
            json!({ "messagesJson": "[null]", "revision": revision }),
            json!({ "messagesJson": "[{\"id\":\"u1\",\"role\":\"user\",\"content\":\"x\"}]", "revision": revision }),
            json!({
                "messagesJson": json!([{"id":"u1","role":"user","content":"x","timestamp":2}]).to_string(),
                "revision": null
            }),
        ] {
            assert!(parse_session_history(&response).is_err(), "{response}");
        }
    }

    #[test]
    fn session_mirror_keeps_raw_history_across_compaction_and_continuation() {
        let mut state = RunState::new();
        state.absorb_result_messages(&json!({
            "type": "result",
            "deltaMessages": [
                { "id": BOOTSTRAP_MESSAGE_ID, "role": "assistant", "content": "bootstrap", "timestamp": 1 },
                { "id": "u1", "role": "user", "content": "hi", "timestamp": 2 },
                { "id": "a1", "role": "assistant", "content": "hello", "timestamp": 3 }
            ]
        }));
        assert!(state.has_history_update);
        assert_eq!(state.session_mirror.len(), 2);
        state.absorb_result_messages(&json!({
            "type": "result",
            "deltaMessages": [{ "id": "u2", "role": "user", "content": "again", "timestamp": 4 }]
        }));
        assert_eq!(state.session_mirror.len(), 3);
        state.absorb_result_messages(&json!({
            "type": "result",
            "compacted": true,
            "fullMessages": [
                { "id": BOOTSTRAP_MESSAGE_ID, "role": "assistant", "content": "bootstrap", "timestamp": 1 },
                { "id": "c1", "role": "user", "content": "summary checkpoint", "timestamp": 5 },
                { "id": "u2", "role": "user", "content": "again", "timestamp": 4 }
            ],
            "contextMessageIds": ["c1", "u2", "a2"],
            "archiveMessages": [
                { "id": "a2", "role": "assistant", "content": "again answered", "timestamp": 6 },
                {
                    "id": "c1", "role": "assistant", "content": "", "timestamp": 5,
                    "hidden": true, "synthetic": true,
                    "contextCheckpoint": { "renderedContent": "summary checkpoint" }
                }
            ]
        }));
        let archive_ids: Vec<_> = state.session_mirror.iter().map(|row| row["id"].as_str().unwrap()).collect();
        assert_eq!(archive_ids, ["u1", "a1", "c1", "u2", "a2"]);
        assert_eq!(state.context_message_ids, Some(vec!["c1".into(), "u2".into(), "a2".into()]));

        state.absorb_result_messages(&json!({
            "archiveMessages": [{ "id": "u3", "role": "user", "content": "next", "timestamp": 7 }],
            "contextMessageIds": ["c1", "u2", "a2", "u3"],
        }));
        assert_eq!(state.session_mirror.last().unwrap()["id"], "u3");
        assert_eq!(state.context_message_ids.as_ref().unwrap().last().unwrap(), "u3");
    }

    #[test]
    fn missing_or_invalid_sidecar_snapshot_cannot_replace_restored_history() {
        let mut state = RunState::new();
        state.session_mirror.push(json!({"id":"existing","role":"user","content":"keep","timestamp":1}));
        for response in [
            json!({ "compacted": true }),
            json!({ "compacted": true, "fullMessages": [] }),
            json!({ "compacted": true, "fullMessages": [false] }),
            json!({ "deltaMessages": [ { "id": "partial" } ] }),
            json!({ "compacted": true, "archiveMessages": [{"id":"new","role":"assistant","content":"x","timestamp":2}] }),
            json!({ "archiveMessages": [{"id":"existing","role":"user","content":"overwrite","timestamp":2}] }),
            json!({
                "archiveMessages": [{"id":"new","role":"assistant","content":"x","timestamp":2}],
                "contextMessageIds": ["missing"]
            }),
            json!({
                "archiveMessages": [{"id":"new","role":"assistant","content":"x","timestamp":2}],
                "contextMessageIds": ["existing", "existing"]
            }),
        ] {
            state.absorb_result_messages(&response);
            assert!(!state.has_history_update);
            assert_eq!(state.session_mirror.len(), 1);
            assert_eq!(state.session_mirror[0]["content"], "keep");
        }
    }

    #[test]
    fn timeout_is_bounded_to_one_day() {
        let bounded = |ms: u64| Duration::from_millis(ms.min(24 * 3600 * 1000));
        assert_eq!(bounded(999_999_999_999), Duration::from_secs(24 * 3600));
    }
}
    #[test]
    fn named_roleplay_continuation_ignores_non_chat_anchors() {
        let mut messages = vec![
            json!({"role":"user", "projectMemoryScope":"roleplay"}),
            json!({"role":"user", "projectMemoryScope":"project", "synthetic":true}),
            json!({"role":"user", "projectMemoryScope":"project", "hidden":true}),
            json!({"role":"user", "metadata":{"contextCheckpoint":{}}}),
            json!({"role":"user", "metadata":{"toolImage":true}}),
            json!({"role":"user", "content":"[Image from tool read_image]", "images":[{"path":"tool.png"}]}),
            json!({"role":"assistant"}),
        ];
        assert!(latest_user_turn_is_roleplay(&messages));
        messages.push(json!({"role":"user", "projectMemoryScope":"project"}));
        assert!(!latest_user_turn_is_roleplay(&messages));
        assert!(!latest_user_turn_is_roleplay(&[json!({"role":"user"})]));
    }
