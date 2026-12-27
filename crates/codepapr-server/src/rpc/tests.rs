use crate::{handler::ServerContext, serve_requests};
use codepapr_core::events::NoopEventSink;
use codepapr_core::test_helpers::TestWorkspace;
use serde_json::{json, Value};
use std::sync::Arc;

async fn exchange(input: &str, workspace: Option<String>) -> Vec<Value> {
    let ctx = Arc::new(ServerContext::new(workspace, Arc::new(NoopEventSink)));
    let (tx, mut rx) = crate::output::channel();
    serve_requests(input.as_bytes(), &ctx, &tx, crate::Transport::Stdio)
        .await
        .unwrap();
    drop(tx);
    let mut responses = Vec::new();
    while let Some(line) = rx.recv().await {
        responses.push(serde_json::from_str(&line).unwrap());
    }
    responses
}

#[tokio::test]
async fn malformed_background_filters_do_not_fall_back_to_all_projects_or_truncate_a_pid() {
    for method in [
        "shell/stopAllBackground",
        "shell/listBackground",
        "shell/listSessions",
    ] {
        for invalid in [json!(false), json!(["workspace"]), json!(123), json!("  ")] {
            let req = json!({"id":11, "method":method, "params":{"workspacePath":invalid}});
            let replies = exchange(&req.to_string(), None).await;
            assert_eq!(replies[0]["error"]["code"], -32602, "{req}: {replies:?}");
        }
    }
    for method in [
        "shell/stopBackground",
        "shell/backgroundAlive",
        "shell/backgroundExitInfo",
    ] {
        for pid in [
            json!(0),
            json!(-1),
            json!(4294967297u64),
            json!("1"),
            Value::Null,
        ] {
            let req = json!({"id":12, "method":method, "params":{"pid":pid}});
            let replies = exchange(&req.to_string(), None).await;
            assert_eq!(replies[0]["error"]["code"], -32602, "{req}: {replies:?}");
        }
    }
}

#[tokio::test]
async fn invalid_background_stop_selections_are_never_treated_as_stop_all() {
    let workspace = TestWorkspace::new("rpc-background-selection");
    let root = workspace.workspace_arg();
    for items in [
        Value::Null,
        json!(""),
        json!([{"pid": 1}]),
        json!([{"pid": 0, "startedAt": 4}]),
        json!([{"pid": 1, "startedAt": -1}]),
        json!([{"pid": 1, "startedAt": 4}, {"pid": 1, "startedAt": 5}]),
    ] {
        let req = json!({"id":13,"method":"shell/stopAllBackground","params":{"workspacePath":root,"processes":items}});
        let replies = exchange(&req.to_string(), None).await;
        assert_eq!(replies[0]["error"]["code"], -32602, "{req}: {replies:?}");
    }
    for params in [
        json!({"pid": 1, "startedAt": 4}),
        json!({"pid": 1, "workspacePath": root, "startedAt": "4"}),
        json!({"pid": 1, "workspacePath": " "}),
    ] {
        let req = json!({"id":14,"method":"shell/stopBackground","params":params});
        let replies = exchange(&req.to_string(), None).await;
        assert_eq!(replies[0]["error"]["code"], -32602, "{req}: {replies:?}");
    }
    let req = json!({"id":15,"method":"shell/stopAllBackground","params":{"workspacePath":root,"processes":[]}});
    let replies = exchange(&req.to_string(), None).await;
    assert_eq!(replies[0]["result"]["stopped"], 0);
}

#[tokio::test]
async fn stopping_a_shadowed_app_requires_both_explicit_paths() {
    let workspace = TestWorkspace::new("rpc-stop-shadowed-app");
    let root = workspace.workspace_arg();
    for params in [
        json!({"appDir":root}),
        json!({"workspacePath":root}),
        json!({"workspacePath":" ", "appDir":root}),
        json!({"workspacePath":root, "appDir":""}),
    ] {
        let req = json!({"id":5, "method":"shell/stopWorkspaceAppBackground", "params":params});
        let replies = exchange(&req.to_string(), Some(root.clone())).await;
        assert_eq!(replies[0]["error"]["code"], -32602, "{req}: {replies:?}");
    }
    let req = json!({"id":6, "method":"shell/stopWorkspaceAppBackground",
        "params":{"workspacePath":root, "appDir":root}});
    let replies = exchange(&req.to_string(), None).await;
    assert_eq!(replies[0]["result"]["stopped"], 0);
}

#[tokio::test]
async fn reports_protocol_errors_and_keeps_serving_after_bad_lines() {
    for (bad, code) in [
        ("{", -32700),
        (r#"{"jsonrpc":"1.0","id":1,"method":"ping"}"#, -32600),
        (r#"{"jsonrpc":null,"id":1,"method":"ping"}"#, -32600),
        (r#"{"id":false,"method":"ping"}"#, -32600),
        (r#"{"id":{"bad":1},"method":"ping"}"#, -32600),
        (r#"["2.0",1,"ping",{}]"#, -32600),
        (r#"{"id":2,"method":"not-a-method"}"#, -32601),
        (r#"{"id":2,"method":"ping","params":42}"#, -32602),
        (r#"{"id":2,"method":"fs/readTextFile","params":{}}"#, -32602),
    ] {
        let lines = format!("{bad}\n{}\n", json!({"id":"next","method":"ping"}));
        let replies = exchange(&lines, None).await;
        assert_eq!(replies.len(), 2, "{bad}: {replies:?}");
        assert!(
            replies.iter().any(|r| r["error"]["code"] == code),
            "{bad}: {replies:?}"
        );
        assert!(replies
            .iter()
            .any(|r| r["id"] == "next" && r["result"] == "pong"));
    }
}

#[tokio::test]
async fn explicit_null_id_receives_a_reply_while_notifications_do_not() {
    let replies = exchange(
        r#"{"method":"ping"}
{"method":"missing"}
{"method":"ping","params":true}
{"jsonrpc":"2.0","method":"ping","id":null}"#,
        None,
    )
    .await;
    assert_eq!(
        replies,
        [json!({"jsonrpc":"2.0","id":null,"result":"pong"})]
    );
}

#[tokio::test]
async fn malformed_file_selection_never_expands_to_the_default_repository() {
    let workspace = TestWorkspace::new("bad-pathspecs");
    let root = workspace.workspace_arg();
    for method in [
        "git/stage",
        "git/commit",
        "git/restoreFiles",
        "git/restoreFilesPlan",
        "git/diff",
    ] {
        for invalid in [
            json!({"pathspecs": "a"}),
            json!({"pathspecs": []}),
            json!({"pathspecs":[false]}),
            json!({"pathspecs":["a",1]}),
            json!({"pathspecs":["a","  "]}),
            json!({"workspacePath":false}),
            json!({"workspace_path":" "}),
        ] {
            let mut params = invalid.clone();
            params["message"] = json!("fixture");
            let req = json!({"id":4, "method":method,"params":params});
            let replies = exchange(&req.to_string(), Some(root.clone())).await;
            assert_eq!(replies[0]["error"]["code"], -32602, "{req}: {replies:?}");
        }
    }
}
