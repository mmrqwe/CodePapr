//! Legacy MCP HTTP+SSE client (2024-11-05). rmcp 1.7 removed SseClientTransport;
//! this reimplements the handshake so `transport=sse` still works.

use std::{future::Future, io, sync::Arc, time::Duration};

use futures_util::StreamExt;
use rmcp::{
    model::{ClientJsonRpcMessage, ServerJsonRpcMessage},
    service::{RxJsonRpcMessage, TxJsonRpcMessage},
    transport::Transport,
    RoleClient, ServiceExt,
};
use tokio::sync::mpsc;

use crate::mcp_host::{McpServerConfig, SharedMcpClient};

pub async fn connect_sse(
    server: &McpServerConfig,
    timeout: Duration,
) -> Result<SharedMcpClient, String> {
    if server.url.trim().is_empty() {
        return Err("MCP sse url is required".to_string());
    }

    let sse_url = reqwest::Url::parse(server.url.trim())
        .map_err(|err| format!("Invalid MCP sse URL: {err}"))?;
    let http = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > 10 {
                return attempt.error("Too many MCP sse redirects");
            }
            if attempt.previous().first().is_some_and(|url| url.origin() != attempt.url().origin()) {
                return attempt.error("MCP sse redirects must stay on the same origin");
            }
            attempt.follow()
        }))
        .build()
        .map_err(|err| format!("Failed to create HTTP client: {err}"))?;
    let headers = server.headers.clone();

    let mut request = http
        .get(sse_url)
        .header(reqwest::header::ACCEPT, "text/event-stream")
        .header(reqwest::header::CACHE_CONTROL, "no-cache");
    for (key, value) in &headers {
        if !key.trim().is_empty() {
            request = request.header(key.as_str(), value.as_str());
        }
    }

    let response = tokio::time::timeout(timeout, request.send())
        .await
        .map_err(|_| format!("Timed out connecting to MCP sse server '{}'", server.name))?
        .map_err(|err| format!("Failed to connect MCP sse server '{}': {err}", server.name))?;

    if !response.status().is_success() {
        return Err(format!(
            "MCP sse server '{}' returned HTTP {}",
            server.name,
            response.status()
        ));
    }

    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("text/event-stream") || content_type.is_empty() {
        // continue
    } else if content_type.contains("json") || content_type.contains("text/plain") {
        return Err(format!(
            "MCP sse server '{}' did not return text/event-stream (got {content_type}). Use streamable-http if this is a Streamable HTTP endpoint.",
            server.name
        ));
    }

    let endpoint_base = response.url().clone();
    let mut byte_stream = response.bytes_stream();
    let (post_url, leftover) = tokio::time::timeout(
        timeout,
        wait_for_endpoint(&endpoint_base, &mut byte_stream),
    )
    .await
    .map_err(|_| format!("Timed out waiting for SSE endpoint on '{}'", server.name))?
    .map_err(|err| format!("Failed to initialize MCP sse server '{}': {err}", server.name))?;

    const MCP_CHANNEL_CAPACITY: usize = 256;
    let (outgoing_tx, mut outgoing_rx) = mpsc::channel::<ClientJsonRpcMessage>(MCP_CHANNEL_CAPACITY);
    let (incoming_tx, incoming_rx) = mpsc::channel::<ServerJsonRpcMessage>(MCP_CHANNEL_CAPACITY);
    let (shutdown_tx, mut shutdown_rx) = mpsc::channel::<()>(1);

    let post_http = http.clone();
    let post_headers = headers.clone();
    let post_url_task = post_url.clone();
    tokio::spawn(async move {
        loop {
            tokio::select! {
                _ = shutdown_rx.recv() => break,
                message = outgoing_rx.recv() => {
                    let Some(message) = message else { break };
                    let body = match serde_json::to_vec(&message) {
                        Ok(body) => body,
                        Err(_) => continue,
                    };
                    let mut request = post_http
                        .post(&post_url_task)
                        .header(reqwest::header::CONTENT_TYPE, "application/json")
                        .body(body);
                    for (key, value) in &post_headers {
                        if !key.trim().is_empty() {
                            request = request.header(key.as_str(), value.as_str());
                        }
                    }
                    let _ = request.send().await;
                }
            }
        }
    });

    let incoming_for_sse = incoming_tx;
    tokio::spawn(async move {
        let mut buffer = leftover;
        loop {
            while let Some(event) = pop_sse_event(&mut buffer) {
                if event.event == "message" || event.event.is_empty() {
                    if let Ok(message) = serde_json::from_str::<ServerJsonRpcMessage>(&event.data) {
                        if incoming_for_sse.send(message).await.is_err() {
                            return;
                        }
                    }
                }
            }
            match byte_stream.next().await {
                Some(Ok(bytes)) => buffer.push_str(&String::from_utf8_lossy(&bytes)),
                _ => break,
            }
        }
    });

    let transport = SseTransport {
        tx: outgoing_tx,
        rx: incoming_rx,
        shutdown: shutdown_tx,
    };
    let client = tokio::time::timeout(timeout, ().serve(transport))
        .await
        .map_err(|_| format!("Timed out initializing MCP sse server '{}'", server.name))?
        .map_err(|err| format!("Failed to initialize MCP sse server '{}': {err}", server.name))?;

    Ok(Arc::new(tokio::sync::Mutex::new(client)))
}

