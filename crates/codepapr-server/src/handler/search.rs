use super::{json_ok, params::*, ServerContext};
use crate::client::{ClientSession, Transport};
use codepapr_core::workspace_fs::search::SearchRequest;
use serde_json::Value;
use std::sync::Arc;

pub(super) async fn handle(
    ctx: &Arc<ServerContext>,
    client: &ClientSession,
    method: &str,
    params: &Value,
) -> Result<Value, String> {
    let request = SearchRequest {
        workspace_path: require_workspace(ctx, params)?,
        query: require_string(params, "query")?,
        case_sensitive: opt_bool(params, "caseSensitive"),
        is_regexp: opt_bool(params, "isRegexp"),
        max_results: opt_usize(params, "maxResults"),
        include_codepapr_apps: opt_bool(params, "includeCodepaprApps"),
        include_ignored_dirs: opt_bool(params, "includeIgnoredDirs"),
        include_globs: string_list(params, "includeGlobs")?,
        exclude_globs: string_list(params, "excludeGlobs")?,
        cancel_token: optional::<String>(params, "cancelToken")?
            .filter(|s| !s.trim().is_empty())
            .map(|s| client.command_token(&s)),
    };
    let search = async {
        if method == "fs/searchPaths" {
            json_ok(
                request
                    .paths(opt_bool(params, "filesOnly").unwrap_or(false))
                    .await?,
            )
        } else {
            json_ok(
                request
                    .text(
                        opt_usize(params, "contextLines"),
                        opt_usize(params, "maxMatchesPerFile"),
                        opt_usize(params, "maxBytesPerFile"),
                    )
                    .await?,
            )
        }
    };
    // Closing stdin in one-shot mode still permits collection of the last reply.
    tokio::select! {
        biased;
        _ = client.disconnected(), if client.transport == Transport::Tcp => Err("Search caller disconnected".into()),
        result = search => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::handler::shell;
    use codepapr_core::{events::NoopEventSink, test_helpers::TestWorkspace};
    use serde_json::json;

    #[test]
    fn cancelling_a_picker_or_content_request_spares_other_tokens_and_connections() {
        // Hold the only worker until all three futures have registered. This
        // exercises cancellation while queued without relying on timing or a giant tree.
        tokio::runtime::Builder::new_current_thread()
            .max_blocking_threads(1)
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                let ws = TestWorkspace::new("cancel-search");
                std::fs::write(ws.file_path("needle.txt"), "needle").unwrap();
                let sink = Arc::new(NoopEventSink);
                let ctx = Arc::new(ServerContext::new(Some(ws.workspace_arg()), sink.clone()));
                let left = ClientSession::new(sink.clone(), Transport::Tcp);
                let right = ClientSession::new(sink, Transport::Tcp);
                for method in ["fs/searchPaths", "fs/search"] {
                    let (release, gate) = tokio::sync::oneshot::channel::<()>();
                    let worker = tokio::task::spawn_blocking(move || gate.blocking_recv());
                    let query = json!({"query":"needle","filesOnly":true,"cancelToken":"picker"});
                    let other = json!({"query":"needle","cancelToken":"mention"});
                    let mut first = std::pin::pin!(handle(&ctx, &left, method, &query));
                    let mut second = std::pin::pin!(handle(&ctx, &right, method, &query));
                    let mut mention = std::pin::pin!(handle(&ctx, &left, "fs/searchPaths", &other));
                    tokio::select! {
                        biased;
                        result = &mut first => panic!("completed before release: {result:?}"),
                        result = &mut second => panic!("completed before release: {result:?}"),
                        result = &mut mention => panic!("completed before release: {result:?}"),
                        _ = std::future::ready(())=>{}
                    }
                    for expected in [true, false] {
                        let result =
                            shell::handle(&ctx, &left, "shell/cancel", json!({"token":"picker"}))
                                .await
                                .unwrap();
                        assert_eq!(result, expected);
                    }
                    release.send(()).unwrap();
                    worker.await.unwrap().unwrap();
                    assert_eq!(first.await.unwrap_err(), "SEARCH_CANCELLED");
                    for result in [second.await, mention.await] {
                        assert_eq!(result.unwrap()["matches"][0]["path"], "needle.txt");
                    }
                }
            });
    }
}
