//! Errors of the CLI, their exit codes, and how they are reported: one
//! JSON document on stdout (the server's error body when there is one) and
//! a one-line human hint on stderr.

use follia_client::{ClientError, ErrorStatus};
use follia_core::FolliaError;
use serde_json::{json, Value};

pub const EXIT_OK: u8 = 0;
pub const EXIT_OTHER: u8 = 1;
pub const EXIT_USAGE: u8 = 2;
pub const EXIT_CONFLICT: u8 = 3;
pub const EXIT_INVALID: u8 = 4;
pub const EXIT_FORBIDDEN: u8 = 5;

/// Shown at the end of `follia --help`.
pub const EXIT_CODES_HELP: &str = "\
Exit codes:
  0  ok
  1  transport, protocol, internal or session-file error
  2  usage error (bad flags, missing FOLLIA_TOKEN or FOLLIA_NS)
  3  conflict: something changed since this session read it; read again and retry.
     Also epoch_changed: the namespace was restored; the session was reset, read again.
     `watch`: resync or epoch_changed; read again, then watch from the new head.
     `push`: a file changed on the server since you pulled (nothing committed);
     `pull`: a file changed both locally and on the server (yours is kept)
  4  rejected as written: invalid, match_count, too_large, not_found,
     snapshot_expired (--at-seq or a revert below the history kept),
     or no known version to base a write on (read the file first);
     `push` of a file that is not UTF-8 text
  5  forbidden: the token cannot do this

Every command prints one JSON document on stdout, errors included.";

#[derive(Debug)]
pub enum CliError {
    /// From the connection or the server.
    Client(ClientError),
    /// Refused locally before anything was sent, with an optional hint.
    /// Boxed: a conflict is large, and every `Result` here carries this type.
    Rejected {
        error: Box<FolliaError>,
        hint: Option<String>,
    },
    /// The session state file could not be read, parsed or written.
    Session(String),
    /// Reading stdin or writing stdout failed.
    Io(String),
    /// Bad configuration or flags.
    Usage(String),
    /// The command already printed what happened on stdout (`follia watch`
    /// prints its last event as a JSON line); exit with this code and hint.
    Reported { exit_code: u8, hint: String },
}

impl CliError {
    /// A local `invalid` rejection.
    pub fn invalid(message: impl Into<String>) -> CliError {
        CliError::rejected(FolliaError::invalid(message), None)
    }

    /// A local rejection with an optional hint.
    pub fn rejected(error: FolliaError, hint: Option<String>) -> CliError {
        CliError::Rejected {
            error: Box::new(error),
            hint,
        }
    }

    pub fn exit_code(&self) -> u8 {
        match self {
            CliError::Client(ClientError::Server(error)) => exit_code_for_status(&error.status),
            CliError::Client(_) | CliError::Session(_) | CliError::Io(_) => EXIT_OTHER,
            CliError::Rejected { error, .. } => {
                exit_code_for_status(&ErrorStatus::parse(error.code()))
            }
            CliError::Usage(_) => EXIT_USAGE,
            CliError::Reported { exit_code, .. } => *exit_code,
        }
    }

    /// The JSON document printed on stdout.
    pub fn to_json(&self) -> Value {
        match self {
            CliError::Client(ClientError::Server(error)) => error.body.clone(),
            CliError::Client(ClientError::Transport(message)) => {
                json!({ "status": "transport", "message": message })
            }
            CliError::Client(ClientError::Protocol(message)) => {
                json!({ "status": "protocol", "message": message })
            }
            CliError::Rejected { error, .. } => {
                serde_json::to_value(&**error).unwrap_or_else(|_| json!({ "status": error.code() }))
            }
            CliError::Session(message) => json!({ "status": "session", "message": message }),
            CliError::Io(message) => json!({ "status": "io", "message": message }),
            CliError::Usage(message) => json!({ "status": "usage", "message": message }),
            CliError::Reported { .. } => Value::Null,
        }
    }

    /// The line printed on stderr for people and models reading the output.
    pub fn hint(&self) -> String {
        match self {
            CliError::Client(ClientError::Server(error)) => server_hint(&error.status, &error.body),
            CliError::Client(ClientError::Transport(message)) => {
                format!("follia: cannot talk to the server ({message}); check FOLLIA_URL and that the server is running")
            }
            CliError::Client(ClientError::Protocol(message)) => {
                format!("follia: unexpected reply from the server: {message}")
            }
            CliError::Rejected { error, hint } => match hint {
                Some(hint) => format!("follia: {hint}"),
                None => format!("follia: {error}"),
            },
            CliError::Session(message) => format!("follia: session file: {message}"),
            CliError::Io(message) => format!("follia: {message}"),
            CliError::Usage(message) => format!("follia: {message}"),
            CliError::Reported { hint, .. } => hint.clone(),
        }
    }

    /// True when the command printed its own output already.
    pub fn is_reported(&self) -> bool {
        matches!(self, CliError::Reported { .. })
    }
}

impl CliError {
    /// The server's status, for errors that come from the server.
    pub fn server_status(&self) -> Option<&ErrorStatus> {
        match self {
            CliError::Client(ClientError::Server(error)) => Some(&error.status),
            _ => None,
        }
    }

