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
                println!("LSP Availability for '{language}':");
                println!("  Available: {available}");
                println!("  Running:   {}", res["running"].as_bool().unwrap_or(false));
                if let Some(origin) = res["toolOrigin"].as_str() {
                    println!("  Origin:    {origin}");
                }
                if let Some(source) = res["toolSource"].as_str() {
                    println!("  Source:    {source}");
                }
            }
        }
        LspSubcommand::Diag { language, path } => {
            let res = diagnostics(client, workspace, &language, path.as_deref()).await?;

            if json_mode {
                println!("{}", serde_json::to_string_pretty(&res)?);
            } else {
                print!("{}", render_diagnostics(&res));
            }
        }
    }
    Ok(())
}

async fn diagnostics(
    client: &RpcClient,
    workspace: &str,
    language: &str,
    path: Option<&str>,
) -> Result<Value, Box<dyn std::error::Error>> {
    let mut params = json!({"workspacePath": workspace, "languageId": language});
    let Some(path) = path else {
        let server = client.call("lsp/startServer", params.clone()).await?;
        require_diagnostics(&server)?;
        let result = client.call("lsp/diagnostics", params).await?;
        if result["diagnostics"].as_object().is_none_or(|reports| reports.is_empty()) {
            return Err("No workspace diagnostics published yet. Use --path <file> to check a file.".into());
        }
        return Ok(result);
    };

    // A fresh CLI connection has no open documents. Most servers publish
    // diagnostics only after didOpen, even if the file is already on disk.
    let file = client.call("fs/readTextFile", json!({
        "workspacePath": workspace, "relativePath": path, "maxBytes": 1_000_000,
    })).await?;
    if file["truncatedByBytes"] == true || file["truncatedByRange"] == true {
        return Err(format!("Cannot diagnose a partial document: {path}").into());
    }
    params["relativePath"] = json!(file["path"].as_str().unwrap_or(path));
    let mut open = params.clone();
    open["content"] = json!(file["content"].as_str().ok_or("Missing file content")?);
    open["version"] = json!(1);
    // The host returns as soon as a report arrives for this document.
    open["diagWaitMs"] = json!(2_000);
    let reply = client.call("lsp/openDocument", open).await?;
    let closed = client.call("lsp/closeDocument", params).await;
    let message = &reply["message"];
    require_diagnostics(&message["server"])?;
    let report = &message["diagnostics"][0];
    let Some(uri) = report["uri"].as_str().filter(|_| report["diagnostics"].is_array()) else {
        return Err(format!("No diagnostics received for {path} before the deadline.").into());
    };
    closed?;
    Ok(json!({"diagnostics": { (uri): report }}))
}

fn require_diagnostics(server: &Value) -> Result<(), Box<dyn std::error::Error>> {
    if server["toolSource"] == "builtin-fallback" {
        return Err("Diagnostics unavailable. The built-in symbol parser cannot provide diagnostics.".into());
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
#[path = "lsp/diagnostics_tests.rs"]
mod diagnostics_tests;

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
