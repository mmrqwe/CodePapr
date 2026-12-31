//! Only restore confirmed process-local state. Never retain arbitrary RPC
//! parameters, replay writes, open documents or start language servers.
use codepapr_core::host_rpc::HostRpc;
use serde_json::{json, Value};
use std::time::Duration;

const START: &str = "fs/startWatcher";
const STOP: &str = "fs/stopWatcher";
#[cfg(feature = "full")]
const DISABLE: &str = "lsp/setDisabledFamilies";

pub(super) struct HostState {
    path: Option<String>,
    #[cfg(feature = "full")]
    disabled: Vec<String>,
}

impl HostState {
    pub(super) const fn new() -> Self {
        Self {
            path: None,
            #[cfg(feature = "full")]
            disabled: Vec::new(),
        }
    }

    pub(super) fn tracks(method: &str) -> bool {
        #[cfg(feature = "full")]
        if method == DISABLE {
            return true;
        }
        matches!(method, START | STOP)
    }

    pub(super) fn begin(&mut self, method: &str) {
        // Switching or stopping retires the previous watcher even on failure.
        // Preserve the last confirmed LSP restrictions until acknowledged.
        if matches!(method, START | STOP) {
            self.path = None;
        }
    }

    pub(super) fn confirmed(&mut self, method: &str, params: &Value) {
        match method {
            START => self.path = params["workspacePath"].as_str().map(str::to_owned),
            #[cfg(feature = "full")]
            DISABLE => {
                if let Ok(families) = serde_json::from_value(params["families"].clone()) {
                    self.disabled = families;
                }
            }
            _ => {}
        }
    }

    pub(super) async fn restore(&self, rpc: &HostRpc) -> Result<bool, String> {
        #[cfg(feature = "full")]
        if !self.disabled.is_empty() {
            tokio::time::timeout(
                Duration::from_secs(5),
                rpc.call(DISABLE, &json!({ "families": self.disabled })),
            )
            .await
            .map_err(|_| "恢复语言服务禁用列表超时".to_string())?
            .map_err(|err| format!("恢复语言服务禁用列表失败: {err}"))?;
        }
        let Some(path) = &self.path else {
            return Ok(false);
        };
        if super::STOPPED.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok(false);
        }
        // A missing or slow worktree must not prevent other RPCs from recovering.
        match tokio::time::timeout(
            Duration::from_secs(5),
            rpc.call(START, &json!({ "workspacePath": path })),
        )
        .await
        {
            Ok(Ok(_)) => return Ok(true),
            Ok(Err(err)) => eprintln!("[CodePapr] 工作区监听恢复失败: {err}"),
            Err(_) => eprintln!("[CodePapr] 文件监听恢复超时"),
        }
        Ok(false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    fn fixture(reject: &'static str) -> (HostRpc, tokio::task::JoinHandle<Vec<Value>>) {
        let (app, server) = tokio::io::duplex(4096);
        let (read, write) = tokio::io::split(app);
        let rpc = HostRpc::new(read, write, |_| {});
        let server = tokio::spawn(async move {
            let mut server = BufReader::new(server);
            let mut calls = Vec::new();
            loop {
                let mut line = String::new();
                if server.read_line(&mut line).await.unwrap() == 0 {
                    return calls;
                }
                let request: Value = serde_json::from_str(&line).unwrap();
                calls.push(json!([request["method"], request["params"]]));
                let reply = if request["method"] == reject {
                    json!({"id":request["id"], "error":{"code":-1, "message":"fixture rejection"}})
                } else {
                    json!({"id":request["id"], "result":{"ok":true}})
                };
                server
                    .write_all(format!("{reply}\n").as_bytes())
                    .await
                    .unwrap();
            }
        });

        (rpc, server)
    }

    #[tokio::test]
    async fn replacement_host_only_receives_the_latest_confirmed_subscription() {
        let (rpc, server) = fixture("");
        let mut subscription = HostState::new();
        subscription.confirmed(START, &json!({"workspacePath":"old"}));
        subscription.begin(START); // A failed or cancelled switch must not resurrect the old root.
        assert!(!subscription.restore(&rpc).await.unwrap());
        subscription.confirmed(START, &json!({"workspacePath":"new", "ignored":42}));
        subscription.confirmed("fs/writeText", &json!({"workspacePath":"other"}));
        assert!(subscription.restore(&rpc).await.unwrap());
        subscription.begin(STOP);
        subscription.confirmed(STOP, &json!({}));
        assert!(!subscription.restore(&rpc).await.unwrap());
        drop(rpc);
        assert_eq!(
            server.await.unwrap(),
            [json!([START, {"workspacePath":"new"}])]
        );
    }

    #[cfg(feature = "full")]
    #[tokio::test]
    async fn disabled_families_survive_restart_without_starting_tools_or_replaying_writes() {
        let (rpc, server) = fixture("");
        let mut state = HostState::new();
        let disable = "lsp/setDisabledFamilies";
        assert!(HostState::tracks(disable));
        assert!(!HostState::tracks("fs/writeText"));
        assert!(!HostState::tracks("mcp/callTool"));
        state.confirmed(disable, &json!({"families":["rust"]}));
        state.confirmed(
            disable,
            &json!({"families":["typescript","go"], "extra":true}),
        );
        state.confirmed("lsp/startServer", &json!({"languageId":"cpp"}));
        state.confirmed("mcp/updateSettings", &json!({"settings":{"enabled":true}}));
        state.confirmed("mcp/callTool", &json!({"toolName":"synthetic"}));
        state.confirmed("db/saveSettings", &json!({"settingsJson":"{}"}));
        state.begin(disable); // A failed update must retain the confirmed list.
        assert!(!state.restore(&rpc).await.unwrap());
        state.confirmed(disable, &json!({"families":[]}));
        assert!(!state.restore(&rpc).await.unwrap());
        drop(rpc);
        assert_eq!(
            server.await.unwrap(),
            [json!([disable, {"families":["typescript","go"]}])]
        );
    }

    #[cfg(feature = "full")]
    #[tokio::test]
    async fn missing_workspace_does_not_drop_language_settings_or_block_reconnection() {
        let (rpc, server) = fixture(START);
        let mut state = HostState::new();
        state.confirmed(START, &json!({"workspacePath":"moved"}));
        state.begin(DISABLE);
        state.confirmed(DISABLE, &json!({"families":["go"]}));
        assert!(!state.restore(&rpc).await.unwrap());
        drop(rpc);
        assert_eq!(
            server.await.unwrap(),
            [
                json!([DISABLE, {"families":["go"]}]),
                json!([START, {"workspacePath":"moved"}])
            ]
        );
    }

    #[cfg(feature = "full")]
    #[tokio::test]
    async fn rejection_of_disabled_families_prevents_publishing_a_misconfigured_host() {
        let (rpc, server) = fixture("lsp/setDisabledFamilies");
        let mut state = HostState::new();
        state.confirmed(START, &json!({"workspacePath":"fixture"}));
        state.confirmed("lsp/setDisabledFamilies", &json!({"families":["go"]}));
        assert!(state.restore(&rpc).await.is_err());
        drop(rpc);
        assert_eq!(server.await.unwrap().len(), 1);
    }
}
