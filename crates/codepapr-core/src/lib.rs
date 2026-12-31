//! CodePapr core library.

#[cfg(feature = "full")]
pub mod agent_runtime;
#[cfg(feature = "full")]
pub mod agent_runtime_lsp;
#[cfg(feature = "full")]
pub mod agent_runtime_tools;
pub mod auth;
pub mod db;
pub mod download_verification;
pub mod events;
pub mod git_operations;
pub mod host_auth;
pub mod host_rpc;
#[cfg(feature = "full")]
pub mod lsp;
#[cfg(feature = "full")]
pub mod lsp_fallback;
#[cfg(feature = "full")]
pub mod lsp_managed_tools;
pub mod mcp_host;
pub mod mcp_sse;
pub mod memory_write_seq;
pub mod settings_vault;
pub mod shared;
pub mod shell;
pub mod snapshot;
#[cfg(feature = "full")]
pub mod symbol_provider;
pub mod test_helpers;
pub mod web;
pub mod workspace_fs;

#[cfg(test)]
mod error_contract_tests;

pub fn version() -> &'static str {
    env!("CARGO_PKG_VERSION")
}
