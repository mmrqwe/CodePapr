mod client;
mod handler;
mod memory_write;
mod output;
mod rpc;
mod tasks;

use client::{ClientSession, Transport};
use clap::Parser;
use codepapr_core::shared::lock;
use output::{BroadcastEventSink, ChannelEventSink, Clients, Output};
use rpc::{JsonRpcRequest, JsonRpcResponse};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;

const MAX_IN_FLIGHT: usize = 256;

#[derive(Parser, Debug)]
#[command(name = "codepapr-server", about = "CodePapr Host Server / Daemon")]
struct Cli {
    /// Workspace root directory
    #[arg(short = 'C', long)]
    workspace: Option<String>,

    /// Run in stdio mode (default if no port specified)
    #[arg(long, default_value_t = true)]
    stdio: bool,

    /// Listen port for TCP (JSON-RPC over TCP). Use 0 to bind an ephemeral port.
    #[arg(short, long)]
    port: Option<u16>,

    /// Write the bound TCP port to this file (for desktop/CLI discovery)
    #[arg(long)]
    port_file: Option<String>,

    /// Read the TCP auth token from stdin until EOF. Used by the desktop
    /// parent so the token is not placed on the command line or in a file.
    #[arg(long, default_value_t = false)]
    auth_stdin: bool,

    /// Private desktop host. Read one token line, then exit on parent pipe EOF.
    #[arg(long, requires_all = ["auth_stdin", "port"])]
    exit_on_stdin_close: bool,

    /// Read the TCP auth token from this file (mode 0600). Manual / CLI use.
    #[arg(long)]
    auth_token_file: Option<String>,
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    let workspace = cli
        .workspace
        .clone()
        .map(codepapr_core::host_rpc::workspace_path);

    let result = if let Some(port) = cli.port {
        let token = load_tcp_token(&cli)
            .map_err(std::io::Error::other)?;
        let shutdown = async {
            tokio::select! {
                _ = parent_pipe_closed(), if cli.exit_on_stdin_close => {},
                _ = tokio::signal::ctrl_c() => {},
            }
        };
        run_tcp_server(port, workspace, cli.port_file, token, shutdown).await
    } else {
        run_stdio_server(workspace).await
    };

    codepapr_core::shared::enter_fast_child_reap();
    #[cfg(feature = "full")]
    {
        codepapr_core::agent_runtime::stop_all();
        codepapr_core::lsp::stop_all_servers();
    }
    codepapr_core::shell::session::stop_all_shell_sessions();
    let _ = codepapr_core::shell::background::stop_all_background_processes(
        None,
        Some("host-exit".into()),
    );
    result
}

async fn run_stdio_server(workspace: Option<String>) -> Result<(), Box<dyn std::error::Error>> {
    let (tx, rx) = output::channel();
    let writer = tokio::spawn(rx.write_to(tokio::io::stdout()));
    #[cfg(feature = "full")]
    codepapr_core::symbol_provider::register_default_providers();
    let sink = Arc::new(ChannelEventSink(Arc::downgrade(&tx)));
    let ctx = Arc::new(handler::ServerContext::new(workspace, sink));
    let result = serve_requests(BufReader::new(tokio::io::stdin()), &ctx, &tx, Transport::Stdio).await;
    drop(tx);
    writer.await?;
    Ok(result?)
}

