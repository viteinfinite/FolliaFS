//! Request and response types, mirroring the server's JSON
//! (worker/src/ops/*.ts).

use follia_core::{FolderPrecondition, Op, ReadPrecondition, Rebased};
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
    /// The head seq when the files were read: subscribing with this as
    /// `since_seq` misses no later change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head_seq: Option<u64>,
    /// Present for a snapshot read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_seq: Option<u64>,
}

/// One file of a read. On a current read, `lease` says who is editing
/// the path, if anyone (an advisory lease).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ReadFile {
    /// The whole content.
    Live {
        path: String,
        version: u64,
        content_hash: String,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease: Option<LeaseHolder>,
    },
    /// The change since `base_version` (from `since_version`), as a unified diff.
    Delta {
        path: String,
        version: u64,
        content_hash: String,
        base_version: u64,
        diff: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease: Option<LeaseHolder>,
    },
    /// Unchanged (from `if_hash` or `since_version`): no content.
    NotModified {
        path: String,
        status: NotModified,
        version: u64,
        content_hash: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease: Option<LeaseHolder>,
    },
    Missing {
        path: String,
        status: NotFound,
        /// The tombstone's version when the path was deleted.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        version: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        lease: Option<LeaseHolder>,
    },
}

/// Who holds the lease on a file, and until when (ms since the Unix epoch).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseHolder {
    pub holder: String,
    pub expires_at: u64,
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

    /// The live lease on the path, if a current read reported one.
    pub fn lease(&self) -> Option<&LeaseHolder> {
        match self {
            ReadFile::Live { lease, .. }
            | ReadFile::Delta { lease, .. }
            | ReadFile::NotModified { lease, .. }
            | ReadFile::Missing { lease, .. } => lease.as_ref(),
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
    /// Present on a revert: the seq of the commit it undid.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reverts_seq: Option<u64>,
    /// True when this is the stored result of an earlier commit with the
    /// same idempotency key: nothing was committed this time.
    #[serde(default, skip_serializing_if = "is_false")]
    pub replayed: bool,
    /// The edits applied with `rebase: true` over the caller's own commits
    /// (contract point 7). The model has not seen the result of those files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rebased: Vec<Rebased>,
    /// The edits merged into a live co-editing session over the humans'
    /// saves since the version the caller expected (spec "Live co-editing"
    /// point 6). Same shape as `rebased`, and the same consequence: the
    /// model has not seen the result of those files.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub live_merged: Vec<Rebased>,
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

/// A `log` request: the audit log, newest first. `path` and `prefix` are
/// exclusive; without either, every commit is listed.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LogRequest {
    /// Only commits that changed this path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    /// Only commits that changed a path under this prefix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
    /// Only commits with a lower seq (paging: the previous page's `next_before_seq`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before_seq: Option<u64>,
    /// At most this many commits (server default 50, at most 500).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<u64>,
}

/// The result of `log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogResult {
    /// Newest first.
    pub commits: Vec<LogCommit>,
    /// The `before_seq` of the next page; None on the last page.
    pub next_before_seq: Option<u64>,
    /// Commits below this seq are not listed: their history may be gone.
    pub history_floor_seq: u64,
    pub head_seq: u64,
    pub epoch: u64,
    /// The normalized filter, when one was given.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix: Option<String>,
}

/// One commit of the log.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogCommit {
    pub seq: u64,
    pub author: String,
    /// The author's kind: `agent`, `human` or `system`.
    pub kind: String,
    pub message: String,
    /// Milliseconds since the Unix epoch.
    pub created_at: u64,
    /// The seq this commit reverted; None unless it was made by `revert`.
    pub reverts_seq: Option<u64>,
    /// True for the save of a live co-editing session (always kind `human`).
    #[serde(default, skip_serializing_if = "is_false")]
    pub live_session: bool,
    /// On a session save several tokens contributed to: the identities
    /// after `author`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub co_authors: Vec<String>,
    /// The files it changed (those matching the filter), in path order.
    pub files: Vec<LogFile>,
    /// True when more files matched than are listed.
    #[serde(default, skip_serializing_if = "is_false")]
    pub files_truncated: bool,
}

/// A version of a file produced by a commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LogFile {
    pub path: String,
    pub version: u64,
    pub deleted: bool,
}

/// A `blame` request: the live file, or the file as of `at_seq`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameRequest {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at_seq: Option<u64>,
}

/// The result of `blame`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameResult {
    pub path: String,
    pub version: u64,
    pub at_seq: u64,
    pub lines: Vec<BlamedLine>,
    /// True when history was cut short: lines older than the oldest walked
    /// version are attributed to it.
    pub truncated: bool,
    pub history_floor_seq: u64,
    pub epoch: u64,
}

