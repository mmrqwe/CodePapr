//! One Node process can serve simultaneous App and chat requests.
use super::*;

#[tokio::test]
async fn app_and_chat_read_their_own_files_after_all_three_requests_are_in_flight() {
    let first = TestWorkspace::new("agent-ctx-a");
    let second = TestWorkspace::new("agent-ctx-b");
    let chat = TestWorkspace::new("agent-ctx-chat");
    for (ws, content) in [(&first, "a"), (&second, "b"), (&chat, "chat")] {
        std::fs::write(ws.file_path("notes.txt"), content).unwrap();
    }
    std::fs::write(
        first.file_path("agent-runtime.mjs"),
        r#"
import { createInterface } from 'node:readline';
const requests = [];
const emit = frame => console.log(JSON.stringify(frame));
createInterface({ input: process.stdin }).on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'tool-response') {
    const { requestId, success, result } = frame.payload;
    emit({ type:'fixture', requestId, success, content:result?.content });
    emit({ type:requestId === 'chat' ? 'result' : 'app-agent-result', requestId });
  } else if (frame.type === 'chat' || frame.type === 'run-app-agent') {
    requests.push(frame.requestId ?? frame.payload.requestId);
    if (requests.length === 3) for (const requestId of requests) {
      emit({ type:'tool-request', requestId, toolRequestId:requestId + ':read',
        toolName:'read', arguments:{relativePath:'notes.txt'} });
    }
  }
});
setTimeout(() => process.exit(0), 12000).unref();
"#,
    )
    .unwrap();
    let mut child = server().arg("--stdio").spawn().unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let rpc = host_rpc::HostRpc::new(
        child.stdout.take().unwrap(),
        child.stdin.take().unwrap(),
        move |event| {
            let message = &event.params["payload"]["message"];
            if message["type"] == "fixture" {
                let _ = tx.send(message.clone());
            }
        },
    );
    timeout(EXIT_BUDGET, async {
        let runtime = rpc.call("agent/start", &json!({"resourceDir":first.workspace_arg()})).await.unwrap();
        for frame in [
            json!({"type":"run-app-agent","requestId":"a","payload":{"workspacePath":first.workspace_arg()},
                "context":{"runtime":{"mode":"app"},"workspacePath":first.workspace_arg()}}),
            json!({"type":"run-app-agent","requestId":"b","payload":{"workspacePath":second.workspace_arg()},
                "context":{"runtime":{"mode":"app"},"workspacePath":second.workspace_arg()}}),
            json!({"type":"chat","payload":{"requestId":"chat","workspacePath":chat.workspace_arg(),"runtime":{"mode":"ask"}}}),
        ] {
            let params = json!({"runtimeId":runtime["runtimeId"],"line":frame.to_string()});
            rpc.call("agent/send", &params).await.unwrap();
        }
        let mut seen = Vec::new();
        for _ in 0..3 {
            let reply = rx.recv().await.unwrap();
            assert_eq!(reply["success"], true);
            assert_eq!(reply["content"], reply["requestId"]);
            seen.push(reply["requestId"].as_str().unwrap().to_owned());
        }
        seen.sort();
        assert_eq!(seen, ["a", "b", "chat"]);
    }).await.unwrap();
    drop(rpc);
    expect_exit(&mut child).await;
}
