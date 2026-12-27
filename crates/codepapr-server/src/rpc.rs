use serde::{Deserialize, Serialize};
use serde_json::Value;

#[cfg(test)]
mod tests;

pub struct JsonRpcRequest {
    pub id: Option<Value>,
    pub method: String,
    pub params: Value,
}

impl JsonRpcRequest {
    pub fn parse(line: &str) -> Result<Self, (i64, String)> {
        let mut fields: serde_json::Map<String, Value> =
            serde_json::from_str(line).map_err(|err| {
                let code = if err.is_data() { -32600 } else { -32700 };
                (code, err.to_string())
            })?;
        let invalid = || (-32600, "Invalid request".into());
        // Omitted version is supported by legacy clients. An explicit id, even
        // null, requires a response. Only a missing id denotes a notification.
        if fields.get("jsonrpc").is_some_and(|v| v != "2.0") {
            return Err(invalid());
        }
        let id = fields.remove("id");
        if matches!(
            id,
            Some(Value::Array(_) | Value::Object(_) | Value::Bool(_))
        ) {
            return Err(invalid());
        }
        let Some(Value::String(method)) = fields.remove("method") else {
            return Err(invalid());
        };
        Ok(Self {
            id,
            method,
            params: fields.remove("params").unwrap_or_default(),
        })
    }
}

pub fn method_error(message: String) -> (i64, String) {
    let code = if message.starts_with("Unknown JSON-RPC method:") {
        -32601
    } else if message.starts_with("Invalid parameter") || message.starts_with("Missing required") {
        -32602
    } else {
        -32603
    };
    (code, message)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcNotification {
    pub jsonrpc: String,
    pub method: String,
    pub params: Value,
}

impl JsonRpcResponse {
    pub fn success(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn error(id: Value, code: i64, message: String) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message,
                data: None,
            }),
        }
    }
}

impl JsonRpcNotification {
    pub fn new(method: impl Into<String>, params: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            method: method.into(),
            params,
        }
    }
}
