//! Errors returned by the client.

use serde_json::Value;

/// The `status` of a server error, parsed from its JSON body.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ErrorStatus {
    Conflict,
    Invalid,
    NotFound,
    Forbidden,
    TooLarge,
    MatchCount,
    Internal,
    /// A status this client does not know yet, kept verbatim.
    Other(String),
}

impl ErrorStatus {
    pub fn parse(status: &str) -> ErrorStatus {
        match status {
            "conflict" => ErrorStatus::Conflict,
            "invalid" => ErrorStatus::Invalid,
            "not_found" => ErrorStatus::NotFound,
            "forbidden" => ErrorStatus::Forbidden,
            "too_large" => ErrorStatus::TooLarge,
            "match_count" => ErrorStatus::MatchCount,
            "internal" => ErrorStatus::Internal,
            other => ErrorStatus::Other(other.to_string()),
        }
    }
}

/// A structured error from the server, with its full JSON body (for a
/// conflict: the diff, the current version and the commits since).
#[derive(Debug, Clone, PartialEq)]
pub struct ServerError {
    pub status: ErrorStatus,
    pub body: Value,
}

impl ServerError {
    /// Wraps an error body; a body without a string `status` gets `Other("")`.
    pub fn from_body(body: Value) -> ServerError {
        let status = body
            .get("status")
            .and_then(Value::as_str)
            .map(ErrorStatus::parse)
            .unwrap_or(ErrorStatus::Other(String::new()));
        ServerError { status, body }
    }
}

#[derive(Debug, thiserror::Error)]
pub enum ClientError {
    /// The server answered with an error (or refused the handshake with 401/403,
    /// reported as `forbidden`).
    #[error("server error: {}", .0.body)]
    Server(ServerError),

    /// The connection could not be opened, or was lost.
    #[error("transport error: {0}")]
    Transport(String),

    /// The server sent something this client cannot understand.
    #[error("protocol error: {0}")]
    Protocol(String),
}
