//! The session state file (contract point 5): the versions this agent
//! session has seen, used as the base of its writes, and the read set its
//! next commit relies on.
//!
//! ```json
//! { "url": "ws://localhost:8787", "namespace": "demo", "epoch": 1,
//!   "seen": { "talks/a.md": 3, "talks/new.md": "absent" },
//!   "read_set": { "files": { "talks/a.md": 3 },
//!                 "folders": { "talks/": { "membership_seq": 7, "content_seq": 9 } } } }
//! ```
//!
//! - `read` records each file in `seen` and in the read set at the version
//!   it returned (`not_found` is `absent`): full content, a diff (`--since`:
//!   the model saw the change) and `not_modified` (`--if-hash`, `--since`:
//!   what the model has is current) alike. A snapshot read (`--at-seq`)
//!   records nothing: it shows history, not the current state. `list` adds
//!   only the folder to the read set: a listing shows no content, so listed
//!   files are not "seen".
//! - A write's `expect` comes from `--expect`, else `--create` (absent), else
//!   `seen`. It is never fetched from the server.
//! - A commit carries the read set as `reads` and `folders` (membership),
//!   minus the paths it writes. On success, `seen` takes the new versions
//!   (deleted paths become `absent`) and the read set is cleared. A file
//!   the server rebased an edit of (`edit --rebase`, contract point 7), or
//!   merged an edit of into a live co-editing session over the humans'
//!   typing (`live_merged`), is removed from `seen` instead: the model
//!   never saw its new content, so the next write of it needs a read first. On a
//!   conflict the read set is cleared too (something in it is stale; the
//!   agent reads what it needs again) and `seen` is kept. On any other
//!   error the file is left as it was.
//! - `epoch` is the namespace epoch the versions belong to, from the
//!   server's `hello`. When the server reports another epoch (the namespace
//!   was restored), `seen` and the read set are reset: none of those
//!   versions can be trusted any more.
//!
//! The file is locked (an exclusive lock on a sibling `.lock` file) for the
//! whole command, so commands of one session run one after the other, and
//! it is replaced atomically (a temporary file in the same directory, then a
//! rename), with mode 0600.

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use follia_client::{CommitRequest, CommitResult, ListResult, ReadFile, ReadResult};
use follia_core::{
    normalize_path, normalize_prefix, Expect, FolderPrecondition, Op, ReadPrecondition, RegexExpect,
};
use fs4::FileExt;
use serde::{Deserialize, Serialize};

use crate::exit::CliError;