struct SseTransport {
    tx: mpsc::Sender<ClientJsonRpcMessage>,
    rx: mpsc::Receiver<ServerJsonRpcMessage>,
    shutdown: mpsc::Sender<()>,
}

impl Transport<RoleClient> for SseTransport {
    type Error = io::Error;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleClient>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        let tx = self.tx.clone();
        async move {
            tx.send(item).await.map_err(|_| {
                io::Error::new(io::ErrorKind::BrokenPipe, "MCP sse send channel closed")
            })
        }
    }

    fn receive(&mut self) -> impl Future<Output = Option<RxJsonRpcMessage<RoleClient>>> + Send {
        async { self.rx.recv().await }
    }

    fn close(&mut self) -> impl Future<Output = Result<(), Self::Error>> + Send {
        let shutdown = self.shutdown.clone();
        async move {
            let _ = shutdown.send(()).await;
            Ok(())
        }
    }
}

struct SseEvent {
    event: String,
    data: String,
}

async fn wait_for_endpoint<E, B>(
    sse_url: &reqwest::Url,
    stream: &mut (impl StreamExt<Item = Result<B, E>> + Unpin),
) -> Result<(String, String), String>
where
    E: std::fmt::Display,
    B: AsRef<[u8]>,
{
    let mut buffer = String::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|err| format!("SSE stream error: {err}"))?;
        buffer.push_str(&String::from_utf8_lossy(bytes.as_ref()));
        while let Some(event) = pop_sse_event(&mut buffer) {
            if event.event == "endpoint" {
                return Ok((join_endpoint_url(sse_url, event.data.trim())?, buffer));
            }
        }
    }
    Err("SSE stream ended before sending an endpoint event".to_string())
}

fn join_endpoint_url(sse_url: &reqwest::Url, endpoint: &str) -> Result<String, String> {
    if endpoint.is_empty() {
        return Err("MCP sse endpoint is empty".to_string());
    }
    let url = sse_url.join(endpoint).map_err(|err| format!("Invalid MCP sse endpoint: {err}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.origin() != sse_url.origin() {
        return Err("MCP sse POST endpoint must stay on the same origin as the SSE URL".to_string());
    }
    Ok(url.to_string())
}

fn pop_sse_event(buffer: &mut String) -> Option<SseEvent> {
    let split_at = buffer.find("\n\n").or_else(|| buffer.find("\r\n\r\n"))?;
    let raw = buffer[..split_at].to_string();
    let skip = if buffer[split_at..].starts_with("\r\n\r\n") {
        4
    } else {
        2
    };
    buffer.replace_range(..split_at + skip, "");

    let mut event = String::new();
    let mut data = Vec::new();
    for line in raw.lines() {
        let line = line.trim_end_matches('\r');
        if let Some(value) = line.strip_prefix("event:") {
            event = value.trim().to_string();
        } else if let Some(value) = line.strip_prefix("data:") {
            data.push(value.trim_start().to_string());
        }
    }
    Some(SseEvent {
        event,
        data: data.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::{join_endpoint_url, pop_sse_event};

    #[test]
    fn pop_sse_event_parses_endpoint_block() {
        let mut buffer = "event: endpoint\ndata: /messages?session=1\n\nrest".to_string();
        let event = pop_sse_event(&mut buffer).expect("event");
        assert_eq!(event.event, "endpoint");
        assert_eq!(event.data, "/messages?session=1");
        assert_eq!(buffer, "rest");
    }

    #[test]
    fn join_endpoint_url_resolves_relative_and_absolute_same_origin_paths() {
        let base = reqwest::Url::parse("https://example.com/api/sse").unwrap();
        assert_eq!(
            join_endpoint_url(&base, "/messages?s=1").unwrap(),
            "https://example.com/messages?s=1"
        );
        assert_eq!(
            join_endpoint_url(&base, "messages?s=1").unwrap(),
            "https://example.com/api/messages?s=1"
        );
        assert_eq!(
            join_endpoint_url(&base, "https://example.com:443/m").unwrap(),
            "https://example.com/m"
        );
    }

    #[test]
    fn join_endpoint_url_rejects_other_origins_and_invalid_endpoints() {
        let base = reqwest::Url::parse("https://example.com/sse").unwrap();
        for endpoint in [
            "https://example.org/messages",
            "//example.org/messages",
            "http://example.com/messages",
            "https://example.com:8443/messages",
        ] {
            let error = join_endpoint_url(&base, endpoint).unwrap_err();
            assert!(error.contains("same origin"), "{endpoint}: {error}");
        }
        assert!(join_endpoint_url(&base, "").is_err());
        assert!(join_endpoint_url(&base, "https://[").is_err());
    }
}
