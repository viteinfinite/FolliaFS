//! Request and response types, mirroring the server's JSON
//! (worker/src/ops/*.ts).

use follia_core::{FolderPrecondition, Op, ReadPrecondition};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A `read` request: paths with optional conditions, or a snapshot.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ReadRequest {
    pub paths: Vec<ReadPath>,
    /// Read every file as of this commit (contract point 8). Cannot be
    /// combined with `if_hash` or `since_version`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_seq: Option<u64>,
    /// The epoch the request was made in: a snapshot from another epoch is
    /// `snapshot_expired`, any other request `epoch_changed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
}

impl ReadRequest {
    /// The current content of each path, with no conditions.
    pub fn paths<I, S>(paths: I) -> ReadRequest
    where
        I: IntoIterator<Item = S>,
        S: Into<String>,
    {
        ReadRequest {
            paths: paths.into_iter().map(ReadPath::new).collect(),
            ..ReadRequest::default()
        }
    }
}

/// One path of a `read`, with its conditions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadPath {
    pub path: String,
    /// `not_modified` (no content) when the current content has this hash.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_hash: Option<String>,
    /// A diff from this version when it is small, `not_modified` when the
    /// file is still at this version.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_version: Option<u64>,
}

impl ReadPath {
    pub fn new(path: impl Into<String>) -> ReadPath {
        ReadPath {
            path: path.into(),
            if_hash: None,
            since_version: None,
        }
    }
}

/// The result of `read`, in request order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadResult {
    pub files: Vec<ReadFile>,
    pub epoch: u64,
    /// Present for a snapshot read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_seq: Option<u64>,
}

/// One file of a read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadFile {
    /// The whole content.
    Live {
        path: String,
        version: u64,
        content_hash: String,
        content: String,
    },
    /// The change since `base_version` (from `since_version`), as a unified diff.
    Delta {
        path: String,
        version: u64,
        content_hash: String,
        base_version: u64,
        diff: String,
    },
    /// Unchanged (from `if_hash` or `since_version`): no content.
    NotModified {
        path: String,
        status: NotModified,
        version: u64,
        content_hash: String,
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
            ReadFile::Live { path, .. }
            | ReadFile::Delta { path, .. }
            | ReadFile::NotModified { path, .. }
            | ReadFile::Missing { path, .. } => path,
        }
    }
}

/// The `status` of a missing file in a read result: always `not_found`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotFound {
    NotFound,
}

/// The `status` of an unchanged file in a read result: always `not_modified`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NotModified {
    NotModified,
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
    pub epoch: u64,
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
/// `idempotency_key` (contract point 10): resending the same request with
/// the same key returns the original result instead of committing twice.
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
    pub epoch: u64,
    pub files: Vec<CommittedFile>,
    /// True when this is the stored result of an earlier commit with the
    /// same idempotency key: nothing was committed this time.
    #[serde(default, skip_serializing_if = "is_false")]
    pub replayed: bool,
}

fn is_false(value: &bool) -> bool {
    !value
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
    fn read_file_parses_every_shape() {
        let result: ReadResult = serde_json::from_value(json!({"epoch": 1, "files": [
            {"path": "a", "version": 2, "content_hash": "h", "content": "x"},
            {"path": "b", "status": "not_found"},
            {"path": "c", "status": "not_found", "version": 4},
            {"path": "d", "status": "not_modified", "version": 5, "content_hash": "h5"},
            {"path": "e", "version": 7, "content_hash": "h7", "base_version": 6, "diff": "@@"}
        ]}))
        .unwrap();
        assert_eq!(result.epoch, 1);
        assert_eq!(result.at_seq, None);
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
        assert_eq!(
            result.files[3],
            ReadFile::NotModified {
                path: "d".into(),
                status: NotModified::NotModified,
                version: 5,
                content_hash: "h5".into()
            }
        );
        assert_eq!(
            result.files[4],
            ReadFile::Delta {
                path: "e".into(),
                version: 7,
                content_hash: "h7".into(),
                base_version: 6,
                diff: "@@".into()
            }
        );
        assert_eq!(result.files[2].path(), "c");
        assert_eq!(result.files[4].path(), "e");
    }

    #[test]
    fn snapshot_read_result_has_at_seq() {
        let result: ReadResult =
            serde_json::from_value(json!({"epoch": 2, "at_seq": 9, "files": []})).unwrap();
        assert_eq!(result.at_seq, Some(9));
    }

    #[test]
    fn read_request_serializes_only_given_conditions() {
        let mut request = ReadRequest::paths(["a.md", "b.md"]);
        request.paths[1].if_hash = Some("h".into());
        request.paths[1].since_version = Some(3);
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({"paths": [{"path": "a.md"}, {"path": "b.md", "if_hash": "h", "since_version": 3}]})
        );
        let snapshot = ReadRequest {
            at_seq: Some(4),
            epoch: Some(1),
            ..ReadRequest::paths(["a.md"])
        };
        assert_eq!(
            serde_json::to_value(&snapshot).unwrap(),
            json!({"paths": [{"path": "a.md"}], "at_seq": 4, "epoch": 1})
        );
    }

    #[test]
    fn commit_result_replayed_flag() {
        let fresh: CommitResult =
            serde_json::from_value(json!({"seq": 3, "epoch": 1, "files": []})).unwrap();
        assert!(!fresh.replayed);
        assert_eq!(
            serde_json::to_value(&fresh).unwrap(),
            json!({"seq": 3, "epoch": 1, "files": []})
        );
        let replayed: CommitResult =
            serde_json::from_value(json!({"seq": 3, "epoch": 1, "files": [], "replayed": true}))
                .unwrap();
        assert!(replayed.replayed);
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