/// Shown on stderr by the CLI when a write has no base version.
const READ_FIRST_HINT: &str = "read the file first (or use --create / --expect)";

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SessionState {
    pub url: String,
    pub namespace: String,
    /// The namespace epoch `seen` and `read_set` belong to; None until the
    /// first connection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
    /// The version of each file as last seen by the model, by normalized path.
    #[serde(default)]
    pub seen: BTreeMap<String, Expect>,
    /// What the next commit relies on.
    #[serde(default)]
    pub read_set: ReadSet,
}

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ReadSet {
    #[serde(default)]
    pub files: BTreeMap<String, Expect>,
    /// By normalized prefix (ending in `/`, or "" for the root).
    #[serde(default)]
    pub folders: BTreeMap<String, FolderSeqs>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderSeqs {
    pub membership_seq: u64,
    pub content_seq: u64,
}

impl SessionState {
    pub fn new(url: &str, namespace: &str) -> SessionState {
        SessionState {
            url: url.to_string(),
            namespace: namespace.to_string(),
            ..SessionState::default()
        }
    }

    /// True when this state belongs to this server and namespace.
    pub fn matches(&self, url: &str, namespace: &str) -> bool {
        self.url == url && self.namespace == namespace
    }

    /// Compares the server's epoch with the one this session's versions
    /// belong to; a session without one takes the server's. False when they
    /// differ: the namespace was restored.
    pub fn epoch_matches(&mut self, epoch: u64) -> bool {
        match self.epoch {
            Some(known) => known == epoch,
            None => {
                self.epoch = Some(epoch);
                true
            }
        }
    }

    /// After an epoch change: every version this session saw or relied on
    /// belonged to the old epoch, so all of it is forgotten. The connection
    /// settings stay.
    pub fn reset_for_epoch(&mut self, epoch: Option<u64>) {
        self.epoch = epoch;
        self.seen.clear();
        self.read_set = ReadSet::default();
    }

    /// After a current (non-snapshot) `read`: every returned file is seen
    /// and in the read set, at the version the server returned.
    pub fn record_read(&mut self, result: &ReadResult) {
        for file in &result.files {
            let version = match file {
                ReadFile::Live { version, .. }
                | ReadFile::Delta { version, .. }
                | ReadFile::NotModified { version, .. } => Expect::Version(*version),
                ReadFile::Missing { .. } => Expect::Absent,
            };
            self.seen.insert(file.path().to_string(), version);
            self.read_set.files.insert(file.path().to_string(), version);
        }
    }

    /// After `list`: the folder joins the read set. Listed files are not
    /// seen, since their content was not shown.
    pub fn record_list(&mut self, result: &ListResult) {
        self.read_set.folders.insert(
            result.prefix.clone(),
            FolderSeqs {
                membership_seq: result.membership_seq,
                content_seq: result.content_seq,
            },
        );
    }

    /// After a successful commit: written paths are seen at their new
    /// version (deleted ones as `absent`), except rebased and live-merged
    /// ones, which become unseen (contract point 7: the client marks the file as unseen by the
    /// model). The read set was what this commit relied on, so it is
    /// cleared when it was attached.
    pub fn record_commit(&mut self, result: &CommitResult, read_set_attached: bool) {
        for file in &result.files {
            let version = if file.deleted {
                Expect::Absent
            } else {
                Expect::Version(file.version)
            };
            self.seen.insert(file.path.clone(), version);
        }
        for unseen in result.rebased.iter().chain(&result.live_merged) {
            self.seen.remove(&unseen.path);
        }
        if read_set_attached {
            self.read_set = ReadSet::default();
        }
    }

    /// After a commit failed with a conflict: something the read set relied
    /// on is stale, so it is cleared; the agent reads again what it needs.
    /// `seen` is kept: it still says which versions the model saw.
    pub fn record_conflict(&mut self) {
        self.read_set = ReadSet::default();
    }

    /// The base version of a single-path write: `explicit` (from `--expect`
    /// or `--create`), else the version this session saw. Never fetched.
    pub fn resolve_expect(&self, path: &str, explicit: Option<Expect>) -> Result<Expect, CliError> {
        if let Some(expect) = explicit {
            return Ok(expect);
        }
        let key = normalize_path(path).map_err(|error| CliError::rejected(error, None))?;
        match self.seen.get(&key) {
            Some(expect) => Ok(*expect),
            None => Err(CliError::rejected(
                follia_core::FolliaError::invalid(format!(
                    "no known version of {key} in this session; read the file first"
                )),
                Some(format!("{key}: {READ_FIRST_HINT}")),
            )),
        }
    }

    /// For `follia commit`: fills each missing `expect` from `seen`. A move's
    /// missing `expect_to` is `absent` (never overwrite by default); a regex
    /// with `expect: "any"` keeps it.
    pub fn fill_missing_expects(&self, ops: &mut [Op]) -> Result<(), CliError> {
        for op in ops.iter_mut() {
            match op {
                Op::Write { path, expect, .. }
                | Op::Edit { path, expect, .. }
                | Op::Patch { path, expect, .. }
                | Op::Delete { path, expect } => {
                    if expect.is_none() {
                        *expect = Some(self.resolve_expect(path, None)?);
                    }
                }
                Op::RegexReplace { path, expect, .. } => {
                    if expect.is_none() {
                        *expect = Some(RegexExpect::Expect(self.resolve_expect(path, None)?));
                    }
                }
                Op::Move {
                    from,
                    expect_from,
                    expect_to,
                    ..
                } => {
                    if expect_from.is_none() {
                        *expect_from = Some(self.resolve_expect(from, None)?);
                    }
                    if expect_to.is_none() {
                        *expect_to = Some(Expect::Absent);
                    }
                }
                Op::MoveDir { .. } => {}
            }
        }
        Ok(())
    }

    /// The `content_seq` recorded by `list` for a prefix.
    pub fn listed_content_seq(&self, prefix: &str) -> Option<u64> {
        let key = normalize_prefix(prefix).ok()?;
        self.read_set.folders.get(&key).map(|seqs| seqs.content_seq)
    }

    /// Adds the read set to a commit: files as `reads`, folders as
    /// `folders` with `membership_seq` ("I listed this folder"). Paths the
    /// commit writes are left out (their `expect` already covers them), and
    /// so are entries the request already states.
    pub fn attach_read_set(&self, request: &mut CommitRequest) {
        let written = written_paths(&request.ops);
        let stated_reads: BTreeSet<String> = request
            .reads
            .iter()
            .map(|read| normalized_path_or_raw(&read.path))
            .collect();
        let stated_folders: BTreeSet<String> = request
            .folders
            .iter()
            .map(|folder| normalize_prefix(&folder.prefix).unwrap_or(folder.prefix.clone()))
            .collect();

        for (path, version) in &self.read_set.files {
            if written.contains(path) || stated_reads.contains(path) {
                continue;
            }
            request.reads.push(ReadPrecondition {
                path: path.clone(),
                version: *version,
            });
        }
        for (prefix, seqs) in &self.read_set.folders {
            if stated_folders.contains(prefix) {
                continue;
            }
            request.folders.push(FolderPrecondition {
                prefix: prefix.clone(),
                membership_seq: Some(seqs.membership_seq),
                content_seq: None,
            });
        }
    }
}

/// Every single path a commit writes, normalized. `move_dir` writes are not
/// known in advance; reads under its prefixes stay in the read set.
fn written_paths(ops: &[Op]) -> BTreeSet<String> {
    let mut written = BTreeSet::new();
    for op in ops {
        match op {
            Op::Write { path, .. }
            | Op::Edit { path, .. }
            | Op::RegexReplace { path, .. }
            | Op::Patch { path, .. }
            | Op::Delete { path, .. } => {
                written.insert(normalized_path_or_raw(path));
            }
            Op::Move { from, to, .. } => {
                written.insert(normalized_path_or_raw(from));
                written.insert(normalized_path_or_raw(to));
            }
            Op::MoveDir { .. } => {}
        }
    }
    written
}

/// An invalid path is left as is; the server rejects it.
fn normalized_path_or_raw(path: &str) -> String {
    normalize_path(path).unwrap_or(path.to_string())
}

/// The state of one command, backed by the locked session file when
/// `FOLLIA_SESSION` is set, or in memory only (nothing recorded) otherwise.
pub struct Session {
    pub state: SessionState,
    file: Option<SessionFile>,
}

struct SessionFile {
    path: PathBuf,
    /// Held until the command ends; closing the handle releases the lock.
    _lock: File,
}

impl Session {
    /// Locks and loads the session file. A file written for another server
    /// or namespace is replaced by a fresh state, with a warning on stderr.
    pub fn open(path: Option<&Path>, url: &str, namespace: &str) -> Result<Session, CliError> {
        let Some(path) = path else {
            return Ok(Session {
                state: SessionState::new(url, namespace),
                file: None,
            });
        };
        let lock = lock_session(path)?;
        let state = match load_state(path)? {
            Some(state) if state.matches(url, namespace) => state,
            Some(_) => {
                eprintln!(
                    "follia: session file {} was for another server or namespace; starting a fresh session",
                    path.display()
                );
                SessionState::new(url, namespace)
            }
            None => SessionState::new(url, namespace),
        };
        Ok(Session {
            state,
            file: Some(SessionFile {
                path: path.to_path_buf(),
                _lock: lock,
            }),
        })
    }

    /// Writes the state back, atomically. Does nothing without a file.
    pub fn save(&self) -> Result<(), CliError> {
        match &self.file {
            Some(file) => write_atomically(&file.path, &self.state)
                .map_err(|error| session_error("cannot write", &file.path, error)),
            None => Ok(()),
        }
    }
}

/// Creates the parent directory and takes an exclusive lock on `<path>.lock`.
fn lock_session(path: &Path) -> Result<File, CliError> {
    let mut lock_path = path.as_os_str().to_owned();
    lock_path.push(".lock");
    let lock_path = PathBuf::from(lock_path);

    fs::create_dir_all(parent_dir(path))
        .map_err(|error| session_error("cannot create the directory of", path, error))?;
    let mut options = OpenOptions::new();
    options.create(true).truncate(false).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let lock = options
        .open(&lock_path)
        .map_err(|error| session_error("cannot open", &lock_path, error))?;
    FileExt::lock(&lock).map_err(|error| session_error("cannot lock", &lock_path, error))?;
    Ok(lock)
}

/// The saved state, or None when there is no file yet.
fn load_state(path: &Path) -> Result<Option<SessionState>, CliError> {
    let text = match fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(session_error("cannot read", path, error)),
    };
    serde_json::from_str(&text).map(Some).map_err(|error| {
        CliError::Session(format!(
            "cannot parse {} ({error}); delete it to start a fresh session",
            path.display()
        ))
    })
}

