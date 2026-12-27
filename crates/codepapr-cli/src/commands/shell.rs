use crate::rpc_client::RpcClient;
use serde_json::{json, Value};
use std::process::ExitCode;

fn exit_status(response: &Value) -> u8 {
    if response["timedOut"] == true {
        return 124;
    }
    // A killed child has no exit code. Never truncate an OS error into success.
    response["status"].as_i64().and_then(|code| u8::try_from(code).ok()).unwrap_or(1)
}

pub async fn run(
    client: &RpcClient,
    workspace: &str,
    command: String,
    args: Vec<String>,
    json_mode: bool,
) -> Result<ExitCode, Box<dyn std::error::Error>> {
    let res = client.call("shell/execute", json!({
        "workspacePath": workspace,
        "command": command,
        "args": if args.is_empty() { None } else { Some(args) },
    })).await?;

    if json_mode {
        println!("{}", serde_json::to_string_pretty(&res)?);
    } else {
        if let Some(stdout) = res.get("stdout").and_then(|v| v.as_str()) {
            if !stdout.is_empty() {
                print!("{stdout}");
                if !stdout.ends_with('\n') {
                    println!();
                }
            }
        }
        if let Some(stderr) = res.get("stderr").and_then(|v| v.as_str()) {
            if !stderr.is_empty() {
                eprint!("{stderr}");
                if !stderr.ends_with('\n') {
                    eprintln!();
                }
            }
        }
    }

    Ok(ExitCode::from(exit_status(&res)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reports_child_status_timeout_or_termination() {
        assert_eq!(exit_status(&json!({"status": 0})), 0);
        assert_eq!(exit_status(&json!({"status": 7})), 7);
        assert_eq!(exit_status(&json!({"status": 0, "timedOut": true})), 124);
        assert_eq!(exit_status(&json!({"status": null})), 1);
        assert_eq!(exit_status(&json!({"status": -256})), 1);
    }
}