async fn serve_requests(
    reader: impl AsyncBufRead + Unpin,
    ctx: &Arc<handler::ServerContext>,
    tx: &Output,
    transport: Transport,
) -> Result<(), String> {
    let mut lines = reader.lines();
    let events = Arc::new(ChannelEventSink(Arc::downgrade(tx)));
    let client = Arc::new(ClientSession::new(events, transport));
    let mut shutdown = ctx.shutdown.subscribe();
    let mut tasks = tokio::task::JoinSet::new();
    let result = loop {
        let line = tokio::select! {
            _ = shutdown.wait_for(|stopping| *stopping) => {
                tasks.abort_all();
                break Ok(());
            }
            line = lines.next_line() => match line {
                Ok(line) => line,
                Err(err) => break Err(format!("读取请求失败: {err}")),
            },
            _ = tx.closed() => break Ok(()),
            // Drain completed tasks throughout the lifetime of the connection.
            _ = tasks.join_next(), if !tasks.is_empty() => continue,
        };
        let Some(line) = line else { break Ok(()) };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let req = match JsonRpcRequest::parse(trimmed) {
            Ok(req) => req,
            Err((code, message)) => {
                tx.respond(JsonRpcResponse::error(serde_json::Value::Null, code, message));
                continue;
            }
        };
        // Bound both active requests and completed JoinSet entries.
        while tasks.try_join_next().is_some() {}
        let control = matches!(
            req.method.as_str(),
            "shell/cancel"
                | "task/cancel"
                | "shell/closeSession"
                | "fs/stopWatcher"
                | "mcp/confirmResponse"
        );
        #[cfg(feature = "full")]
        let control = control || matches!(
            req.method.as_str(),
            "agent/stop" | "agent/stopAll" | "agent/respondPermission"
        );
        if tasks.len() >= MAX_IN_FLIGHT + if control { 8 } else { 0 } {
            if let Some(id) = req.id {
                tx.respond(JsonRpcResponse::error(
                    id,
                    -32002,
                    "Too many active requests".into(),
                ));
            }
            continue;
        }
        let ctx = Arc::clone(ctx);
        let client = Arc::clone(&client);
        let tx = tx.clone();
        tasks.spawn(async move {
            let result = if !req.params.is_null() && !req.params.is_object() {
                Err((-32602, "Expected named parameters".to_owned()))
            } else if req.method == "auth" {
                Err((-32001, "连接已经认证".to_owned()))
            } else {
                let request = handler::handle_request(&ctx, &client, &req.method, req.params);
                #[cfg(feature = "full")]
                let request = client.lsp.scope(request);
                request.await.map_err(rpc::method_error)
            };
            // Notifications are executed but have no JSON-RPC response.
            if let Some(id) = req.id {
                let response = match result {
                    Ok(value) => JsonRpcResponse::success(id, value),
                    Err((code, message)) => JsonRpcResponse::error(id, code, message),
                };
                tx.respond(response);
            }
        });
    };
    // A blocked stdin write cannot finish until its sidecar exits. Do this
    // before joining, including when the transport failed mid-frame.
    client.disconnect().await;
    drop(shutdown);
    if transport == Transport::Stdio && !tasks.is_empty() {
        // A private host has no other client to drain a full interactive
        // pipe. Leave non-interactive requests alone (echo ... | server).
        let _ = tokio::task::spawn_blocking(codepapr_core::shell::session::stop_all_shell_sessions).await;
    }
    while tasks.join_next().await.is_some() {}
    #[cfg(feature = "full")]
    if transport == Transport::Stdio {
        let _ = client.lsp.stop_all().await;
    }
    result
}

async fn parent_pipe_closed() {
    // Unlike tokio::io::stdin a detached reader does not hold the runtime
    // open on Ctrl+C when the parent still owns the other end of the pipe.
    let (tx, rx) = tokio::sync::oneshot::channel();
    std::thread::spawn(move || {
        let _ = std::io::copy(&mut std::io::stdin(), &mut std::io::sink());
        let _ = tx.send(());
    });
    let _ = rx.await;
}

fn load_tcp_token(cli: &Cli) -> Result<String, String> {
    if cli.exit_on_stdin_close {
        let mut token = String::new();
        std::io::stdin()
            .read_line(&mut token)
            .map_err(|err| err.to_string())?;
        return codepapr_core::host_auth::normalize_token(&token);
    }
    if cli.auth_stdin {
        return codepapr_core::host_auth::read_stdin_token();
    }
    if let Some(path) = &cli.auth_token_file {
        return codepapr_core::host_auth::read_token_file(std::path::Path::new(path));
    }
    let token = codepapr_core::host_auth::random_token();
    let path = match &cli.port_file {
        Some(port_file) => format!("{port_file}.auth"),
        None => std::env::temp_dir()
            .join(format!("codepapr-server-{}.auth", std::process::id()))
            .display()
            .to_string(),
    };
    codepapr_core::host_auth::write_token_file(std::path::Path::new(&path), &token)?;
    eprintln!("[codepapr-server] auth token written to {path}");
    Ok(token)
}

