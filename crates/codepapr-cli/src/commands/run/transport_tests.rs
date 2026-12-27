use super::*;
use clap::Parser;
use codepapr_core::host_rpc::HostRpc;
use tokio::io::{split, AsyncBufReadExt, AsyncWriteExt, BufReader};

#[derive(Parser)]
struct Fixture {
    #[command(flatten)]
    args: RunArgs,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Stall {
    Handshake,
    Policy,
    Send,
    Permission,
    ToolResponse,
    Cleanup,
    Memory,
}

// A connected host can keep delivering events while withholding one RPC reply.
// Test the real framing, cancellation, cleanup and result files on an in-memory pipe.
async fn exercise(stall: Stall) {
    let (local, peer) = tokio::io::duplex(64 * 1024);
    let (reader, writer) = split(local);
    let (events, mut rx) = mpsc::unbounded_channel();
    let client = RpcClient::from_transport(HostRpc::new(reader, writer, move |event| {
        let _ = events.send(event);
    }));
    let (observed, mut calls) = mpsc::unbounded_channel();
    let host = tokio::spawn(async move {
        let (read, mut write) = split(peer);
        let mut lines = BufReader::new(read).lines();
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let frame: Value = req["params"]["line"]
                .as_str()
                .map(|line| serde_json::from_str(line).unwrap())
                .unwrap_or_default();
            let method = frame["type"]
                .as_str()
                .unwrap_or_else(|| req["method"].as_str().unwrap());
            observed.send(method.to_owned()).unwrap();
            let mut notifications = Vec::new();
            let mut result = json!({"ok":true});
            let worker = |message: Value| {
                json!({
                    "event": "agent-runtime://frame", "payload": {"runtimeId":"fixture", "message":message},
                })
            };
            let usage = |id: &Value, kind: &str, calls: u64| {
                worker(json!({
                    "type":"stream", "requestId":id,
                    "event":{"type":kind, "cumulativeCacheStats":{"calls":calls,"newInputTokens":10*calls}},
                }))
            };
            match method {
                "db/loadSettings" => {}
                "db/loadSessionSnapshot" => {
                    result = json!({
                        "revision":"a".repeat(64), "contextRevision":"b".repeat(64),
                        "contextMessageIds":["old"],
                        "messagesJson":json!([{"id":"old", "role":"user","content":"fixture","timestamp":0}]).to_string(),
                    })
                }
                "db/saveSessionSnapshot" => {
                    let archive: Value =
                        serde_json::from_str(req["params"]["messagesJson"].as_str().unwrap())
                            .unwrap();
                    assert_eq!(archive[0]["id"], "old");
                    assert_eq!(archive[1]["id"], "new");
                    assert_eq!(req["params"]["contextMessageIds"], json!(["old", "new"]));
                    tokio::time::sleep(Duration::from_millis(180)).await;
                }
                "agent/start" => result = json!({"runtimeId":"fixture"}),
                "harness/ping" if stall == Stall::Handshake => continue,
                "harness/ping" => notifications.push(worker(json!({"type":"harness-pong"}))),
                "harness/init" => {
                    if stall == Stall::Memory {
                        // Initialization and persistence may each outlast --timeout-ms.
                        tokio::time::sleep(Duration::from_millis(180)).await;
                    }
                    notifications.push(worker(json!({
                        "type":"harness-ready", "toolNames":["read"], "memoryMaintenance":stall == Stall::Memory,
                    })));
                }
                "fs/getExternalAccessPolicy" if stall == Stall::Policy => continue,
                "fs/getExternalAccessPolicy" => {}
                "harness/run" if stall == Stall::Send => continue,
                "harness/run" => {
                    assert_eq!(frame["payload"]["requestContext"], "off");
                    let id = &frame["payload"]["requestId"];
                    notifications.push(usage(id, "assistant-round-complete", 1));
                    notifications.push(usage(id, "round-retry", 2));
                    notifications.push(usage(&json!("other"), "assistant-round-complete", 99));
                    if stall == Stall::Cleanup {
                        notifications.push(usage(id, "request-usage", 3));
                        notifications.push(usage(&json!("other"), "request-usage", 100));
                    }
                    if stall == Stall::Memory {
                        assert_eq!(frame["payload"]["history"][0]["id"], "old");
                        assert_eq!(frame["payload"]["contextMessageIds"], json!(["old"]));
                        notifications.push(worker(json!({
                            "type":"result", "requestId":id, "response":{"content":"saved answer",
                                "cacheStats":{"calls":3,"newInputTokens":30}},
                            "contextMessageIds":["old","new"],
                            "archiveMessages":[{"id":"new", "role":"assistant", "content":"saved answer", "timestamp":1}],
                        })));
                        notifications.push(worker(json!({
                            "type":"harness-memory-request", "requestId":id, "operationId":"mem", "operation":{"kind":"read"},
                        })));
                    } else {
                        assert!(frame["payload"].get("history").is_none());
                        notifications.push(worker(json!({
                            "type":"stream", "requestId":id,
                            "event":{"type":"tool-call-start", "toolName":"read", "toolCallId":"c", "arguments":{"path":"a"}},
                        })));
                    }
                    if stall == Stall::Permission {
                        notifications.push(json!({
                            "event":"agent-runtime://permission-request", "payload":{"runtimeId":"fixture","requestId":"p"},
                        }));
                    } else if stall == Stall::ToolResponse {
                        notifications.push(worker(json!({
                            "type":"tool-request","requestId":id,"toolRequestId":"req","toolName":"future_ui_only",
                        })));
                    }
                }
                "fs/readMemoryFile" | "agent/respondPermission" | "tool-response" => continue,
                "cancel-session" | "agent/stop" if stall == Stall::Cleanup => continue,
                "cancel-session" => {
                    if stall == Stall::Send {
                        notifications.push(usage(&frame["requestId"], "round-retry", 1));
                    }
                    notifications.push(worker(
                        json!({"type":"cancelled","requestId":frame["requestId"]}),
                    ));
                }
                "agent/stop" => {}
                other => panic!("unexpected RPC {other}"),
            }
            let mut replies = format!(
                "{}\n",
                json!({"jsonrpc":"2.0", "id":req["id"], "result":result})
            );
            for params in notifications {
                replies.push_str(&format!(
                    "{}\n",
                    json!({"jsonrpc":"2.0","method":"event","params":params})
                ));
            }
            write.write_all(replies.as_bytes()).await.unwrap();
        }
    });

