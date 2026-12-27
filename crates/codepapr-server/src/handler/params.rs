//! Shared named arguments for the host's JSON-RPC methods.
use super::ServerContext;
use codepapr_core::mcp_host::McpSettings;
use serde_json::Value;
use std::sync::Arc;

pub(super) fn pget<'a>(params: &'a Value, camel: &str) -> Option<&'a Value> {
    if let Some(v) = params.get(camel) {
        return Some(v);
    }
    params.get(snake_case(camel))
}

fn snake_case(camel: &str) -> String {
    let mut snake = String::new();
    for (i, c) in camel.chars().enumerate() {
        if c.is_uppercase() {
            if i > 0 {
                snake.push('_');
            }
            snake.extend(c.to_lowercase());
        } else {
            snake.push(c);
        }
    }
    snake
}

/// Large JSON payloads can be several MiB. Move the owned wire string into
/// storage while retaining the same camelCase / snake_case precedence as pget.
pub(super) fn take_string(params: &mut Value, camel: &str) -> Result<String, String> {
    let key = if params.get(camel).is_some() {
        camel
    } else {
        &snake_case(camel)
    };
    match params.get_mut(key) {
        Some(Value::String(s)) => Ok(std::mem::take(s)),
        _ => Err(format!("Missing required string parameter: {camel}")),
    }
}

pub(super) fn require_workspace(
    ctx: &Arc<ServerContext>,
    params: &Value,
) -> Result<String, String> {
    match pget(params, "workspacePath") {
        Some(Value::String(ws)) if !ws.trim().is_empty() => Ok(ws.clone()),
        None | Some(Value::Null) => ctx.default_workspace.clone().ok_or_else(|| {
            "Missing required workspacePath in params or via --workspace flag".into()
        }),
        _ => Err("Invalid parameter workspacePath, expected a nonempty string".into()),
    }
}

pub(super) fn require_path(params: &Value) -> Result<String, String> {
    require_string(params, "path").or_else(|_| require_string(params, "relativePath"))
}

pub(super) fn require_string(params: &Value, camel: &str) -> Result<String, String> {
    pget(params, camel)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
        .ok_or_else(|| format!("Missing required string parameter: {camel}"))
}

pub(super) fn require_nonempty(params: &Value, name: &str) -> Result<String, String> {
    let value = require_string(params, name)?;
    if value.trim().is_empty() {
        return Err(format!(
            "Invalid parameter {name}, expected a nonempty string"
        ));
    }
    Ok(value)
}

pub(super) fn parse_session_revision(
    params: &Value,
    name: &str,
    optional: bool,
) -> Result<Option<String>, String> {
    match pget(params, name) {
        Some(Value::Null) => Ok(None),
        None if optional => Ok(None),
        Some(Value::String(value))
            if value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()) =>
        {
            Ok(Some(value.clone()))
        }
        _ => Err(format!("{name} must be a session revision or null")),
    }
}

pub(super) fn opt_string(params: &Value, camel: &str) -> Option<String> {
    pget(params, camel)
        .and_then(|v| v.as_str())
        .map(|s| s.to_string())
}

pub(super) fn opt_bool(params: &Value, camel: &str) -> Option<bool> {
    pget(params, camel).and_then(|v| v.as_bool())
}

pub(super) fn opt_u64(params: &Value, camel: &str) -> Option<u64> {
    pget(params, camel).and_then(|v| v.as_u64())
}

pub(super) fn opt_i64(params: &Value, camel: &str) -> Option<i64> {
    pget(params, camel).and_then(Value::as_i64)
}

pub(super) fn opt_usize(params: &Value, camel: &str) -> Option<usize> {
    opt_u64(params, camel).and_then(|v| v.try_into().ok())
}

// Never drop malformed values. In particular an absent path selection can
// mean "the whole repository", and malformed sandbox options must not relax it.
pub(super) fn optional<T: serde::de::DeserializeOwned>(
    params: &Value,
    key: &str,
) -> Result<Option<T>, String> {
    match pget(params, key) {
        None | Some(Value::Null) => Ok(None),
        Some(value) => T::deserialize(value)
            .map(Some)
            .map_err(|_| format!("Invalid parameter {key}")),
    }
}

pub(super) fn string_list(params: &Value, key: &str) -> Result<Option<Vec<String>>, String> {
    optional(params, key)
}

pub(super) fn git_pathspecs(params: &Value) -> Result<Option<Vec<String>>, String> {
    let paths = string_list(params, "pathspecs")?;
    if paths
        .as_ref()
        .is_some_and(|paths| paths.is_empty() || paths.iter().any(|s| s.trim().is_empty()))
    {
        return Err("Invalid parameter pathspecs, expected a nonempty list of paths".into());
    }
    Ok(paths)
}

pub(super) fn require_generation(params: &Value, key: &str) -> Result<i64, String> {
    opt_i64(params, key)
        .filter(|value| *value >= 0)
        .ok_or_else(|| format!("Invalid parameter {key}, expected a nonnegative integer"))
}

pub(super) fn parse_mcp_settings(params: &Value) -> Result<McpSettings, String> {
    let raw = pget(params, "settings")
        .cloned()
        .unwrap_or_else(|| params.clone());
    serde_json::from_value(raw).map_err(|e| format!("Invalid MCP settings: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn large_wire_strings_are_moved_with_the_same_alias_precedence_as_reads() {
        for key in ["messagesJson", "messages_json"] {
            let mut params = json!({key: "中文".repeat(50_000)});
            let pointer = params[key].as_str().unwrap().as_ptr();
            let owned = take_string(&mut params, "messagesJson").unwrap();
            assert_eq!(owned.as_ptr(), pointer);
            assert_eq!(owned.len(), 300_000);
        }
        let mut params = json!({"messagesJson":null, "messages_json":"ignored"});
        assert_eq!(
            take_string(&mut params, "messagesJson"),
            require_string(&params, "messagesJson")
        );
    }

    #[test]
    fn only_missing_and_null_selections_default_to_everything() {
        for valid in [json!({}), json!({"pathspecs":null})] {
            assert_eq!(git_pathspecs(&valid).unwrap(), None);
        }
        assert_eq!(
            git_pathspecs(&json!({"pathspecs":["a"," b "]}))
                .unwrap()
                .unwrap(),
            ["a", " b "]
        );
    }

    #[test]
    fn invalid_generations_do_not_discard_from_zero() {
        for invalid in [
            json!({}),
            json!({"fromGeneration": -1}),
            json!({"fromGeneration": u64::MAX}),
        ] {
            assert!(require_generation(&invalid, "fromGeneration").is_err());
        }
        assert_eq!(
            require_generation(&json!({"from_generation":0}), "fromGeneration").unwrap(),
            0
        );
    }
}
