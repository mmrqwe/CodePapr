//! Legacy MCP HTTP+SSE client (2024-11-05). rmcp 1.7 removed SseClientTransport;
//! this reimplements the handshake so `transport=sse` still works.

use std::{collections::HashMap, future::Future, io, sync::Arc, time::Duration};

use futures_util::StreamExt;
use rmcp::{
    model::ServerJsonRpcMessage,
    service::{RxJsonRpcMessage, TxJsonRpcMessage},
    transport::Transport,
    RoleClient, ServiceExt,
};
use tokio::sync::mpsc;

use crate::mcp_host::{McpServerConfig, SharedMcpClient};

const MAX_EVENT_BYTES: usize = 16 * 1024 * 1024;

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
            if attempt
                .previous()
                .first()
                .is_some_and(|url| url.origin() != attempt.url().origin())
            {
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
    let (post_url, leftover) =
        tokio::time::timeout(timeout, wait_for_endpoint(&endpoint_base, &mut byte_stream))
            .await
            .map_err(|_| format!("Timed out waiting for SSE endpoint on '{}'", server.name))?
            .map_err(|err| {
                format!(
                    "Failed to initialize MCP sse server '{}': {err}",
                    server.name
                )
            })?;

    const MCP_CHANNEL_CAPACITY: usize = 256;
    let (incoming_tx, incoming_rx) = mpsc::channel::<ServerJsonRpcMessage>(MCP_CHANNEL_CAPACITY);
    tokio::spawn(forward_events(byte_stream, leftover, incoming_tx));

    let transport = SseTransport {
        rx: incoming_rx,
        http,
        post_url,
        headers,
        timeout,
    };
    let client = tokio::time::timeout(timeout, ().serve(transport))
        .await
        .map_err(|_| format!("Timed out initializing MCP sse server '{}'", server.name))?
        .map_err(|err| {
            format!(
                "Failed to initialize MCP sse server '{}': {err}",
                server.name
            )
        })?;

    Ok(Arc::new(client))
}

struct SseTransport {
    rx: mpsc::Receiver<ServerJsonRpcMessage>,
    http: reqwest::Client,
    post_url: String,
    headers: HashMap<String, String>,
    timeout: Duration,
}

impl Transport<RoleClient> for SseTransport {
    type Error = io::Error;

    fn send(
        &mut self,
        item: TxJsonRpcMessage<RoleClient>,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        // Return the actual POST result to rmcp. Silently dropping a rejected
        // request leaves the caller waiting until its entire tool timeout.
        let mut request = self
            .http
            .post(&self.post_url)
            .timeout(self.timeout)
            .header(reqwest::header::CONTENT_TYPE, "application/json");
        for (name, value) in &self.headers {
            if !name.trim().is_empty() {
                request = request.header(name, value);
            }
        }
        async move {
            let body = serde_json::to_vec(&item).map_err(io::Error::other)?;
            request
                .body(body)
                .send()
                .await
                .and_then(reqwest::Response::error_for_status)
                .map_err(|error| io::Error::other(error.without_url()))?;
            Ok(())
        }
    }

    async fn receive(&mut self) -> Option<RxJsonRpcMessage<RoleClient>> {
        self.rx.recv().await
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        self.rx.close();
        Ok(())
    }
}

struct SseEvent {
    event: String,
    data: String,
}

async fn forward_events<E, B: AsRef<[u8]>>(
    mut stream: impl StreamExt<Item = Result<B, E>> + Unpin,
    mut buffer: Vec<u8>,
    incoming: mpsc::Sender<ServerJsonRpcMessage>,
) {
    loop {
        while let Some(event) = pop_sse_event(&mut buffer) {
            if event.event == "message" || event.event.is_empty() {
                if let Ok(message) = serde_json::from_str::<ServerJsonRpcMessage>(&event.data) {
                    if incoming.send(message).await.is_err() {
                        return;
                    }
                }
            }
        }
        if buffer.len() > MAX_EVENT_BYTES {
            return;
        }
        // Idle streams must close even when the server sends no more data.
        tokio::select! {
            _ = incoming.closed() => return,
            item = stream.next() => match item {
                Some(Ok(bytes)) => buffer.extend_from_slice(bytes.as_ref()),
                _ => return,
            },
        }
    }
}

