use super::*;

async fn wait_result(rpc: &host_rpc::HostRpc, id: &Value) -> Value {
    timeout(EXIT_BUDGET, async {
        loop {
            let poll = rpc.call("task/poll", &json!({"taskId":id})).await.unwrap();
            if poll["done"] == true {
                assert_eq!(poll["result"]["id"], *id);
                return poll["result"].clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("task never finished")
}

#[tokio::test]
async fn queued_results_are_private_and_can_only_be_taken_once() {
    let ws = TestWorkspace::new("task-read");
    std::fs::write(ws.file_path("sample.txt"), "项目甲").unwrap();
    let (mut host, parent, port, token) = private_host(&ws).await;
    let owner = client(port, &token).await;
    let other = client(port, &token).await;
    let request = json!({"workspacePath":ws.workspace_arg(), "taskType":"read_file", "relativePath":"sample.txt"});
    let id = owner.call("task/enqueue", &request).await.unwrap();
    assert!((1..(1u64 << 53)).contains(&id.as_u64().unwrap()));
    let lookup = json!({"taskId":id});
    assert!(
        other.call("task/poll", &lookup).await.is_err(),
        "foreign task should be unknown"
    );
    assert_eq!(other.call("task/cancel", &lookup).await.unwrap(), false);
    let output = wait_result(&owner, &id).await;
    assert_eq!(output["type"], "readFile");
    assert_eq!(output["result"]["Ok"]["content"], "项目甲");
    assert!(owner.call("task/poll", &lookup).await.is_err());
    let mut missing = request;
    missing["relativePath"] = json!("missing.txt");
    let id = owner.call("task/enqueue", &missing).await.unwrap();
    assert!(wait_result(&owner, &id).await["result"]["Err"].is_string());
    drop(parent);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn cancellation_and_disconnect_stop_active_and_waiting_queue_jobs() {
    let ws = TestWorkspace::new("task-queue");
    let (mut host, parent, port, token) = private_host(&ws).await;
    let owner = client(port, &token).await;
    let other = client(port, &token).await;
    let command = |script: &str| {
        json!({"taskType":"run_command", "workspacePath": ws.workspace_arg(),
        "command":"node","args":["-e", script]})
    };
    let active = command("const fs = require('fs'); fs.writeFileSync('started','ok'); setTimeout(()=>fs.writeFileSync('late','bad'),1600)");
    owner.call("task/enqueue", &active).await.unwrap();
    timeout(EXIT_BUDGET, async {
        while !ws.file_path("started").exists() {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    })
    .await
    .unwrap();
    let queued = command("require('fs').writeFileSync('queued','bad')");
    let id = other.call("task/enqueue", &queued).await.unwrap();
    assert_eq!(
        other
            .call("task/cancel", &json!({"taskId":id}))
            .await
            .unwrap(),
        true
    );
    drop(owner);
    let list = json!({"taskType":"list_files", "workspacePath":ws.workspace_arg()});
    let id = other.call("task/enqueue", &list).await.unwrap();
    let result = wait_result(&other, &id).await;
    assert!(result["result"]["Ok"]["entries"].is_array());
    tokio::time::sleep(Duration::from_millis(1900)).await;
    assert!(!ws.file_path("queued").exists(), "cancelled task started");
    assert!(!ws.file_path("late").exists(), "disconnected task finished");
    drop(parent);
    expect_exit(&mut host).await;
}

#[tokio::test]
async fn malformed_task_arguments_are_rejected_before_enqueue() {
    let ws = TestWorkspace::new("task-check");
    let (mut host, rpc) = stdio_server();
    for mut invalid in [
        json!({"taskType":"read_file"}),
        json!({"taskType":"run_command","command":" "}),
        json!({"taskType":"list_files", "relativePath":false}),
        json!({"taskType":"list_files", "maxDepth":-1}),
    ] {
        invalid["workspacePath"] = json!(ws.workspace_arg());
        assert!(
            rpc.call("task/enqueue", &invalid).await.is_err(),
            "{invalid}"
        );
    }
    assert!(rpc.call("task/poll", &json!({})).await.is_err());
    drop(rpc);
    expect_exit(&mut host).await;
}
