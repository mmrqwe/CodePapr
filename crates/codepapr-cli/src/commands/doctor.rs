use crate::rpc_client::RpcClient;
use codepapr_core::agent_runtime::{resolve_node, resolve_sidecar_script};
use serde_json::json;
use std::path::Path;

pub async fn run(
    client: Option<&RpcClient>,
    workspace: &str,
    json_mode: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    let ws_path = Path::new(workspace);
    let ws_exists = ws_path.exists();
    let ws_is_dir = ws_path.is_dir();
    let (database_version, database_error) = if ws_is_dir {
        match codepapr_core::db::inspect_project_schema(ws_path) {
            Ok(version) => (version, None),
            Err(message) => (None, Some(message)),
        }
    } else {
        (None, None)
    };

    // Check server binary
    let server_bin = crate::rpc_client::find_server_binary();
    let server_bin_ok = server_bin.is_ok();
    let server_bin_path = server_bin.as_ref().map(|p| p.to_string_lossy().to_string()).unwrap_or_default();

    // Follow the host's overrides and bundled runtime lookup, independent of -C.
    let node_check = resolve_node().ok().and_then(|path| {
        std::process::Command::new(path).arg("--version").output().ok()
    });
    let (node_ok, node_version) = match node_check {
        Some(out) if out.status.success() => {
            (true, String::from_utf8_lossy(&out.stdout).trim().to_string())
        }
        _ => (false, "Not found".to_string()),
    };

    let sidecar_found = resolve_sidecar_script(None).ok().map(|p| p.display().to_string());

    // Check server RPC connectivity
    let mut server_connected = false;
    let mut server_version = "Unknown".to_string();
    let mut git_repo = false;
    let mut git_branch = "Unknown".to_string();

    if let Some(c) = client {
        if let Ok(init_res) = c.call("initialize", json!({})).await {
            server_connected = true;
            if let Some(v) = init_res.get("serverInfo").and_then(|s| s.get("version")).and_then(|v| v.as_str()) {
                server_version = v.to_string();
            }
        }

        if let Ok(git_res) = c.call("git/status", json!({"workspacePath": workspace})).await {
            git_repo = git_res.get("isRepo").and_then(|v| v.as_bool()).unwrap_or(false);
            if let Some(b) = git_res.get("branch").and_then(|v| v.as_str()) {
                git_branch = b.to_string();
            }
        }
    }

    if json_mode {
        println!("{}", serde_json::to_string_pretty(&json!({
            "workspace": {
                "path": workspace,
                "exists": ws_exists,
                "isDir": ws_is_dir,
                "databaseVersion": database_version,
                "databaseError": database_error,
            },
            "server": {
                "binaryFound": server_bin_ok,
                "binaryPath": server_bin_path,
                "connected": server_connected,
                "version": server_version,
            },
            "git": {
                "isRepo": git_repo,
                "branch": git_branch,
            },
            "runtime": {
                "nodeFound": node_ok,
                "nodeVersion": node_version,
                "sidecarScript": sidecar_found,
            }
        }))?);
        return Ok(());
    }

    println!("CodePapr Environment Doctor");
    println!("============================");

    // 1. Workspace
    println!("\n[Workspace]");
    println!("  Path:        {workspace}");
    println!("  Status:      {}", if ws_exists && ws_is_dir { "✓ Directory exists" } else { "✗ Invalid directory" });
    if let Some(error) = database_error {
        println!("  Project DB:  ! {error}");
    } else if let Some(version) = database_version {
        println!("  Project DB:  ✓ Schema v{version}");
    } else if ws_is_dir {
        println!("  Project DB:  Not created yet");
    }

    // 2. Server
    println!("\n[Host Server]");
    if server_bin_ok {
        println!("  Binary:      ✓ Found at {server_bin_path}");
    } else {
        println!("  Binary:      ✗ Not found (run `cargo build -p codepapr-server`)");
    }
    if server_connected {
        println!("  Daemon RPC:  ✓ Connected (v{server_version})");
    } else {
        println!("  Daemon RPC:  ! Offline (auto-launch on command execution)");
    }

    // 3. Git
    println!("\n[Git Repository]");
    if git_repo {
        println!("  Status:      ✓ Valid repository");
        println!("  Branch:      {git_branch}");
    } else {
        println!("  Status:      ! Not a git repository");
    }

    // 4. Node.js & Sidecar
    println!("\n[Sidecar Agent Runtime]");
    if node_ok {
        println!("  Node.js:     ✓ Found ({node_version})");
    } else {
        println!("  Node.js:     ✗ Unable to resolve or start Node.js");
    }
    if let Some(sc) = sidecar_found {
        println!("  Sidecar:     ✓ Found at {sc}");
    } else {
        println!("  Sidecar:     ! Not built yet (run `npm run build:sidecar --workspace=@codepapr/ui`)");
    }

    println!("\nAll critical systems checked.");
    Ok(())
}
