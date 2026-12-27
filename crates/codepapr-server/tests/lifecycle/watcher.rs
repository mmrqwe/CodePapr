use super::*;
use codepapr_core::workspace_fs::watcher::WORKSPACE_CHANGED_EVENT;
use tokio::sync::mpsc::{unbounded_channel, UnboundedReceiver};

struct Subscriber {
    rpc: host_rpc::HostRpc,
    events: UnboundedReceiver<Value>,
}

impl Subscriber {
    fn new(
        reader: impl tokio::io::AsyncRead + Send + Unpin + 'static,
        writer: impl tokio::io::AsyncWrite + Send + Unpin + 'static,
    ) -> Self {
        let (send, events) = unbounded_channel();
        let rpc = host_rpc::HostRpc::new(reader, writer, move |frame| {
            if frame.method == "event" && frame.params["event"] == WORKSPACE_CHANGED_EVENT {
                let _ = send.send(frame.params["payload"].clone());
            }
        });
        Self { rpc, events }
    }

    async fn tcp(port: u16, token: &str) -> Self {
        let (read, write) = host_rpc::connect(&format!("127.0.0.1:{port}"), token)
            .await
            .unwrap()
            .into_split();
        Self::new(read, write)
    }

    async fn watch(&self, workspace: Option<&TestWorkspace>) {
        let (method, params) = match workspace {
            Some(ws) => (
                "fs/startWatcher",
                json!({"workspacePath": ws.workspace_arg()}),
            ),
            None => ("fs/stopWatcher", json!({})),
        };
        let reply = timeout(EXIT_BUDGET, self.rpc.call(method, &params))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(reply, json!({"ok":true}));
    }

    async fn changed(&mut self) {
        let event = timeout(EXIT_BUDGET, self.events.recv())
            .await
            .expect("workspace event was lost");
        assert_eq!(event, Some(json!({})));
    }

    async fn quiet(&mut self) {
        assert!(
            timeout(Duration::from_millis(600), self.events.recv())
                .await
                .is_err(),
            "received an event belonging to a different subscription"
        );
    }
}

#[tokio::test]
async fn tcp_events_and_stop_are_private_even_with_the_same_root() {
    let server_ws = TestWorkspace::new("watcher-host");
    let ws = TestWorkspace::new("watcher-shared");
    let (mut child, parent, port, token) = private_host(&server_ws).await;
    let mut a = Subscriber::tcp(port, &token).await;
    let mut b = Subscriber::tcp(port, &token).await;
    a.watch(Some(&ws)).await;
    std::fs::write(ws.file_path("first.txt"), "a").unwrap();
    a.changed().await;
    b.quiet().await;

    b.watch(Some(&ws)).await;
    std::fs::write(ws.file_path("shared.txt"), "both").unwrap();
    a.changed().await;
    b.changed().await;
    b.watch(None).await;
    std::fs::write(ws.file_path("last.txt"), "a").unwrap();
    a.changed().await;
    b.quiet().await;
    drop(parent);
    expect_exit(&mut child).await;
}

#[tokio::test]
async fn tcp_clients_can_watch_different_roots_and_disconnect_independently() {
    let server_ws = TestWorkspace::new("watcher-daemon");
    let left = TestWorkspace::new("watcher-left");
    let right = TestWorkspace::new("watcher-right");
    let (mut child, parent, port, token) = private_host(&server_ws).await;
    let mut a = Subscriber::tcp(port, &token).await;
    let mut b = Subscriber::tcp(port, &token).await;
    a.watch(Some(&left)).await;
    b.watch(Some(&right)).await;
    std::fs::write(left.file_path("left.txt"), "a").unwrap();
    a.changed().await;
    b.quiet().await;
    std::fs::write(right.file_path("right.txt"), "b").unwrap();
    b.changed().await;
    a.quiet().await;
    drop(b);
    std::fs::write(right.file_path("orphan.txt"), "no client").unwrap();
    a.quiet().await;
    std::fs::write(left.file_path("alive.txt"), "a").unwrap();
    a.changed().await;
    drop(parent);
    expect_exit(&mut child).await;
}

#[tokio::test]
async fn stdio_watcher_keeps_its_event_shape_and_exits_on_eof() {
    let ws = TestWorkspace::new("watcher-stdio");
    let mut child = server().arg("--stdio").spawn().unwrap();
    let mut client = Subscriber::new(child.stdout.take().unwrap(), child.stdin.take().unwrap());
    client.watch(Some(&ws)).await;
    std::fs::write(ws.file_path("file.txt"), "stdio").unwrap();
    client.changed().await;
    drop(client);
    expect_exit(&mut child).await;
}
