//! Keep the same deadline and interrupt listener across the entire live turn.
//! Host setup, optional memory maintenance and teardown have separate limits.
use super::memory::answer_memory_request;
use super::{
    frame_params, runtime_exit_error, send_frame, RunArgs, RunState, EXIT_DENIED, EXIT_INTERRUPTED,
    EXIT_OK, EXIT_RUNTIME_ERROR, EXIT_TIMEOUT, HOST_RPC_TIMEOUT, MEMORY_RPC_TIMEOUT,
    RUNTIME_EXIT_EVENT,
};
use crate::commands::reject_unhandled_tool;
use crate::harness::allowlist::Allowlist;
use crate::harness::events::EventWriter;
use crate::rpc_client::{JsonRpcNotification, RpcClient};
use serde::Serialize;
use serde_json::{json, Value};
use std::future::{pending, Future};
use std::time::{Duration, Instant};
use tokio::sync::mpsc::UnboundedReceiver;
use tokio::time::{sleep_until, timeout, timeout_at};

const MEMORY_FINALIZE_TIMEOUT: Duration = Duration::from_secs(22);
const CANCEL_GRACE: Duration = Duration::from_secs(1);
const STOP_TIMEOUT: Duration = Duration::from_secs(3);

type Receiver = UnboundedReceiver<JsonRpcNotification>;
type Error = Box<dyn std::error::Error>;

impl RunState {
    fn observe_frame(&mut self, events: &mut EventWriter, request_id: &str, message: &Value) {
        self.tools.frame(events, message);
        if message["requestId"].as_str() != Some(request_id) {
            return;
        }
        // The worker sends cumulative snapshots. A later request may fail or
        // be cancelled before the final result, including during a retry.
        let usage = match message["type"].as_str() {
            Some("stream")
                if matches!(
                    message["event"]["type"].as_str(),
                    Some("assistant-round-complete" | "round-retry" | "request-usage")
                ) =>
            {
                &message["event"]["cumulativeCacheStats"]
            }
            Some("result") => &message["response"]["cacheStats"],
            _ => return,
        };
        if usage.as_object().is_some_and(|stats| !stats.is_empty()) {
            self.usage = Some(usage.clone());
        }
    }
}

// Borrow the archive while encoding the frame. A restored session can contain
// large image and tool payloads that the CLI still needs after the turn.
#[derive(Serialize)]
#[serde(tag = "type", content = "payload", rename_all_fields = "camelCase")]
enum RunFrame<'a> {
    #[serde(rename = "harness/run")]
    Run {
        request_id: &'a str,
        session_id: &'a str,
        prompt: &'a str,
        request_context: &'static str,
        capture_transcript: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        history: Option<&'a [Value]>,
        #[serde(skip_serializing_if = "Option::is_none")]
        context_message_ids: Option<&'a [String]>,
    },
}

#[derive(Debug, PartialEq, Eq)]
enum Outcome {
    Completed,
    TimedOut,
    Interrupted,
    Denied,
    Failed,
}

pub(super) fn run_timeout(ms: u64) -> Duration {
    Duration::from_millis(ms.min(24 * 3600 * 1000))
}

async fn interruptible<T>(
    deadline: Option<Instant>,
    interrupt: impl Future<Output = std::io::Result<()>>,
    task: impl Future<Output = T>,
) -> Result<T, Outcome> {
    let elapsed = async {
        match deadline {
            Some(at) if at > Instant::now() => sleep_until(at.into()).await,
            Some(_) => (), // Do not submit a run with an already expired budget.
            None => pending().await,
        }
    };
    tokio::select! {
        biased;
        Ok(()) = interrupt => Err(Outcome::Interrupted),
        _ = elapsed => Err(Outcome::TimedOut),
        value = task => Ok(value),
    }
}

pub(super) async fn stop(client: &RpcClient, runtime_id: &str) {
    let request = client.call("agent/stop", json!({ "runtimeId": runtime_id }));
    if !matches!(timeout(STOP_TIMEOUT, request).await, Ok(Ok(_))) {
        eprintln!("warning: host did not confirm sidecar shutdown");
    }
}

