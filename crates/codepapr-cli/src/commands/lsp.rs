use crate::rpc_client::RpcClient;
use serde_json::{json, Value};

#[derive(clap::Subcommand, Debug)]
pub enum LspSubcommand {
    #[command(about = "Check if a language server is available for a language")]
    Check {
        #[arg(help = "Language identifier (e.g. rust, typescript, python)")]
        language: String,
    },

    #[command(about = "Query LSP diagnostics for a language / file")]
    Diag {
        #[arg(help = "Language identifier")]
        language: String,

        #[arg(short, long, help = "Relative path to file to query diagnostics for")]
        path: Option<String>,
    },
}

pub async fn run(
    client: &RpcClient,
    workspace: &str,
    cmd: LspSubcommand,
    json_mode: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    match cmd {
        LspSubcommand::Check { language } => {
            let res = client.call("lsp/queryAvailability", json!({
                "workspacePath": workspace,
                "languageId": language,
            })).await?;

            if json_mode {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                let available = res.get("available").and_then(|v| v.as_bool()).unwrap_or(false);
                let mode = res.get("mode").and_then(|v| v.as_str()).unwrap_or("unknown");
                println!("LSP Availability for '{language}':");
                println!("  Available: {available}");
                println!("  Mode:      {mode}");
                if let Some(reason) = res.get("reason").and_then(|v| v.as_str()) {
                    println!("  Reason:    {reason}");
                }
            }
        }
        LspSubcommand::Diag { language, path } => {
            let res = client.call("lsp/diagnostics", json!({
                "workspacePath": workspace,
                "languageId": language,
                "relativePath": path,
            })).await?;

            if json_mode {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                print!("{}", render_diagnostics(&res));
            }
        }
    }
    Ok(())
}

fn render_diagnostics(result: &Value) -> String {
    let mut details = String::new();
    let mut count = 0;
    for (uri, report) in result["diagnostics"].as_object().into_iter().flatten() {
        for item in report["diagnostics"].as_array().into_iter().flatten() {
            let severity = match item["severity"].as_u64() {
                Some(1) => "error",
                Some(2) => "warning",
                Some(4) => "hint",
                _ => "info",
            };
            let message = item["message"].as_str().unwrap_or_default();
            let line = item.pointer("/range/start/line").and_then(Value::as_u64);
            let position = line.map(|line| format!(":{}", line.saturating_add(1))).unwrap_or_default();
            details.push_str(&format!("  [{severity}] {uri}{position}: {message}\n"));
            count += 1;
        }
    }
    format!("Diagnostics ({count}):\n{details}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostic_text_uses_the_file_map_and_lsp_severity() {
        let response = json!({
            "diagnostics": {
                "file:///project/first.ts": { "diagnostics": [
                    { "severity": 1, "range": { "start": { "line": 2 } }, "message": "Type mismatch" }
                ] },
                "file:///project/second.ts": { "diagnostics": [
                    { "severity": 2, "range": { "start": { "line": 0 } }, "message": "Unused value" }
                ] }
            }
        });
        let output = render_diagnostics(&response);
        assert!(output.starts_with("Diagnostics (2):"));
        assert!(output.contains("[error] file:///project/first.ts:3: Type mismatch"));
        assert!(output.contains("[warning] file:///project/second.ts:1: Unused value"));
    }
}
