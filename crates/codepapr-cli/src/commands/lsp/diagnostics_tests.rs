use super::*;
use codepapr_core::host_rpc::HostRpc;
use tokio::io::{split, AsyncBufReadExt, AsyncWriteExt, BufReader};

async fn check(file: Value, server: &str, reports: Value) -> (Result<Value, String>, Vec<String>) {
    let (local, peer) = tokio::io::duplex(8192);
    let (reader, writer) = split(local);
    let rpc = RpcClient::from_transport(HostRpc::new(reader, writer, |_| {}));
    let open = json!({"message":{"server":{"toolSource":server}, "diagnostics":reports}});
    let host = tokio::spawn(async move {
        let (reader, mut writer) = split(peer);
        let mut lines = BufReader::new(reader).lines();
        let mut calls = Vec::new();
        while let Some(line) = lines.next_line().await.unwrap() {
            let req: Value = serde_json::from_str(&line).unwrap();
            let method = req["method"].as_str().unwrap();
            calls.push(method.to_owned());
            let result = match method {
                "fs/readTextFile" => file.clone(),
                "lsp/openDocument" => {
                    assert_eq!(req["params"]["content"], "func 甲() {}");
                    assert_eq!(req["params"]["relativePath"], "甲.swift");
                    assert!(req["params"]["diagWaitMs"].as_u64().unwrap() > 0);
                    open.clone()
                }
                "lsp/closeDocument" => json!(true),
                _ => panic!("unexpected call {method}"),
            };
            let reply = json!({"jsonrpc":"2.0","id":req["id"],"result":result});
            writer
                .write_all(format!("{reply}\n").as_bytes())
                .await
                .unwrap();
            if method == "lsp/closeDocument" || file["truncatedByBytes"] == true {
                break;
            }
        }
        calls
    });
    let result = diagnostics(&rpc, "workspace", "swift", Some("甲.swift"))
        .await
        .map_err(|err| err.to_string());
    drop(rpc);
    (result, host.await.unwrap())
}

#[tokio::test]
async fn an_empty_report_is_distinct_from_no_report_or_no_server() {
    let file = json!({"content":"func 甲() {}", "path":"甲.swift"});
    let uri = "file:///workspace/%E7%94%B2.swift";
    let reports = json!([{"uri":uri,"diagnostics":[]}]);
    let (result, calls) = check(file.clone(), "system-path", reports).await;
    assert_eq!(
        result.unwrap()["diagnostics"][uri]["diagnostics"],
        json!([])
    );
    assert_eq!(
        calls,
        ["fs/readTextFile", "lsp/openDocument", "lsp/closeDocument"]
    );
    for (source, error) in [
        ("builtin-fallback", "unavailable"),
        ("system-path", "deadline"),
    ] {
        let (result, actions) = check(file.clone(), source, json!([])).await;
        assert!(result.unwrap_err().contains(error));
        assert_eq!(actions, calls);
    }
    let (result, calls) = check(json!({"truncatedByBytes":true}), "", json!([])).await;
    assert!(result.unwrap_err().contains("partial"));
    assert_eq!(calls, ["fs/readTextFile"]);
}