/// One line of a blame, with the commit that introduced it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlamedLine {
    pub seq: u64,
    /// None only when that commit's row is no longer kept.
    pub author: Option<String>,
    pub created_at: Option<u64>,
    /// The line without its line ending.
    pub line: String,
}

/// A `revert` request: a new commit undoing commit `seq` (all its paths, or
/// only `paths`). Like a commit, it carries its own idempotency key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RevertRequest {
    pub seq: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub paths: Option<Vec<String>>,
    /// None: the server's default, `Revert #<seq>`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub idempotency_key: String,
}

impl RevertRequest {
    /// A revert of every path commit `seq` changed, with a fresh idempotency key.
    pub fn new(seq: u64) -> RevertRequest {
        RevertRequest {
            seq,
            paths: None,
            message: None,
            idempotency_key: uuid::Uuid::new_v4().to_string(),
        }
    }
}

/// A `token_create` request (worker/src/tokens/ops.ts).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenCreateRequest {
    /// The identity recorded on every commit made with the token.
    pub name: String,
    /// `agent`, `human` or `backend`.
    pub kind: String,
    /// `read` or `write`.
    pub access: String,
    /// Path globs the token covers (`**` for every path).
    pub paths: Vec<String>,
    pub admin: bool,
    /// Lifetime in seconds, from 60 to one year.
    pub expires_in: u64,
}

/// A token as listed: everything but its secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Token {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub access: String,
    pub paths: Vec<String>,
    pub admin: bool,
    pub created_by: String,
    /// Milliseconds since the Unix epoch.
    pub created_at: u64,
    pub expires_at: u64,
    pub revoked_at: Option<u64>,
    /// `active`, `expired` or `revoked` (in `token_list` only).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
}

/// A new token with its secret, returned once by `token_create`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IssuedToken {
    /// The secret: what goes in `FOLLIA_TOKEN`.
    pub token: String,
    #[serde(flatten)]
    pub info: Token,
}

/// The result of `token_list`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TokenList {
    pub tokens: Vec<Token>,
}

/// The result of `token_revoke`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevokedToken {
    pub id: String,
    pub revoked_at: u64,
}

/// A `lease` request: advisory editing intent on one path.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LeaseRequest {
    pub path: String,
    /// Seconds until it expires unless renewed (default 300, at most 3600).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl_seconds: Option<u64>,
    /// Release the lease when this connection closes.
    #[serde(default, skip_serializing_if = "is_false")]
    pub bind_to_connection: bool,
}

/// The reply to `lease`. `granted: false` (someone else holds it) is not an
/// error: `holder` and `expires_at` then describe their lease.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseResult {
    pub granted: bool,
    pub path: String,
    pub holder: String,
    pub expires_at: u64,
    /// Present when granted: whether the lease ends with the connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bound: Option<bool>,
}

/// The reply to `release`: false when the path had no live lease.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseResult {
    pub path: String,
    pub released: bool,
}

/// A live lease, as `leases` lists it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lease {
    pub path: String,
    pub holder: String,
    pub expires_at: u64,
}