    let dir = tempfile::tempdir().unwrap();
    let events = dir.path().join("events.jsonl");
    let output = dir.path().join("result.json");
    let mut args = Fixture::parse_from([
        "run",
        "--tools-preset",
        "minimal",
        "--timeout-ms",
        "120",
        "--provider",
        "openai",
        "--api-key",
        "fixture",
        "--base-url",
        "http://127.0.0.1:1",
        "fixture",
    ])
    .args;
    args.events_jsonl = Some(events.clone());
    args.result_json = Some(output.clone());
    if stall == Stall::Memory {
        args.session_id = Some("fixture".into());
    }
    let limit = Duration::from_secs(match stall {
        Stall::Handshake => 7,
        Stall::Cleanup => 6,
        _ => 2,
    });
    let code = tokio::time::timeout(limit, run(&client, "fixture", args, &mut rx, false))
        .await
        .unwrap_or_else(|_| panic!("{stall:?} hung past the deadline"));
    drop(client);
    tokio::time::timeout(Duration::from_secs(1), host)
        .await
        .unwrap()
        .unwrap();
    let mut sent = Vec::new();
    while let Ok(call) = calls.try_recv() {
        sent.push(call);
    }
    let result: Value = serde_json::from_slice(&std::fs::read(output).unwrap()).unwrap();
    let trace: Vec<Value> = std::fs::read_to_string(events)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let saw = |name: &str| sent.iter().any(|call| call == name);
    assert!(saw("agent/stop"), "{sent:?}");
    assert_eq!(trace.last().unwrap()["type"], "run.end");
    assert_eq!(trace.last().unwrap()["exitCode"], code);
    let confirmed = match stall {
        Stall::Handshake | Stall::Policy => Value::Null,
        Stall::Send => json!({"calls":1,"newInputTokens":10}),
        Stall::Memory | Stall::Cleanup => json!({"calls":3,"newInputTokens":30}),
        _ => json!({"calls":2,"newInputTokens":20}),
    };
    assert_eq!(result["usage"], confirmed, "{stall:?}");
    assert!(trace
        .iter()
        .all(|line| line.get("cumulativeCacheStats").is_none()));
    if stall == Stall::Handshake {
        assert_eq!(code, EXIT_RUNTIME_ERROR);
        assert_eq!(result["exitReason"], "error");
        assert!(saw("harness/ping") && !saw("harness/run"));
        assert!(trace.iter().any(|line| line["type"] == "error"
            && line["error"]
                .as_str()
                .is_some_and(|text| text.contains("timed out"))));
    } else if stall == Stall::Memory {
        assert_eq!(code, EXIT_OK);
        assert!(saw("fs/readMemoryFile") && saw("db/saveSessionSnapshot"));
        assert_eq!(result["finalText"], "saved answer");
        assert_eq!(result["sessionPersistence"]["status"], "saved");
        assert!(trace
            .iter()
            .any(|line| line["type"] == "memory.maintenance" && line["outcome"] == "unconfirmed"));
    } else {
        assert_eq!(code, EXIT_TIMEOUT);
        assert_eq!(result["exitReason"], "timeout");
        if stall == Stall::Policy {
            assert!(!saw("harness/run"));
        } else {
            assert!(saw("cancel-session"), "{sent:?}");
        }
        if matches!(
            stall,
            Stall::Permission | Stall::ToolResponse | Stall::Cleanup
        ) {
            assert_eq!(result["toolCalls"][0]["ok"], false);
            assert_eq!(
                trace
                    .iter()
                    .filter(|line| line["type"] == "tool.end")
                    .count(),
                1
            );
        }
        if stall == Stall::Permission {
            assert!(saw("agent/respondPermission"));
        }
        if stall == Stall::ToolResponse {
            assert!(saw("tool-response"));
        }
    }
}

#[tokio::test]
async fn unanswered_handshake_stops_the_sidecar_without_submitting_the_turn() {
    exercise(Stall::Handshake).await;
}

#[tokio::test]
async fn host_policy_and_run_send_share_the_run_deadline() {
    tokio::join!(exercise(Stall::Policy), exercise(Stall::Send));
}

#[tokio::test]
async fn permission_and_tool_replies_cannot_block_timeout_cleanup() {
    tokio::join!(exercise(Stall::Permission), exercise(Stall::ToolResponse));
}

#[tokio::test]
async fn cleanup_is_bounded_even_without_cancel_and_stop_replies() {
    exercise(Stall::Cleanup).await;
}

#[tokio::test]
async fn memory_timeout_preserves_the_completed_turn_and_session() {
    exercise(Stall::Memory).await;
}