async fn wait_for_endpoint<E, B>(
    sse_url: &reqwest::Url,
    stream: &mut (impl StreamExt<Item = Result<B, E>> + Unpin),
) -> Result<(String, Vec<u8>), String>
where
    E: std::fmt::Display,
    B: AsRef<[u8]>,
{
    let mut buffer = Vec::new();
    while let Some(chunk) = stream.next().await {
        let bytes = chunk.map_err(|err| format!("SSE stream error: {err}"))?;
        buffer.extend_from_slice(bytes.as_ref());
        while let Some(event) = pop_sse_event(&mut buffer) {
            if event.event == "endpoint" {
                return Ok((join_endpoint_url(sse_url, event.data.trim())?, buffer));
            }
        }
        if buffer.len() > MAX_EVENT_BYTES {
            return Err("MCP sse endpoint event too large".to_string());
        }
    }
    Err("SSE stream ended before sending an endpoint event".to_string())
}

fn join_endpoint_url(sse_url: &reqwest::Url, endpoint: &str) -> Result<String, String> {
    if endpoint.is_empty() {
        return Err("MCP sse endpoint is empty".to_string());
    }
    let url = sse_url
        .join(endpoint)
        .map_err(|err| format!("Invalid MCP sse endpoint: {err}"))?;
    if !matches!(url.scheme(), "http" | "https") || url.origin() != sse_url.origin() {
        return Err(
            "MCP sse POST endpoint must stay on the same origin as the SSE URL".to_string(),
        );
    }
    Ok(url.to_string())
}

fn pop_sse_event(buffer: &mut Vec<u8>) -> Option<SseEvent> {
    // Frame before decoding. A network chunk may split a UTF-8 code point.
    let (split_at, skip) = buffer.windows(2).enumerate().find_map(|(i, pair)| {
        if pair == b"\n\n" {
            Some((i, 2))
        } else if pair == b"\r\n" && buffer[i + 2..].starts_with(b"\r\n") {
            Some((i, 4))
        } else {
            None
        }
    })?;
    if split_at > MAX_EVENT_BYTES {
        return None;
    }
    let raw = String::from_utf8_lossy(&buffer[..split_at]);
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
    buffer.drain(..split_at + skip);
    Some(SseEvent {
        event,
        data: data.join("\n"),
    })
}

#[cfg(test)]
mod tests {
    use super::{forward_events, join_endpoint_url, pop_sse_event, wait_for_endpoint};

    #[test]
    fn pop_sse_event_parses_endpoint_block() {
        let mut buffer = b"event: endpoint\ndata: /messages?session=1\n\nrest".to_vec();
        let event = pop_sse_event(&mut buffer).expect("event");
        assert_eq!(event.event, "endpoint");
        assert_eq!(event.data, "/messages?session=1");
        assert_eq!(buffer, b"rest");
    }

    #[tokio::test]
    async fn fragmented_unicode_and_mixed_frame_endings_preserve_leftovers() {
        let base = reqwest::Url::parse("https://example.com/sse").unwrap();
        let bytes = "event: endpoint\r\ndata: /消息\r\n\r\ndata: 中文\n\n".as_bytes();
        let mut stream =
            futures_util::stream::iter([Ok::<_, &str>(&bytes[..25]), Ok(&bytes[25..])]);
        let (url, mut rest) = wait_for_endpoint(&base, &mut stream).await.unwrap();
        assert_eq!(url, base.join("/消息").unwrap().as_str());
        assert_eq!(pop_sse_event(&mut rest).unwrap().data, "中文");
        assert!(rest.is_empty());
    }

    #[tokio::test]
    async fn idle_reader_stops_when_the_client_is_dropped() {
        let (tx, rx) = tokio::sync::mpsc::channel(1);
        let stream = futures_util::stream::pending::<Result<Vec<u8>, ()>>();
        let reader = tokio::spawn(forward_events(stream, Vec::new(), tx));
        tokio::task::yield_now().await;
        drop(rx);
        tokio::time::timeout(std::time::Duration::from_secs(1), reader)
            .await
            .expect("dropping the client must close an idle SSE stream")
            .unwrap();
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
