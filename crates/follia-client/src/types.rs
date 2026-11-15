//! Request and response types, mirroring the server's JSON
//! (worker/src/ops/*.ts).

use follia_core::{FolderPrecondition, Op, ReadPrecondition};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// The result of `read { paths }`, in request order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadResult {
    pub files: Vec<ReadFile>,
}

/// One file of a read: live content, or `not_found`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadFile {
    Live {
        path: String,
        version: u64,
        content_hash: String,
        content: String,
    },
    Missing {
        path: String,
        status: NotFound,
        /// The tombstone's version when the path was deleted.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<u64>,
    },
}

impl ReadFile {
    pub fn path(&self) -> &str {
        match self {
            ReadFile::Live { path, .. } | ReadFile::Missing { path, .. } => path,
        }
    }
}

/// The `status` of a missing file in a read result: always `not_found`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotFound {
    NotFound,
}

/// The result of `list { prefix }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListResult {
    pub prefix: String,
    /// Live files only, in path order.
    pub entries: Vec<ListEntry>,
    pub membership_seq: u64,
    pub content_seq: u64,
    pub head_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListEntry {
    pub path: String,
    pub version: u64,
    pub size: u64,
    pub content_hash: String,
}

/// One sub-request of a `batch`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum BatchRequest {
    Read { paths: Vec<String> },
    List { prefix: String },
}

/// The result of `batch { requests }`, in request order.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BatchResult {
    pub results: Vec<BatchItem>,
}

/// Each sub-request succeeds or fails on its own.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BatchItem {
    Ok { result: BatchOutput },
    Err { error: Value },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum BatchOutput {
    Read(ReadResult),
    List(ListResult),
}

/// A `commit` request. Each request carries its own random
/// `idempotency_key` (contract point 10; the server ignores it until CP5).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct CommitRequest {
    pub ops: Vec<Op>,
    pub reads: Vec<ReadPrecondition>,
    pub folders: Vec<FolderPrecondition>,
    pub message: String,
    pub idempotency_key: String,
}

impl CommitRequest {
    /// A commit of `ops` with an empty read set and a fresh idempotency key.
    pub fn new(ops: Vec<Op>, message: impl Into<String>) -> CommitRequest {
        CommitRequest {
            ops,
            reads: Vec::new(),
            folders: Vec::new(),
            message: message.into(),
            idempotency_key: uuid::Uuid::new_v4().to_string(),
        }
    }
}

/// The result of a successful commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommitResult {
    pub seq: u64,
    pub files: Vec<CommittedFile>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CommittedFile {
    pub path: String,
    pub version: u64,
    pub deleted: bool,
    /// None for a tombstone.
    pub content_hash: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn read_file_parses_both_shapes() {
        let result: ReadResult = serde_json::from_value(json!({"files": [
            {"path": "a", "version": 2, "content_hash": "h", "content": "x"},
            {"path": "b", "status": "not_found"},
            {"path": "c", "status": "not_found", "version": 4}
        ]}))
        .unwrap();
        assert!(matches!(result.files[0], ReadFile::Live { version: 2, .. }));
        assert!(matches!(
            result.files[1],
            ReadFile::Missing { version: None, .. }
        ));
        assert!(matches!(
            result.files[2],
            ReadFile::Missing {
                version: Some(4),
                ..
            }
        ));
        assert_eq!(result.files[2].path(), "c");
    }

    #[test]
    fn commit_request_keys_are_unique() {
        let first = CommitRequest::new(Vec::new(), "m");
        let second = CommitRequest::new(Vec::new(), "m");
        assert_ne!(first.idempotency_key, second.idempotency_key);
    }

    #[test]
    fn batch_request_serializes_with_op() {
        let request = BatchRequest::List {
            prefix: "a/".into(),
        };
        assert_eq!(
            serde_json::to_value(request).unwrap(),
            json!({"op": "list", "prefix": "a/"})
        );
    }
}
