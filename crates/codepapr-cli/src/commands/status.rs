use crate::rpc_client::RpcClient;
use codepapr_core::snapshot::GitStatusResult;
use serde_json::json;

fn busy_error(response: &serde_json::Value) -> Option<&str> {
    let message = response["message"].as_str()?;
    let code = message.split_once(':').map_or(message, |(code, _)| code);
    (response["available"] == false && code.trim_end() == "SNAPSHOT_BUSY").then_some(message)
}

pub async fn run(client: &RpcClient, workspace: &str, json_mode: bool) -> Result<(), Box<dyn std::error::Error>> {
    let res = client.call("git/status", json!({
        "workspacePath": workspace,
    })).await?;

    if json_mode {
        println!("{}", serde_json::to_string_pretty(&res)?);
    }
    // An in-progress setup can report isRepo=false before the first commit.
    // Keep its JSON reply, but never treat a lock conflict as an empty project.
    if let Some(error) = busy_error(&res) {
        return Err(error.into());
    }
    if json_mode {
        return Ok(());
    }

    let status: GitStatusResult = serde_json::from_value(res)?;
    if !status.is_repo {
        println!("Workspace is not a Git repository: {workspace}");
        if let Some(msg) = status.message {
            println!("Note: {msg}");
        }
        return Ok(());
    }
    if !status.available {
        return Err(status.message.unwrap_or_else(|| "Git status unavailable".into()).into());
    }

    let branch = status.branch.as_deref().unwrap_or("detached");
    let head = status.head_short.as_deref().unwrap_or("unborn");
    println!("Branch: {branch} (HEAD: {head})");
    println!("Workspace: {workspace}\n");
    if status.entries.is_empty() {
        println!("Working tree clean - no staged or unstaged changes.");
        return Ok(());
    }
    println!("Changes ({}):", status.entries.len());
    for entry in status.entries {
        let flags = if entry.is_untracked {
            "??".to_string()
        } else {
            format!("{}{}", entry.index_status, entry.worktree_status)
        };
        let path = match entry.old_path {
            Some(old) => format!("{old} -> {}", entry.path),
            None => entry.path,
        };
        println!("  {flags} {path}");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn busy_status_is_distinct_from_an_uninitialized_workspace() {
        for message in ["SNAPSHOT_BUSY", "SNAPSHOT_BUSY: retry"] {
            let response = json!({"available":false,"isRepo":false,"message":message});
            assert_eq!(busy_error(&response), Some(message));
        }
        for message in ["not found", "SNAPSHOT_BUSY_FILE", "invalid path: SNAPSHOT_BUSY"] {
            let response = json!({"available":false,"isRepo":false,"message":message});
            assert_eq!(busy_error(&response), None);
        }
    }
}