pub(super) struct Turn<'a> {
    pub(super) client: &'a RpcClient,
    pub(super) workspace: &'a str,
    pub(super) runtime_id: &'a str,
    pub(super) request_id: &'a str,
    pub(super) args: &'a RunArgs,
    pub(super) allowlist: Option<&'a Allowlist>,
    pub(super) memory_maintenance: bool,
    pub(super) deadline: Option<Instant>,
}

impl Turn<'_> {
    pub(super) async fn execute(
        &self,
        prompt: &str,
        event_rx: &mut Receiver,
        events: &mut EventWriter,
        state: &mut RunState,
    ) -> (&'static str, i32) {
        let mut memory_deadline = None;
        let turn = self.drive(prompt, event_rx, events, state, &mut memory_deadline);
        let result = interruptible(self.deadline, tokio::signal::ctrl_c(), turn).await;
        let outcome = if memory_deadline.is_some() {
            // The primary result has already arrived. A timeout or disconnect
            // while curating memory must not discard the completed answer.
            events.line(json!({ "type": "memory.maintenance", "outcome": "unconfirmed" }));
            eprintln!("warning: project memory maintenance did not confirm completion");
            Outcome::Completed
        } else {
            match result {
                Ok(Ok(outcome)) | Err(outcome) => outcome,
                Ok(Err(error)) => {
                    eprintln!("run failed: {error}");
                    events.line(json!({"type":"error","error":error.to_string()}));
                    Outcome::Failed
                }
            }
        };
        if matches!(
            outcome,
            Outcome::TimedOut | Outcome::Interrupted | Outcome::Denied
        ) {
            let _ = timeout(CANCEL_GRACE, self.cancel(event_rx, events, state)).await;
        }
        match outcome {
            Outcome::Completed => ("completed", EXIT_OK),
            Outcome::TimedOut => ("timeout", EXIT_TIMEOUT),
            Outcome::Interrupted => ("cancelled", EXIT_INTERRUPTED),
            Outcome::Denied => ("denied", EXIT_DENIED),
            Outcome::Failed => ("error", EXIT_RUNTIME_ERROR),
        }
    }

    // A host must acknowledge control frames even for a run without a deadline.
    // Never impose this fallback on model generation or actual tool execution.
    async fn control<T>(&self, task: impl Future<Output = Result<T, Error>>) -> Result<T, Error> {
        if self.deadline.is_some() {
            return task.await;
        }
        timeout(HOST_RPC_TIMEOUT, task)
            .await
            .map_err(|_| "Timed out waiting for host acknowledgement")?
    }

    async fn drive(
        &self,
        prompt: &str,
        event_rx: &mut Receiver,
        events: &mut EventWriter,
        state: &mut RunState,
        memory_deadline: &mut Option<Instant>,
    ) -> Result<Outcome, Error> {
        let client = self.client;
        let runtime_id = self.runtime_id;
        let run_request_id = self.request_id;
        let workspace = self.workspace;
        let args = self.args;
        let deadline = self.deadline;
        // Host-level yolo silently defeats the harness permission policy: the
        // host auto-approves external paths, so --permission rules and the
        // deny-by-default exit-3 contract never fire. Make that visible.
        if !args.yolo {
            if let Ok(policy) = self
                .control(client.call("fs/getExternalAccessPolicy", json!({})))
                .await
            {
                if policy.get("yolo").and_then(Value::as_bool) == Some(true) {
                    eprintln!(
                    "warning: host external-access policy has yolo=true; external paths will be \
                     auto-approved and --permission rules will never fire. Disable YOLO in the \
                     desktop permission settings for strict harness semantics."
                );
                }
            }
        }

        let capture_transcript = args.session_id.is_some();
        let frame = RunFrame::Run {
            request_id: run_request_id,
            session_id: events.session_id(),
            prompt,
            // The CLI event stream omits request-context diagnostics.
            request_context: "off",
            capture_transcript,
            history: capture_transcript.then_some(state.session_mirror.as_slice()),
            context_message_ids: state.context_message_ids.as_deref(),
        };
        let params = frame_params(runtime_id, &frame)?;
        if deadline.is_some_and(|at| Instant::now() >= at) {
            return Ok(Outcome::TimedOut);
        }
        self.control(client.call("agent/send", params)).await?;

        loop {
            let active_deadline = memory_deadline.or(deadline);
            if active_deadline.is_some_and(|at| Instant::now() >= at) {
                return Ok(Outcome::TimedOut);
            }
            let next = match *memory_deadline {
                Some(at) => timeout_at(at.into(), event_rx.recv()).await.ok().flatten(),
                None => event_rx.recv().await,
            };
            let Some(notif) = next else {
                return Err("host disconnected during run".into());
            };

            if notif.method != "event" {
                continue;
            }
            let event_name = notif
                .params
                .get("event")
                .and_then(Value::as_str)
                .unwrap_or("");
            let payload = &notif.params["payload"];
            let frame_runtime = payload
                .get("runtimeId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !frame_runtime.is_empty() && frame_runtime != runtime_id {
                continue;
            }

            if let Some(error) = runtime_exit_error(event_name, payload, runtime_id) {
                return Err(error.into());
            }

            if memory_deadline.is_none() && event_name == "agent-runtime://permission-request" {
                let request_id = payload
                    .get("requestId")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
                let kind = payload
                    .get("kind")
                    .and_then(Value::as_str)
                    .unwrap_or("externalPath");
                let operation = payload
                    .get("operation")
                    .and_then(Value::as_str)
                    .unwrap_or("unknown");
                let path = payload.get("path").and_then(Value::as_str).unwrap_or("");
                let tool = payload.get("toolName").and_then(Value::as_str);
                // dangerousCommand：path 承载命令文本，展示 reason 便于日志核对。
                let command_text = payload.get("command").and_then(Value::as_str);
                let approved = args.yolo
                    || self
                        .allowlist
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
                self.control(client.call(
                    "agent/respondPermission",
                    json!({ "requestId": request_id, "approved": approved, "scope": "once" }),
                ))
                .await?;
                // A blocked dangerous command is a tool error. The model may choose a safer route.
                if !approved && kind != "dangerousCommand" {
                    return Ok(Outcome::Denied);
                }
                continue;
            }

            if event_name != "agent-runtime://frame" {
                continue;
            }
            let Some(message) = payload.get("message") else {
                continue;
            };
            let frame_type = message.get("type").and_then(Value::as_str).unwrap_or("");

            if memory_deadline.is_none() && frame_type == "tool-request" {
                self.control(reject_unhandled_tool(client, runtime_id, message))
                    .await?;
                events.line(json!({
                    "type": "harness", "name": "tool.unsupported",
                    "payload": { "toolName": message["toolName"] },
                }));
                continue;
            }

            if self.memory_maintenance && frame_runtime == runtime_id {
                let own_memory_frame =
                    message.get("requestId").and_then(Value::as_str) == Some(run_request_id);
                if own_memory_frame && frame_type == "harness-memory-request" {
                    let remaining = active_deadline
                        .map(|at| at.saturating_duration_since(Instant::now()))
                        .unwrap_or(MEMORY_RPC_TIMEOUT);
                    let rpc_timeout = remaining.min(MEMORY_RPC_TIMEOUT);
                    let _ = tokio::time::timeout(
                        rpc_timeout,
                        answer_memory_request(
                            client,
                            runtime_id,
                            workspace,
                            run_request_id,
                            message,
                            rpc_timeout,
                        ),
                    )
                    .await;
                    continue;
                }
                if own_memory_frame
                    && frame_type == "harness-memory-finished"
                    && memory_deadline.is_some()
                {
                    let outcome = message
                        .get("outcome")
                        .and_then(Value::as_str)
                        .unwrap_or("failed");
                    let outcome = match outcome {
                        "updated" | "nochange" | "rejected" | "timeout" | "skipped" => outcome,
                        _ => "failed",
                    };
                    events.line(json!({ "type": "memory.maintenance", "outcome": outcome }));
                    if matches!(outcome, "failed" | "rejected" | "timeout") {
                        eprintln!("warning: project memory maintenance ended with {outcome}");
                    }
                    *memory_deadline = None;
                    return Ok(Outcome::Completed);
                }
            }
            if memory_deadline.is_some() {
                continue;
            }

            state.observe_frame(events, run_request_id, message);

            match frame_type {
                "result" if message["requestId"].as_str() == Some(run_request_id) => {
                    if let Some(content) =
                        message.pointer("/response/content").and_then(Value::as_str)
                    {
                        state.final_text = content.to_string();
                    }
                    if args.session_id.is_some() {
                        state.absorb_result_messages(message);
                    }

                    if self.memory_maintenance {
                        let at = Instant::now() + MEMORY_FINALIZE_TIMEOUT;
                        *memory_deadline = Some(deadline.map_or(at, |run_at| at.min(run_at)));
                        continue;
                    }
                    return Ok(Outcome::Completed);
                }
                "error" => {
                    let error = message
                        .get("error")
                        .and_then(Value::as_str)
                        .unwrap_or("agent error");
                    return Err(format!("agent error: {error}").into());
                }
                "cancelled" => return Ok(Outcome::Failed),
                _ => {}
            }
        }
    }

    async fn cancel(
        &self,
        event_rx: &mut Receiver,
        events: &mut EventWriter,
        state: &mut RunState,
    ) {
        let runtime_id = self.runtime_id;
        let _ = send_frame(
            self.client,
            runtime_id,
            &json!({ "type": "cancel-session", "requestId": self.request_id }),
        )
        .await;
        // Drain active tools until the worker acknowledges, the channel goes quiet,
        // or the enclosing grace budget expires (including the cancel send).
        while let Ok(Some(notif)) = timeout(Duration::from_millis(200), event_rx.recv()).await {
            if notif.method != "event" {
                continue;
            }
            let payload = &notif.params["payload"];
            let event_name = notif
                .params
                .get("event")
                .and_then(Value::as_str)
                .unwrap_or("");
            let frame_runtime = payload
                .get("runtimeId")
                .and_then(Value::as_str)
                .unwrap_or("");
            if !frame_runtime.is_empty() && frame_runtime != runtime_id {
                continue;
            }
            if event_name == RUNTIME_EXIT_EVENT && frame_runtime == runtime_id {
                break;
            }
            if event_name == "agent-runtime://frame" {
                if let Some(message) = payload.get("message") {
                    let frame_type = message.get("type").and_then(Value::as_str).unwrap_or("");
                    state.observe_frame(events, self.request_id, message);
                    // Cancelled is the expected ACK; result/error mean the
                    // turn finished anyway — stop waiting either way.
                    if matches!(frame_type, "cancelled" | "result" | "error") {
                        break;
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn interrupt_preempts_a_blocked_control_call_without_a_deadline() {
        let (started, waiting) = tokio::sync::oneshot::channel();
        let interrupt = async {
            waiting.await.unwrap();
            Ok(())
        };
        let blocked = async {
            started.send(()).unwrap();
            pending::<()>().await
        };
        assert_eq!(
            timeout(
                Duration::from_secs(1),
                interruptible(None, interrupt, blocked)
            )
            .await
            .unwrap(),
            Err(Outcome::Interrupted)
        );
    }

    #[tokio::test]
    async fn expired_deadline_does_not_start_the_run() {
        assert_eq!(
            interruptible(Some(Instant::now()), pending(), async {
                panic!("submitted run")
            })
            .await,
            Err::<(), _>(Outcome::TimedOut)
        );
    }
}