/// The reply to `leases { prefix }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeasesResult {
    pub prefix: String,
    pub leases: Vec<Lease>,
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
                content_hash: "h5".into(),
                lease: None,
            }
        );
        assert_eq!(
            result.files[4],
            ReadFile::Delta {
                path: "e".into(),
                version: 7,
                content_hash: "h7".into(),
                base_version: 6,
                diff: "@@".into(),
                lease: None,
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
        assert_eq!(fresh.reverts_seq, None);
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

    #[test]
    fn log_request_serializes_only_given_fields() {
        let request = LogRequest {
            prefix: Some("talks".into()),
            limit: Some(10),
            ..LogRequest::default()
        };
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({"prefix": "talks", "limit": 10})
        );
    }

    #[test]
    fn log_result_parses() {
        let result: LogResult = serde_json::from_value(json!({
            "commits": [{"seq": 3, "author": "a", "kind": "agent", "message": "Revert #2",
                "created_at": 1700000000000u64, "reverts_seq": 2, "files": [{"path": "a.md", "version": 3, "deleted": false}]}],
            "next_before_seq": null, "history_floor_seq": 0, "head_seq": 3, "epoch": 1, "path": "a.md"
        }))
        .unwrap();
        assert_eq!(result.commits[0].files[0].version, 3);
        assert_eq!(result.commits[0].reverts_seq, Some(2));
        assert!(!result.commits[0].files_truncated);
        assert!(!result.commits[0].live_session);
        assert!(result.commits[0].co_authors.is_empty());
        assert_eq!(result.next_before_seq, None);
        assert_eq!(result.path.as_deref(), Some("a.md"));
    }

    #[test]
    fn log_shows_live_session_saves() {
        let commit: LogCommit = serde_json::from_value(json!({
            "seq": 9, "author": "alice-ui", "kind": "human", "message": "Live co-editing",
            "created_at": 1u64, "reverts_seq": null, "live_session": true, "co_authors": ["admin"],
            "files": []
        }))
        .unwrap();
        assert!(commit.live_session);
        assert_eq!(commit.co_authors, vec!["admin".to_string()]);
        let shown = serde_json::to_value(&commit).unwrap();
        assert_eq!(shown["live_session"], true);
        assert_eq!(shown["co_authors"], json!(["admin"]));
    }

    #[test]
    fn revert_request_serializes() {
        let mut request = RevertRequest::new(4);
        assert_eq!(
            serde_json::to_value(&request).unwrap(),
            json!({"seq": 4, "idempotency_key": request.idempotency_key})
        );
        request.paths = Some(vec!["a.md".into()]);
        request.message = Some("undo".into());
        let value = serde_json::to_value(&request).unwrap();
        assert_eq!(value["paths"], json!(["a.md"]));
        assert_eq!(value["message"], "undo");
        assert_ne!(
            RevertRequest::new(4).idempotency_key,
            request.idempotency_key
        );
    }

    #[test]
    fn issued_tokens_keep_their_secret_beside_the_listed_fields() {
        let issued: IssuedToken = serde_json::from_value(json!({
            "token": "fol_x", "id": "tok_1", "name": "bot", "kind": "agent", "access": "write",
            "paths": ["**"], "admin": false, "created_by": "admin", "created_at": 1,
            "expires_at": 2, "revoked_at": null
        }))
        .unwrap();
        assert_eq!(issued.token, "fol_x");
        assert_eq!(issued.info.name, "bot");
        assert_eq!(issued.info.status, None);
        let value = serde_json::to_value(&issued).unwrap();
        assert_eq!(value["token"], "fol_x");
        assert_eq!(value["id"], "tok_1");
    }

    #[test]
    fn read_files_carry_their_lease() {
        let result: ReadResult = serde_json::from_value(json!({"epoch": 1, "files": [
            {"path": "a", "version": 2, "content_hash": "h", "content": "x",
             "lease": {"holder": "bot", "expires_at": 9}},
            {"path": "b", "status": "not_found", "lease": {"holder": "bot", "expires_at": 9}},
            {"path": "c", "version": 1, "content_hash": "h", "content": "y"}
        ]}))
        .unwrap();
        let holder = LeaseHolder {
            holder: "bot".into(),
            expires_at: 9,
        };
        assert_eq!(result.files[0].lease(), Some(&holder));
        assert_eq!(result.files[1].lease(), Some(&holder));
        assert_eq!(result.files[2].lease(), None);
        let printed = serde_json::to_value(&result.files[0]).unwrap();
        assert_eq!(printed["lease"]["holder"], "bot");
        assert!(serde_json::to_value(&result.files[2])
            .unwrap()
            .get("lease")
            .is_none());
    }

    #[test]
    fn commit_result_lists_rebased_edits() {
        let result: CommitResult = serde_json::from_value(json!({
            "seq": 9, "epoch": 1, "files": [],
            "rebased": [{"path": "a.md", "from_version": 1, "to_version": 3, "over": [7, 8]}]
        }))
        .unwrap();
        assert_eq!(result.rebased[0].over, [7, 8]);
        let plain: CommitResult =
            serde_json::from_value(json!({"seq": 9, "epoch": 1, "files": []})).unwrap();
        assert!(plain.rebased.is_empty());
        assert!(serde_json::to_value(&plain)
            .unwrap()
            .get("rebased")
            .is_none());
    }

    #[test]
    fn commit_result_lists_edits_merged_into_a_live_session() {
        let result: CommitResult = serde_json::from_value(json!({
            "seq": 12, "epoch": 1, "files": [],
            "live_merged": [{"path": "a.md", "from_version": 4, "to_version": 6, "over": [10, 11]}]
        }))
        .unwrap();
        assert_eq!(result.live_merged[0].to_version, 6);
        assert!(result.rebased.is_empty());
        let plain: CommitResult =
            serde_json::from_value(json!({"seq": 9, "epoch": 1, "files": []})).unwrap();
        assert!(serde_json::to_value(&plain)
            .unwrap()
            .get("live_merged")
            .is_none());
    }
}
