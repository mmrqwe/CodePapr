use super::{
    search_workspace_paths_impl_full, search_workspace_text_impl_full, PathSearchResult,
    SearchResult,
};
use crate::shell::background::run_cancellable_command_task;

/// Shared path and content search options. Tokens are scoped to the caller by the host.
#[derive(Default)]
pub struct SearchRequest {
    pub workspace_path: String,
    pub query: String,
    pub case_sensitive: Option<bool>,
    pub is_regexp: Option<bool>,
    pub max_results: Option<usize>,
    pub include_codepapr_apps: Option<bool>,
    pub include_ignored_dirs: Option<bool>,
    pub include_globs: Option<Vec<String>>,
    pub exclude_globs: Option<Vec<String>>,
    pub cancel_token: Option<String>,
}

impl SearchRequest {
    pub async fn text(
        self,
        context_lines: Option<usize>,
        max_matches_per_file: Option<usize>,
        max_bytes_per_file: Option<usize>,
    ) -> Result<SearchResult, String> {
        run_cancellable_command_task(self.cancel_token, move |cancelled| {
            search_workspace_text_impl_full(
                self.workspace_path,
                self.query,
                self.case_sensitive,
                self.is_regexp,
                context_lines,
                self.max_results,
                max_matches_per_file,
                max_bytes_per_file,
                self.include_codepapr_apps,
                self.include_ignored_dirs,
                self.include_globs,
                self.exclude_globs,
                &cancelled,
            )
        })
        .await
    }

    pub async fn paths(self, files_only: bool) -> Result<PathSearchResult, String> {
        run_cancellable_command_task(self.cancel_token, move |cancelled| {
            search_workspace_paths_impl_full(
                self.workspace_path,
                self.query,
                self.case_sensitive,
                self.is_regexp,
                self.max_results,
                self.include_codepapr_apps,
                self.include_ignored_dirs,
                self.include_globs,
                self.exclude_globs,
                files_only,
                &cancelled,
            )
        })
        .await
    }
}

// Retain the existing public API for callers that don't need cancellation.
#[allow(clippy::too_many_arguments)]
pub async fn search_workspace_text(
    workspace_path: String,
    query: String,
    case_sensitive: Option<bool>,
    is_regexp: Option<bool>,
    context_lines: Option<usize>,
    max_results: Option<usize>,
    max_matches_per_file: Option<usize>,
    max_bytes_per_file: Option<usize>,
    include_codepapr_apps: Option<bool>,
    include_ignored_dirs: Option<bool>,
    include_globs: Option<Vec<String>>,
    exclude_globs: Option<Vec<String>>,
) -> Result<SearchResult, String> {
    SearchRequest {
        workspace_path,
        query,
        case_sensitive,
        is_regexp,
        max_results,
        include_codepapr_apps,
        include_ignored_dirs,
        include_globs,
        exclude_globs,
        cancel_token: None,
    }
    .text(context_lines, max_matches_per_file, max_bytes_per_file)
    .await
}

#[allow(clippy::too_many_arguments)]
pub async fn search_workspace_paths(
    workspace_path: String,
    query: String,
    case_sensitive: Option<bool>,
    is_regexp: Option<bool>,
    max_results: Option<usize>,
    include_codepapr_apps: Option<bool>,
    include_ignored_dirs: Option<bool>,
    include_globs: Option<Vec<String>>,
    exclude_globs: Option<Vec<String>>,
) -> Result<PathSearchResult, String> {
    SearchRequest {
        workspace_path,
        query,
        case_sensitive,
        is_regexp,
        max_results,
        include_codepapr_apps,
        include_ignored_dirs,
        include_globs,
        exclude_globs,
        cancel_token: None,
    }
    .paths(false)
    .await
}