fn write_atomically(path: &Path, state: &SessionState) -> io::Result<()> {
    let mut temporary = tempfile::NamedTempFile::new_in(parent_dir(path))?;
    serde_json::to_writer_pretty(temporary.as_file_mut(), state)?;
    temporary.write_all(b"\n")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temporary
            .as_file()
            .set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

/// The directory holding `path` ("." for a bare file name).
fn parent_dir(path: &Path) -> &Path {
    match path.parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent,
        _ => Path::new("."),
    }
}

fn session_error(action: &str, path: &Path, error: io::Error) -> CliError {
    CliError::Session(format!("{action} {}: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use follia_client::CommittedFile;
    use serde_json::json;

    const URL: &str = "ws://localhost:8787";

    fn state() -> SessionState {
        SessionState::new(URL, "demo")
    }

    fn read_result(value: serde_json::Value) -> ReadResult {
        serde_json::from_value(value).unwrap()
    }

    fn list_result(prefix: &str, membership_seq: u64, content_seq: u64) -> ListResult {
        serde_json::from_value(json!({
            "prefix": prefix,
            "entries": [{"path": format!("{prefix}x.md"), "version": 4, "size": 1, "content_hash": "h"}],
            "membership_seq": membership_seq, "content_seq": content_seq, "head_seq": 20, "epoch": 1
        }))
        .unwrap()
    }

    fn committed(path: &str, version: u64, deleted: bool) -> CommittedFile {
        CommittedFile {
            path: path.into(),
            version,
            deleted,
            content_hash: if deleted { None } else { Some("h".into()) },
        }
    }

    fn write_op(path: &str, expect: Option<Expect>) -> Op {
        Op::Write {
            path: path.into(),
            content: "x".into(),
            expect,
        }
    }

    #[test]
    fn read_records_seen_and_read_set() {
        let mut state = state();
        state.record_read(&read_result(json!({"epoch": 1, "files": [
            {"path": "a.md", "version": 3, "content_hash": "h", "content": "x"},
            {"path": "gone.md", "status": "not_found", "version": 5},
            {"path": "new.md", "status": "not_found"}
        ]})));
        assert_eq!(state.seen["a.md"], Expect::Version(3));
        assert_eq!(state.seen["gone.md"], Expect::Absent);
        assert_eq!(state.seen["new.md"], Expect::Absent);
        assert_eq!(state.read_set.files, state.seen);
    }

    #[test]
    fn delta_and_not_modified_reads_are_seen_at_the_returned_version() {
        let mut state = state();
        state.seen.insert("a.md".into(), Expect::Version(1));
        state.seen.insert("b.md".into(), Expect::Version(4));
        state.record_read(&read_result(json!({"epoch": 1, "files": [
            {"path": "a.md", "version": 3, "content_hash": "h", "base_version": 1, "diff": "@@"},
            {"path": "b.md", "status": "not_modified", "version": 4, "content_hash": "h4"}
        ]})));
        assert_eq!(state.seen["a.md"], Expect::Version(3));
        assert_eq!(state.seen["b.md"], Expect::Version(4));
        assert_eq!(state.read_set.files, state.seen);
    }

    #[test]
    fn conflict_clears_the_read_set_and_keeps_seen() {
        let mut state = state();
        state.record_read(&read_result(json!({"epoch": 1, "files": [
            {"path": "a.md", "version": 2, "content_hash": "h", "content": "x"}
        ]})));
        state.record_list(&list_result("talks/", 1, 1));
        state.record_conflict();
        assert_eq!(state.read_set, ReadSet::default());
        assert_eq!(state.seen["a.md"], Expect::Version(2));
    }

    #[test]
    fn first_epoch_is_adopted_and_a_new_one_is_detected() {
        let mut state = state();
        assert_eq!(state.epoch, None);
        assert!(state.epoch_matches(1));
        assert_eq!(state.epoch, Some(1));
        assert!(state.epoch_matches(1));
        assert!(!state.epoch_matches(2));
        // Detecting is not resetting: the caller decides.
        assert_eq!(state.epoch, Some(1));
    }

    #[test]
    fn epoch_reset_forgets_versions_and_keeps_the_connection() {
        let mut state = state();
        state.epoch = Some(1);
        state.record_read(&read_result(json!({"epoch": 1, "files": [
            {"path": "a.md", "version": 2, "content_hash": "h", "content": "x"}
        ]})));
        state.record_list(&list_result("talks/", 1, 1));
        state.reset_for_epoch(Some(2));
        assert_eq!(
            state,
            SessionState {
                epoch: Some(2),
                ..SessionState::new(URL, "demo")
            }
        );
    }

    #[test]
    fn list_adds_only_the_folder() {
        let mut state = state();
        state.record_list(&list_result("talks/", 7, 9));
        assert!(state.seen.is_empty());
        assert!(state.read_set.files.is_empty());
        assert_eq!(
            state.read_set.folders["talks/"],
            FolderSeqs {
                membership_seq: 7,
                content_seq: 9
            }
        );
        assert_eq!(state.listed_content_seq("talks"), Some(9));
        assert_eq!(state.listed_content_seq("other/"), None);
    }

    #[test]
    fn successful_commit_updates_seen_and_clears_read_set() {
        let mut state = state();
        state.record_read(&read_result(json!({"epoch": 1, "files": [
            {"path": "a.md", "version": 1, "content_hash": "h", "content": "x"}
        ]})));
        state.record_list(&list_result("talks/", 1, 1));
        let result = CommitResult {
            seq: 4,
            epoch: 1,
            files: vec![committed("a.md", 2, false), committed("old.md", 6, true)],
            reverts_seq: None,
            replayed: false,
            rebased: Vec::new(),
            live_merged: Vec::new(),
        };
        state.record_commit(&result, true);
        assert_eq!(state.seen["a.md"], Expect::Version(2));
        // A tombstone's version cannot be used to recreate: it is "absent".
        assert_eq!(state.seen["old.md"], Expect::Absent);
        assert_eq!(state.read_set, ReadSet::default());
    }

    #[test]
    fn a_rebased_file_becomes_unseen() {
        let mut state = state();
        state.seen.insert("a.md".into(), Expect::Version(1));
        let result = CommitResult {
            seq: 5,
            epoch: 1,
            files: vec![committed("a.md", 4, false), committed("b.md", 2, false)],
            reverts_seq: None,
            replayed: false,
            rebased: vec![follia_core::Rebased {
                path: "a.md".into(),
                from_version: 1,
                to_version: 3,
                over: vec![3, 4],
            }],
            live_merged: Vec::new(),
        };
        state.record_commit(&result, true);
        assert!(!state.seen.contains_key("a.md"));
        assert_eq!(state.seen["b.md"], Expect::Version(2));
        let error = state.resolve_expect("a.md", None).unwrap_err();
        assert!(matches!(error, CliError::Rejected { .. }));
    }

    #[test]
    fn a_file_merged_into_a_live_session_becomes_unseen() {
        let mut state = state();
        state.seen.insert("talk.md".into(), Expect::Version(2));
        let result = CommitResult {
            seq: 9,
            epoch: 1,
            files: vec![committed("talk.md", 5, false)],
            reverts_seq: None,
            replayed: false,
            rebased: Vec::new(),
            live_merged: vec![follia_core::Rebased {
                path: "talk.md".into(),
                from_version: 2,
                to_version: 4,
                over: vec![7, 8],
            }],
        };
        state.record_commit(&result, true);
        assert!(!state.seen.contains_key("talk.md"));
    }

    #[test]
    fn commit_without_read_set_keeps_it() {
        let mut state = state();
        state.record_list(&list_result("talks/", 1, 1));
        let result = CommitResult {
            seq: 2,
            epoch: 1,
            files: vec![committed("b.md", 1, false)],
            reverts_seq: None,
            replayed: false,
            rebased: Vec::new(),
            live_merged: Vec::new(),
        };
        state.record_commit(&result, false);
        assert_eq!(state.seen["b.md"], Expect::Version(1));
        assert!(state.read_set.folders.contains_key("talks/"));
    }

    #[test]
    fn expect_resolution_order() {
        let mut state = state();
        state.seen.insert("a.md".into(), Expect::Version(3));
        state.seen.insert("caf\u{e9}.md".into(), Expect::Version(5));

        // An explicit value (--expect, or --create as absent) wins.
        assert_eq!(
            state
                .resolve_expect("a.md", Some(Expect::Version(9)))
                .unwrap(),
            Expect::Version(9)
        );
        assert_eq!(
            state.resolve_expect("a.md", Some(Expect::Absent)).unwrap(),
            Expect::Absent
        );
        // Then what the session saw, looked up by normalized (NFC) path.
        assert_eq!(
            state.resolve_expect("a.md", None).unwrap(),
            Expect::Version(3)
        );
        assert_eq!(
            state.resolve_expect("cafe\u{301}.md", None).unwrap(),
            Expect::Version(5)
        );
        // An invalid path is rejected locally.
        let error = state.resolve_expect("../a.md", None).unwrap_err();
        assert_eq!(error.exit_code(), 4);
        // Never seen: rejected with exit 4 and the hint.
        let error = state.resolve_expect("b.md", None).unwrap_err();
        assert_eq!(error.exit_code(), 4);
        assert!(error.hint().contains("read the file first"));
    }

    #[test]
    fn fill_missing_expects_uses_seen_and_keeps_explicit() {
        let mut state = state();
        state.seen.insert("a.md".into(), Expect::Version(3));
        state.seen.insert("src.md".into(), Expect::Version(2));
        let mut ops = vec![
            write_op("a.md", None),
            write_op("new.md", Some(Expect::Absent)),
            Op::Move {
                from: "src.md".into(),
                to: "dst.md".into(),
                expect_from: None,
                expect_to: None,
            },
        ];
        state.fill_missing_expects(&mut ops).unwrap();
        assert_eq!(ops[0], write_op("a.md", Some(Expect::Version(3))));
        assert_eq!(ops[1], write_op("new.md", Some(Expect::Absent)));
        assert_eq!(
            ops[2],
            Op::Move {
                from: "src.md".into(),
                to: "dst.md".into(),
                expect_from: Some(Expect::Version(2)),
                expect_to: Some(Expect::Absent),
            }
        );

        let mut unseen = vec![write_op("other.md", None)];
        assert_eq!(
            state
                .fill_missing_expects(&mut unseen)
                .unwrap_err()
                .exit_code(),
            4
        );
    }

    #[test]
    fn read_set_is_attached_without_written_paths() {
        let mut state = state();
        state.record_read(&read_result(json!({"epoch": 1, "files": [
            {"path": "data/pr\u{e9}ces.json", "version": 1, "content_hash": "h", "content": "{}"},
            {"path": "data/catalog.json", "version": 1, "content_hash": "h", "content": "{}"},
            {"path": "data/stated.json", "version": 1, "content_hash": "h", "content": "{}"}
        ]})));
        state.record_list(&list_result("data/", 5, 6));

        let mut request = CommitRequest::new(
            vec![write_op(
                "data/pre\u{301}ces.json",
                Some(Expect::Version(1)),
            )],
            "m",
        );
        request.reads.push(ReadPrecondition {
            path: "data/stated.json".into(),
            version: Expect::Version(7),
        });
        state.attach_read_set(&mut request);

        assert_eq!(
            request.reads,
            vec![
                ReadPrecondition {
                    path: "data/stated.json".into(),
                    version: Expect::Version(7)
                },
                ReadPrecondition {
                    path: "data/catalog.json".into(),
                    version: Expect::Version(1)
                },
            ]
        );
        assert_eq!(
            request.folders,
            vec![FolderPrecondition {
                prefix: "data/".into(),
                membership_seq: Some(5),
                content_seq: None
            }]
        );
    }

    #[test]
    fn file_round_trip_and_failed_commands_leave_it_unchanged() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested/agent.json");

        let mut session = Session::open(Some(&path), URL, "demo").unwrap();
        session.state.seen.insert("a.md".into(), Expect::Version(2));
        session.save().unwrap();
        drop(session);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        // A command that fails does not save: the file keeps its contents.
        let mut session = Session::open(Some(&path), URL, "demo").unwrap();
        assert_eq!(session.state.seen["a.md"], Expect::Version(2));
        session
            .state
            .seen
            .insert("a.md".into(), Expect::Version(99));
        drop(session);
        let session = Session::open(Some(&path), URL, "demo").unwrap();
        assert_eq!(session.state.seen["a.md"], Expect::Version(2));
    }

    #[test]
    fn other_server_or_namespace_starts_fresh() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.json");
        let mut session = Session::open(Some(&path), URL, "demo").unwrap();
        session.state.seen.insert("a.md".into(), Expect::Version(2));
        session.save().unwrap();
        drop(session);

        let other_namespace = Session::open(Some(&path), URL, "other").unwrap();
        assert_eq!(other_namespace.state, SessionState::new(URL, "other"));
        drop(other_namespace);

        let other_url = Session::open(Some(&path), "wss://example.test", "demo").unwrap();
        assert!(other_url.state.seen.is_empty());
    }

    #[test]
    fn a_session_file_from_before_epochs_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.json");
        let old = json!({"url": URL, "namespace": "demo", "seen": {"a.md": 1}, "read_set": {}});
        fs::write(&path, old.to_string()).unwrap();
        let session = Session::open(Some(&path), URL, "demo").unwrap();
        assert_eq!(session.state.epoch, None);
        assert_eq!(session.state.seen["a.md"], Expect::Version(1));
    }

    #[test]
    fn without_a_file_nothing_is_recorded() {
        let mut session = Session::open(None, URL, "demo").unwrap();
        session.state.seen.insert("a.md".into(), Expect::Version(1));
        session.save().unwrap();
    }

    #[test]
    fn corrupt_file_is_an_error() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("agent.json");
        fs::write(&path, "not json").unwrap();
        let Err(error) = Session::open(Some(&path), URL, "demo") else {
            panic!("a corrupt file must not be silently replaced");
        };
        assert_eq!(error.exit_code(), 1);
    }

    #[test]
    fn state_json_shape() {
        let mut state = state();
        state.epoch = Some(2);
        state.seen.insert("a.md".into(), Expect::Version(3));
        state.seen.insert("b.md".into(), Expect::Absent);
        state.record_list(&list_result("t/", 1, 2));
        assert_eq!(
            serde_json::to_value(&state).unwrap(),
            json!({
                "url": URL, "namespace": "demo", "epoch": 2,
                "seen": {"a.md": 3, "b.md": "absent"},
                "read_set": {"files": {}, "folders": {"t/": {"membership_seq": 1, "content_seq": 2}}}
            })
        );
    }
}
