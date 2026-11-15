//! Structured errors returned by every Follia operation.
//!
//! The codes match the spec's "Operations and protocol" section: `conflict`,
//! `invalid`, `not_found`, `forbidden`, `too_large`, `match_count`.

use serde::Serialize;

use crate::model::Expect;
use crate::validation::SchemaError;

/// The state of a file at the moment a precondition was checked.
///
/// Part of the conflict response (contract point 6). `content_hash` is `None`
/// for missing files and tombstones.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct CurrentState {
    pub version: Option<u64>,
    pub deleted: bool,
    pub content_hash: Option<String>,
}

/// Which folder sequence a folder precondition was checked against (contract point 3).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FolderSeqKind {
    /// Fails only when a file was added, deleted or moved under the prefix.
    Membership,
    /// Fails on any change under the prefix.
    Content,
}

/// What a conflict was about. Serialized with a `scope` field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
pub enum ConflictInfo {
    /// A file was not at the version the caller expected (contract points 2–4).
    File {
        path: String,
        expected: Expect,
        current: CurrentState,
        /// Why an `edit` with `rebase: true` was not rebased (contract
        /// point 7); absent for every other conflict.
        #[serde(skip_serializing_if = "Option::is_none")]
        rebase_refused: Option<String>,
    },
    /// A folder changed since the caller listed it (contract point 3).
    Folder {
        prefix: String,
        kind: FolderSeqKind,
        expected_seq: u64,
        current_seq: u64,
    },
    /// A JSON Patch `test` operation did not match.
    PatchTest { path: String, pointer: String },
    /// Creating `path` would make a path both a live file and a folder:
    /// `existing` is a live file at an ancestor of `path`, or under `path/`.
    PathCollision { path: String, existing: String },
}

/// Every error Follia's core can return.
///
/// Serializes as `{"status": "<code>", ...fields}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, thiserror::Error)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum FolliaError {
    #[error("conflict: {0:?}")]
    Conflict(ConflictInfo),

    #[error("invalid: {message}")]
    Invalid {
        message: String,
        details: Vec<String>,
    },

    /// A commit's files do not match their JSON Schemas (contract point 9).
    /// Serialized as `invalid`, with the errors listed in `errors`.
    #[error("invalid: {message}")]
    #[serde(rename = "invalid")]
    SchemaInvalid {
        message: String,
        details: Vec<String>,
        errors: Vec<SchemaError>,
    },

    #[error("not found: {path}")]
    NotFound { path: String },

    #[error("forbidden: {message}")]
    Forbidden { message: String },

    #[error("too large: {message}")]
    TooLarge { message: String },

    #[error("match count for {path}: expected {expected:?}, found {found}")]
    MatchCount {
        path: String,
        expected: Option<usize>,
        found: usize,
    },
}

impl FolliaError {
    /// The spec's string code for this error.
    pub fn code(&self) -> &'static str {
        match self {
            FolliaError::Conflict(_) => "conflict",
            FolliaError::Invalid { .. } | FolliaError::SchemaInvalid { .. } => "invalid",
            FolliaError::NotFound { .. } => "not_found",
            FolliaError::Forbidden { .. } => "forbidden",
            FolliaError::TooLarge { .. } => "too_large",
            FolliaError::MatchCount { .. } => "match_count",
        }
    }

    /// Shorthand for an `Invalid` error without details.
    pub fn invalid(message: impl Into<String>) -> Self {
        FolliaError::Invalid {
            message: message.into(),
            details: Vec::new(),
        }
    }

    /// Shorthand for a `Forbidden` error.
    pub fn forbidden(message: impl Into<String>) -> Self {
        FolliaError::Forbidden {
            message: message.into(),
        }
    }

    /// Shorthand for a `TooLarge` error.
    pub fn too_large(message: impl Into<String>) -> Self {
        FolliaError::TooLarge {
            message: message.into(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codes_match_spec() {
        assert_eq!(FolliaError::invalid("x").code(), "invalid");
        assert_eq!(FolliaError::forbidden("x").code(), "forbidden");
        assert_eq!(FolliaError::too_large("x").code(), "too_large");
        let not_found = FolliaError::NotFound { path: "a".into() };
        assert_eq!(not_found.code(), "not_found");
        let count = FolliaError::MatchCount {
            path: "a".into(),
            expected: Some(1),
            found: 0,
        };
        assert_eq!(count.code(), "match_count");
    }

    #[test]
    fn status_field_carries_the_code() {
        let err = FolliaError::Conflict(ConflictInfo::Folder {
            prefix: "talks/".into(),
            kind: FolderSeqKind::Membership,
            expected_seq: 3,
            current_seq: 4,
        });
        let value = serde_json::to_value(&err).unwrap();
        assert_eq!(
            value,
            json!({
                "status": "conflict",
                "scope": "folder",
                "prefix": "talks/",
                "kind": "membership",
                "expected_seq": 3,
                "current_seq": 4
            })
        );
        assert_eq!(value["status"], err.code());
    }

    #[test]
    fn schema_errors_serialize_as_invalid() {
        let err = FolliaError::SchemaInvalid {
            message: "m".into(),
            details: vec![],
            errors: vec![SchemaError {
                path: "data/p.json".into(),
                schema: ".follia/s.json".into(),
                instance_path: "/a".into(),
                message: "bad".into(),
            }],
        };
        assert_eq!(err.code(), "invalid");
        assert_eq!(
            serde_json::to_value(&err).unwrap(),
            json!({
                "status": "invalid",
                "message": "m",
                "details": [],
                "errors": [{"path": "data/p.json", "schema": ".follia/s.json", "instance_path": "/a", "message": "bad"}]
            })
        );
    }

    #[test]
    fn invalid_serializes_message_and_details() {
        let value = serde_json::to_value(FolliaError::invalid("bad")).unwrap();
        assert_eq!(
            value,
            json!({"status": "invalid", "message": "bad", "details": []})
        );
    }
}
