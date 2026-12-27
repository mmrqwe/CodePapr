use super::{params::*, ServerContext};
use crate::{
    client::ClientSession,
    tasks::{Task, MAX_TASK_ID},
};
use serde_json::Value;
use std::sync::Arc;

pub(super) fn id(params: &Value) -> Result<u64, String> {
    optional::<u64>(params, "taskId")?
        .filter(|id| (1..=MAX_TASK_ID).contains(id))
        .ok_or_else(|| "Invalid parameter taskId".to_string())
}

pub(super) fn enqueue(
    ctx: &Arc<ServerContext>,
    client: &ClientSession,
    params: &Value,
) -> Result<Value, String> {
    let workspace = require_workspace(ctx, params)?;
    let task = match require_string(params, "taskType")?.as_str() {
        "list_files" => Task::ListFiles {
            path: optional(params, "relativePath")?,
            depth: optional(params, "maxDepth")?,
        },
        "read_file" => Task::ReadFile {
            path: require_nonempty(params, "relativePath")?,
            bytes: optional(params, "maxBytes")?,
        },
        "run_command" => Task::RunCommand {
            command: require_nonempty(params, "command")?,
            args: string_list(params, "args")?,
            timeout: optional(params, "timeoutSeconds")?,
        },
        other => return Err(format!("Invalid parameter taskType: {other}")),
    };
    Ok(client.tasks.enqueue(&ctx.queue, workspace, task)?.into())
}