fn write_port_file(path: &str, port: u16) -> std::io::Result<()> {
    codepapr_core::host_auth::write_token_file(std::path::Path::new(path), &port.to_string())
        .map_err(std::io::Error::other)
}

async fn run_tcp_server(
    port: u16,
    workspace: Option<String>,
    port_file: Option<String>,
    token: String,
    shutdown: impl std::future::Future<Output = ()>,
) -> Result<(), Box<dyn std::error::Error>> {
    let listener = TcpListener::bind(("127.0.0.1", port)).await?;
    let bound = listener.local_addr()?;
    eprintln!("[codepapr-server] listening on {bound}");
    if let Some(path) = port_file {
        write_port_file(&path, bound.port())?;
    }

    let clients: Clients = Arc::new(Mutex::new(Vec::new()));
    let sink = Arc::new(BroadcastEventSink {
        clients: Arc::clone(&clients),
    });
    #[cfg(feature = "full")]
    codepapr_core::symbol_provider::register_default_providers();
    let ctx = Arc::new(handler::ServerContext::new(workspace, sink));
    let token = Arc::new(token);
    let mut connections = tokio::task::JoinSet::new();
    tokio::pin!(shutdown);

    let result = loop {
        let (socket, addr) = tokio::select! {
            _ = &mut shutdown => break Ok(()),
            result = listener.accept() => match result {
                Ok(accepted) => accepted,
                Err(err) => break Err(err),
            },
            _ = connections.join_next(), if !connections.is_empty() => continue,
        };
        eprintln!("[codepapr-server] client connected: {addr}");
        let ctx = Arc::clone(&ctx);
        let clients = Arc::clone(&clients);
        let token = Arc::clone(&token);

        connections.spawn(async move {
            if let Err(err) = serve_tcp_client(socket, ctx, clients, token).await {
                eprintln!("[codepapr-server] client closed: {err}");
            }
        });
    };
    // Keep the connection tasks alive until they have closed their own MCP
    // peers. Do not wait on TCP writers, unauthenticated sockets or long RPCs.
    codepapr_core::shared::enter_fast_child_reap();
    ctx.shutdown.send_replace(true);
    let _ = tokio::time::timeout(std::time::Duration::from_secs(2), ctx.shutdown.closed()).await;
    Ok(result?)
}

async fn serve_tcp_client(
    socket: tokio::net::TcpStream,
    ctx: Arc<handler::ServerContext>,
    clients: Clients,
    token: Arc<String>,
) -> Result<(), String> {
    let (read_half, mut write_half) = socket.into_split();
    let server_nonce = codepapr_core::host_auth::new_nonce();
    write_half
        .write_all(codepapr_core::host_auth::challenge_line(&server_nonce).as_bytes())
        .await
        .map_err(|err| format!("写入认证挑战失败: {err}"))?;

    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    let first = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        reader.read_line(&mut line),
    )
    .await
    .map_err(|_| "认证超时".to_string())?
    .map_err(|err| format!("读取认证请求失败: {err}"))?;
    if first == 0 {
        return Err("客户端在认证前断开".to_string());
    }
    let auth = codepapr_core::host_auth::accept_client_auth(&token, &server_nonce, &line);
    let response = match &auth {
        Ok((id, proof)) => {
            JsonRpcResponse::success(id.clone(), serde_json::json!({ "serverProof": proof }))
        }
        Err(err) => JsonRpcResponse::error(serde_json::Value::from(0), -32001, err.clone()),
    };
    let reply = serde_json::to_string(&response).map_err(|err| err.to_string())?;
    write_half
        .write_all(format!("{reply}\n").as_bytes())
        .await
        .map_err(|err| err.to_string())?;
    auth?;

    let (tx, rx) = output::channel();
    let mut writer = tokio::spawn(rx.write_to(write_half));
    lock(&clients).push(tx.clone());
    let result = serve_requests(reader, &ctx, &tx, Transport::Tcp).await;
    lock(&clients).retain(|entry| !Arc::ptr_eq(entry, &tx));
    drop(tx);
    // A half-closed TCP peer may never read the final response.
    if tokio::time::timeout(std::time::Duration::from_secs(5), &mut writer)
        .await
        .is_err()
    {
        writer.abort();
    }
    result
}

#[cfg(test)]
mod tests;
