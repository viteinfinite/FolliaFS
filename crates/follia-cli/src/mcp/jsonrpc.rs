//! JSON-RPC 2.0 framing for MCP over stdio: one JSON message per line.
//!
//! Only single messages are accepted: MCP removed batches in 2025-06-18,
//! so an array is an invalid request.

use serde_json::{json, Value};

pub const PARSE_ERROR: i64 = -32700;
pub const INVALID_REQUEST: i64 = -32600;
pub const METHOD_NOT_FOUND: i64 = -32601;
pub const INVALID_PARAMS: i64 = -32602;

/// A JSON-RPC error object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> RpcError {
        RpcError {
            code,
            message: message.into(),
        }
    }
}

/// One line from the client, classified.
#[derive(Debug, Clone, PartialEq)]
pub enum Incoming {
    /// A request: it gets exactly one response with the same id.
    Request {
        id: Value,
        method: String,
        params: Value,
    },
    /// A notification: no response.
    Notification { method: String },
    /// A response to a request of ours. This server sends none, so it is
    /// ignored.
    Response,
    /// Not a valid message: answered with this error (id null when the
    /// id could not be read).
    Invalid { id: Value, error: RpcError },
}

pub fn parse_line(line: &str) -> Incoming {
    let message: Value = match serde_json::from_str(line) {
        Ok(message) => message,
        Err(error) => return invalid(Value::Null, PARSE_ERROR, format!("not valid JSON: {error}")),
    };
    let Value::Object(fields) = message else {
        return invalid(
            Value::Null,
            INVALID_REQUEST,
            "expected one JSON-RPC message object (batches are not supported)",
        );
    };
    let id = fields.get("id").cloned();
    let usable_id = match &id {
        Some(id @ (Value::String(_) | Value::Number(_))) => Some(id.clone()),
        _ => None,
    };
    if fields.get("jsonrpc") != Some(&json!("2.0")) {
        return invalid(
            usable_id.unwrap_or(Value::Null),
            INVALID_REQUEST,
            "`jsonrpc` must be \"2.0\"",
        );
    }
    match fields.get("method") {
        Some(Value::String(method)) => match (id, usable_id) {
            (None, _) => Incoming::Notification {
                method: method.clone(),
            },
            (Some(_), Some(id)) => Incoming::Request {
                id,
                method: method.clone(),
                params: fields.get("params").cloned().unwrap_or_else(|| json!({})),
            },
            (Some(_), None) => invalid(
                Value::Null,
                INVALID_REQUEST,
                "`id` must be a string or a number",
            ),
        },
        Some(_) => invalid(
            usable_id.unwrap_or(Value::Null),
            INVALID_REQUEST,
            "`method` must be a string",
        ),
        None if fields.contains_key("result") || fields.contains_key("error") => Incoming::Response,
        None => invalid(
            usable_id.unwrap_or(Value::Null),
            INVALID_REQUEST,
            "missing `method`",
        ),
    }
}

fn invalid(id: Value, code: i64, message: impl Into<String>) -> Incoming {
    Incoming::Invalid {
        id,
        error: RpcError::new(code, message),
    }
}

pub fn success(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

pub fn failure(id: &Value, error: &RpcError) -> Value {
    json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": error.code, "message": error.message },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requests_and_notifications() {
        assert_eq!(
            parse_line(r#"{"jsonrpc":"2.0","id":1,"method":"tools/list"}"#),
            Incoming::Request {
                id: json!(1),
                method: "tools/list".into(),
                params: json!({}),
            }
        );
        assert_eq!(
            parse_line(r#"{"jsonrpc":"2.0","id":"a","method":"x","params":{"k":1}}"#),
            Incoming::Request {
                id: json!("a"),
                method: "x".into(),
                params: json!({"k": 1}),
            }
        );
        assert_eq!(
            parse_line(r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#),
            Incoming::Notification {
                method: "notifications/initialized".into()
            }
        );
        assert_eq!(
            parse_line(r#"{"jsonrpc":"2.0","id":4,"result":{}}"#),
            Incoming::Response
        );
    }

    fn error_of(line: &str) -> (Value, i64) {
        match parse_line(line) {
            Incoming::Invalid { id, error } => (id, error.code),
            other => panic!("expected an invalid message, got {other:?}"),
        }
    }

    #[test]
    fn malformed_messages_are_answered_with_errors() {
        assert_eq!(error_of("{not json"), (Value::Null, PARSE_ERROR));
        assert_eq!(
            error_of(r#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#),
            (Value::Null, INVALID_REQUEST)
        );
        assert_eq!(
            error_of(r#"{"jsonrpc":"1.0","id":7,"method":"ping"}"#),
            (json!(7), INVALID_REQUEST)
        );
        assert_eq!(
            error_of(r#"{"jsonrpc":"2.0","id":null,"method":"ping"}"#),
            (Value::Null, INVALID_REQUEST)
        );
        assert_eq!(
            error_of(r#"{"jsonrpc":"2.0","id":2,"method":5}"#),
            (json!(2), INVALID_REQUEST)
        );
        assert_eq!(
            error_of(r#"{"jsonrpc":"2.0","id":3}"#),
            (json!(3), INVALID_REQUEST)
        );
    }

    #[test]
    fn responses_carry_the_request_id() {
        assert_eq!(
            success(&json!(9), json!({})),
            json!({"jsonrpc": "2.0", "id": 9, "result": {}})
        );
        assert_eq!(
            failure(&json!("x"), &RpcError::new(METHOD_NOT_FOUND, "nope")),
            json!({"jsonrpc": "2.0", "id": "x", "error": {"code": -32601, "message": "nope"}})
        );
    }
}