    /// True for `epoch_changed`: the namespace was restored.
    pub fn is_epoch_changed(&self) -> bool {
        self.server_status() == Some(&ErrorStatus::EpochChanged)
    }
}

impl From<ClientError> for CliError {
    fn from(error: ClientError) -> CliError {
        CliError::Client(error)
    }
}

/// The spec's exit codes: 3 conflict (and epoch_changed: read again), 4 for
/// any request rejected as written, 5 forbidden, 1 for everything else.
pub fn exit_code_for_status(status: &ErrorStatus) -> u8 {
    match status {
        ErrorStatus::Conflict | ErrorStatus::EpochChanged => EXIT_CONFLICT,
        ErrorStatus::Invalid
        | ErrorStatus::MatchCount
        | ErrorStatus::TooLarge
        | ErrorStatus::NotFound
        | ErrorStatus::SnapshotExpired => EXIT_INVALID,
        ErrorStatus::Forbidden => EXIT_FORBIDDEN,
        ErrorStatus::Internal | ErrorStatus::Other(_) => EXIT_OTHER,
    }
}

fn server_hint(status: &ErrorStatus, body: &Value) -> String {
    match status {
        ErrorStatus::Conflict => {
            if let Some(prefix) = body.get("prefix").and_then(Value::as_str) {
                format!("follia: conflict: {prefix} changed since you listed it; run `follia list {prefix}` and retry")
            } else if let Some(path) = body.get("path").and_then(Value::as_str) {
                format!("follia: conflict: {path} changed since you read it (see `diff` on stdout); run `follia read {path}` and retry")
            } else {
                "follia: conflict: read the files again and retry".to_string()
            }
        }
        ErrorStatus::Forbidden => {
            "follia: forbidden: this token cannot do that here (check FOLLIA_TOKEN and FOLLIA_NS)"
                .to_string()
        }
        ErrorStatus::MatchCount => {
            "follia: the pattern matched a different number of times than expected; nothing was written".to_string()
        }
        ErrorStatus::EpochChanged => {
            "follia: epoch_changed: namespace was restored; read again (this session's versions were reset)".to_string()
        }
        ErrorStatus::SnapshotExpired => {
            let message = body.get("message").and_then(Value::as_str).unwrap_or("");
            format!("follia: snapshot_expired: {message}; that history is no longer kept")
        }
        _ => {
            let message = body.get("message").and_then(Value::as_str).unwrap_or("");
            format!(
                "follia: {}: {message}",
                body.get("status").and_then(Value::as_str).unwrap_or("error")
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use follia_client::ServerError;

    fn server(status: &str) -> CliError {
        CliError::Client(ClientError::Server(ServerError::from_body(
            json!({ "status": status }),
        )))
    }

    #[test]
    fn server_statuses_map_to_spec_exit_codes() {
        assert_eq!(server("conflict").exit_code(), 3);
        assert_eq!(server("invalid").exit_code(), 4);
        assert_eq!(server("match_count").exit_code(), 4);
        assert_eq!(server("too_large").exit_code(), 4);
        assert_eq!(server("not_found").exit_code(), 4);
        assert_eq!(server("forbidden").exit_code(), 5);
        assert_eq!(server("epoch_changed").exit_code(), 3);
        assert_eq!(server("snapshot_expired").exit_code(), 4);
        assert_eq!(server("internal").exit_code(), 1);
        assert_eq!(server("something_new").exit_code(), 1);
    }

    #[test]
    fn local_errors_map_to_exit_codes() {
        assert_eq!(CliError::invalid("x").exit_code(), 4);
        let not_found = CliError::rejected(FolliaError::NotFound { path: "a".into() }, None);
        assert_eq!(not_found.exit_code(), 4);
        assert_eq!(
            CliError::Client(ClientError::Transport("x".into())).exit_code(),
            1
        );
        assert_eq!(
            CliError::Client(ClientError::Protocol("x".into())).exit_code(),
            1
        );
        assert_eq!(CliError::Session("x".into()).exit_code(), 1);
        assert_eq!(CliError::Io("x".into()).exit_code(), 1);
        assert_eq!(CliError::Usage("x".into()).exit_code(), 2);
    }

    #[test]
    fn server_error_body_is_printed_verbatim() {
        let body = json!({ "status": "conflict", "scope": "file", "path": "a", "diff": "@@" });
        let error = CliError::Client(ClientError::Server(ServerError::from_body(body.clone())));
        assert_eq!(error.to_json(), body);
        assert!(error.hint().contains("follia read a"));
    }

    #[test]
    fn epoch_changed_is_reported_with_its_epoch() {
        let error = CliError::Client(ClientError::Server(ServerError::epoch_changed(4)));
        assert_eq!(
            error.to_json(),
            json!({ "status": "epoch_changed", "epoch": 4 })
        );
        assert!(error.is_epoch_changed());
        assert!(error.hint().contains("namespace was restored; read again"));
        assert!(!server("conflict").is_epoch_changed());
    }

    #[test]
    fn local_rejection_prints_like_a_server_error() {
        let value = CliError::invalid("bad").to_json();
        assert_eq!(value["status"], "invalid");
        assert_eq!(value["message"], "bad");
    }
}
