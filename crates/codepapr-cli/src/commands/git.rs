use crate::rpc_client::RpcClient;
use codepapr_core::snapshot::GitOperationResult;
use serde_json::{json, Value};

#[derive(clap::Subcommand, Debug)]
pub enum GitSubcommand {
    #[command(about = "Show repository status")]
    Status,

    #[command(about = "Show git diff")]
    Diff {
        #[arg(long, help = "Show staged diff")]
        staged: bool,

        #[arg(help = "Path specifications to filter diff")]
        pathspecs: Vec<String>,
    },

    #[command(about = "Stage files for commit")]
    Stage {
        #[arg(short, long, help = "Stage all modified and untracked files")]
        all: bool,

        #[arg(help = "Files to stage")]
        pathspecs: Vec<String>,
    },

    #[command(about = "Commit staged changes")]
    Commit {
        #[arg(short, long, help = "Commit message")]
        message: String,

        #[arg(short = 'a', long = "all", help = "Automatically stage files that have been modified and deleted")]
        stage_all: bool,

        #[arg(long, help = "Allow an empty commit")]
        allow_empty: bool,

        #[arg(help = "Specific files to commit")]
        pathspecs: Vec<String>,
    },

    #[command(about = "List or checkout branches")]
    Branch {
        #[arg(short, long, help = "Checkout branch name")]
        checkout: Option<String>,

        #[arg(long, help = "Create new branch when checking out")]
        create: bool,
    },
}

// Git domain failures are successful RPC replies carrying ok=false.
// Keep JSON machine readable and return a nonzero process status in both modes.
fn print_operation(res: Value, json_mode: bool) -> Result<(), Box<dyn std::error::Error>> {
    if json_mode {
        println!("{}", serde_json::to_string_pretty(&res)?);
    }
    let operation: GitOperationResult = serde_json::from_value(res)?;
    if !operation.ok {
        return Err(operation.message.into());
    }
    if !json_mode {
        println!("{}", operation.message);
    }
    Ok(())
}

pub async fn run(
    client: &RpcClient,
    workspace: &str,
    cmd: GitSubcommand,
    json_mode: bool,
) -> Result<(), Box<dyn std::error::Error>> {
    match cmd {
        GitSubcommand::Status => {
            crate::commands::status::run(client, workspace, json_mode).await?;
        }
        GitSubcommand::Diff { staged, pathspecs } => {
            let res = client.call("git/diff", json!({
                "workspacePath": workspace,
                "staged": staged,
                "pathspecs": if pathspecs.is_empty() { None } else { Some(pathspecs) },
            })).await?;

            if json_mode {
                println!("{}", serde_json::to_string_pretty(&res)?);
            }
            if res["available"] == false || res["message"].is_string() {
                return Err(res["message"].as_str().unwrap_or("Git diff unavailable").to_owned().into());
            }
            if !json_mode {
                let diff_text = res.get("diff").and_then(|v| v.as_str()).unwrap_or("");
                if diff_text.is_empty() {
                    match res["stat"].as_str().filter(|stat| !stat.is_empty()) {
                        Some(stat) => print!("{stat}"),
                        None => println!("No differences found."),
                    }
                } else {
                    println!("{diff_text}");
                }
                if res["truncated"] == true {
                    eprintln!("Warning: diff output truncated.");
                }
            }
        }
        GitSubcommand::Stage { all, pathspecs } => {
            let res = client.call("git/stage", json!({
                "workspacePath": workspace,
                "all": all,
                "pathspecs": if pathspecs.is_empty() { None } else { Some(pathspecs) },
            })).await?;
            print_operation(res, json_mode)?;
        }
        GitSubcommand::Commit { message, stage_all, allow_empty, pathspecs } => {
            let res = client.call("git/commit", json!({
                "workspacePath": workspace,
                "message": message,
                "stageAll": stage_all,
                "allowEmpty": allow_empty,
                "pathspecs": if pathspecs.is_empty() { None } else { Some(pathspecs) },
            })).await?;
            print_operation(res, json_mode)?;
        }
        GitSubcommand::Branch { checkout, create } => {
            if let Some(branch_name) = checkout {
                let res = client.call("git/branchCheckout", json!({
                    "workspacePath": workspace,
                    "branchName": branch_name,
                    "create": create,
                })).await?;
                print_operation(res, json_mode)?;
            } else {
                let res = client.call("git/branchList", json!({
                    "workspacePath": workspace,
                })).await?;

                if json_mode {
                    println!("{}", serde_json::to_string_pretty(&res)?);
                } else {
                    let branches = if let Some(arr) = res.as_array() {
                        Some(arr)
                    } else {
                        res.get("branches").and_then(|v| v.as_array())
                    };

                    if let Some(branches) = branches {
                        println!("Branches:");
                        for b in branches {
                            let name = b.get("name").and_then(|v| v.as_str()).unwrap_or("");
                            let is_current = b.get("isCurrent")
                                .or_else(|| b.get("current"))
                                .and_then(|v| v.as_bool())
                                .unwrap_or(false);
                            let is_remote = b.get("isRemote").and_then(|v| v.as_bool()).unwrap_or(false);
                            let prefix = if is_current { "* " } else { "  " };
                            let kind = if is_remote { " [remote]" } else { "" };
                            println!("{prefix}{name}{kind}");
                        }
                    }
                }
            }
        }
    }
    Ok(())
}
