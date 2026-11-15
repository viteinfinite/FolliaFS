//! `follia push`: every local change in one commit, each based on the
//! version recorded for it. The server always wins: the changes are first
//! checked against a listing, and if any file changed on the server since
//! its base, nothing is sent (exit 3) and every such file is listed with
//! who changed it. The commit's own preconditions catch a change that
//! lands between the check and the commit (exit 3 with the server's
//! conflict).

use std::collections::{BTreeMap, BTreeSet};
use std::fs;

use follia_client::{Client, CommitRequest, CommitResult, ErrorStatus, LogRequest};
use follia_core::{Expect, Op};
use serde::Serialize;
use serde_json::{json, Value};

use super::fetch::{server_files, timed};
use super::plan::{
    check_change, local_changes, ChangeKind, LocalChange, LocalChanges, PushCheck, ServerFile,
};
use super::scan::{disk_path, scan, LocalContent};
use super::state::{FileRecord, WorkingCopy};
use super::{connect, finish, ignore_rules};
use crate::commands::commit::{send_with_retry, CommitCall};
use crate::config::Config;
use crate::exit::{CliError, EXIT_CONFLICT, EXIT_INVALID, EXIT_OK};
use crate::session::Session;

/// Conflicts listed with the names of who changed them (one `log` each).
const MAX_EXPLAINED_CONFLICTS: usize = 20;
/// Commits looked at per conflicting file.
const LOG_LIMIT: u64 = 20;

#[derive(Serialize)]
struct PushConflict {
    path: String,
    local: ChangeKind,
    /// The version the local change is based on (None: a new file).
    base_version: Option<u64>,
    /// The server's version now (None: deleted, or never there).
    server_version: Option<u64>,
    /// Who committed the changes since the base, newest first (empty when
    /// not looked up).
    changed_by: Vec<String>,
}

#[derive(Serialize)]
struct PushedFile {
    path: String,
    change: ChangeKind,
    /// The new version (the tombstone's for a deletion).
    version: u64,
}

pub async fn run(mut copy: WorkingCopy, message: Option<String>) -> Result<(), CliError> {
    let local = scan(&copy.root)?.files;
    let found = local_changes(&copy.state.files, &local, &ignore_rules(&copy));
    if let Some(refusal) = refuse_local_problems(&found) {
        return refusal;
    }
    if found.changes.is_empty() {
        return up_to_date(&BTreeMap::new());
    }

    let client = connect(&copy.state.url, &copy.state.namespace).await?;
    if client.epoch() != copy.state.epoch {
        let epoch = client.epoch();
        client.close().await;
        let report = json!({ "status": "epoch_changed", "epoch": epoch, "committed": false });
        let hint = "follia: epoch_changed: the namespace was restored; run `follia pull` (your edits are kept), then push again";
        return finish(&report, EXIT_CONFLICT, hint.to_string());
    }
    let checked = check_with_server(&client, &copy, &found.changes, &local).await;
    client.close().await;
    let checked = checked?;

    record_already_there(&mut copy, &checked.already_there);
    copy.save()?;
    if !checked.conflicts.is_empty() {
        return report_conflicts(&checked.conflicts);
    }
    if checked.to_send.is_empty() {
        return up_to_date(&checked.already_there);
    }
    send(&mut copy, &checked, message).await
}

/// Unresolved conflicts (exit 3) and files that are not text (exit 4)
/// stop a push before it connects.
fn refuse_local_problems(found: &LocalChanges) -> Option<Result<(), CliError>> {
    if !found.unresolved.is_empty() {
        let report =
            json!({ "status": "conflict", "unresolved": found.unresolved, "committed": false });
        let hint = "follia: these files have conflicts from `follia pull`; merge them with .follia-clone/theirs/, then `follia resolve <path>`";
        return Some(finish(&report, EXIT_CONFLICT, hint.to_string()));
    }
    if !found.not_text.is_empty() {
        let report = json!({ "status": "invalid", "not_text": found.not_text, "committed": false });
        let hint = "follia: Follia stores UTF-8 text only; remove these files or list them in .follia-clone/ignore";
        return Some(finish(&report, EXIT_INVALID, hint.to_string()));
    }
    None
}

fn up_to_date(already_there: &BTreeMap<String, Option<ServerFile>>) -> Result<(), CliError> {
    let report = json!({ "status": "up_to_date", "already_on_server": already_there.keys().collect::<Vec<_>>() });
    finish(&report, EXIT_OK, String::new())
}

fn report_conflicts(conflicts: &[PushConflict]) -> Result<(), CliError> {
    let report = json!({ "status": "conflict", "conflicts": conflicts, "committed": false });
    let hint = format!(
        "follia: {} file(s) changed on the server since you pulled; nothing was committed. Run `follia pull`, merge, `follia resolve <path>`, then push again",
        conflicts.len()
    );
    finish(&report, EXIT_CONFLICT, hint)
}

/// Commits the changes and records the new versions.
async fn send(
    copy: &mut WorkingCopy,
    checked: &Checked,
    message: Option<String>,
) -> Result<(), CliError> {
    let ops = build_ops(copy, &checked.to_send)?;
    let message = message.unwrap_or_else(|| format!("follia push: {} files", ops.len()));
    let result = match commit(copy, ops, message).await {
        Ok(result) => result,
        Err(error) if error.server_status() == Some(&ErrorStatus::Conflict) => {
            return report_late_conflict(copy, &error);
        }
        Err(error) => return Err(error),
    };
    record_commit(copy, &result);
    copy.save()?;

    let files: Vec<PushedFile> = checked
        .to_send
        .iter()
        .map(|change| PushedFile {
            path: change.path.clone(),
            change: change.kind,
            version: committed_version(copy, &result, &change.path),
        })
        .collect();
    let report = json!({
        "status": "pushed",
        "seq": result.seq,
        "epoch": result.epoch,
        "files": files,
        "already_on_server": checked.already_there.keys().collect::<Vec<_>>(),
    });
    finish(&report, EXIT_OK, String::new())
}

/// A file changed between the check and the commit: the commit's own
/// preconditions refused it. The server's conflict (with its diff) is shown.
fn report_late_conflict(copy: &WorkingCopy, error: &CliError) -> Result<(), CliError> {
    let body = error.to_json();
    let server_path = body.get("path").and_then(Value::as_str).unwrap_or("");
    let path = copy.state.local_path(server_path).unwrap_or(server_path);
    let mut changed_by: Vec<&str> = Vec::new();
    for commit in body
        .get("commits")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
    {
        if let Some(author) = commit.get("author").and_then(Value::as_str) {
            if !changed_by.contains(&author) {
                changed_by.push(author);
            }
        }
    }
    let report = json!({
        "status": "conflict",
        "conflicts": [{ "path": path, "changed_by": changed_by }],
        "committed": false,
        "server_conflict": body,
    });
    let hint = format!(
        "follia: {path} changed on the server while pushing; nothing was committed. Run `follia pull`, merge, `follia resolve {path}`, then push again"
    );
    finish(&report, EXIT_CONFLICT, hint)
}

/// The changes sorted by what the server has now.
struct Checked {
    to_send: Vec<LocalChange>,
    /// Local paths whose content the server already has, with its version
    /// (None: deleted on both sides).
    already_there: BTreeMap<String, Option<ServerFile>>,
    conflicts: Vec<PushConflict>,
}

async fn check_with_server(
    client: &Client,
    copy: &WorkingCopy,
    changes: &[LocalChange],
    local: &BTreeMap<String, LocalContent>,
) -> Result<Checked, CliError> {
    let listing = timed(client.list(&copy.state.prefix)).await?;
    let server = server_files(&listing);
    let mut checked = Checked {
        to_send: Vec::new(),
        already_there: BTreeMap::new(),
        conflicts: Vec::new(),
    };
    for change in changes {
        let server_file = server.get(&copy.state.server_path(&change.path));
        match check_change(change, local.get(&change.path), server_file) {
            PushCheck::Send => checked.to_send.push(change.clone()),
            PushCheck::AlreadyThere(file) => {
                checked.already_there.insert(change.path.clone(), file);
            }
            PushCheck::Conflict(file) => {
                let changed_by = if checked.conflicts.len() < MAX_EXPLAINED_CONFLICTS {
                    changed_by(client, &copy.state.server_path(&change.path), change.expect).await?
                } else {
                    Vec::new()
                };
                checked.conflicts.push(PushConflict {
                    path: change.path.clone(),
                    local: change.kind,
                    base_version: match change.expect {
                        Expect::Version(version) => Some(version),
                        Expect::Absent => None,
                    },
                    server_version: file.map(|file| file.version),
                    changed_by,
                });
            }
        }
    }
    Ok(checked)
}

/// The authors of the commits that changed `path` after `base`, newest
/// first, each once.
async fn changed_by(client: &Client, path: &str, base: Expect) -> Result<Vec<String>, CliError> {
    let request = LogRequest {
        path: Some(path.to_string()),
        limit: Some(LOG_LIMIT),
        ..LogRequest::default()
    };
    let log = timed(client.log(&request)).await?;
    let after_base = |version: u64| match base {
        Expect::Version(base) => version > base,
        Expect::Absent => true,
    };
    let mut seen = BTreeSet::new();
    let mut authors = Vec::new();
    for commit in log.commits {
        let changed = commit
            .files
            .iter()
            .any(|file| file.path == path && after_base(file.version));
        if changed && seen.insert(commit.author.clone()) {
            authors.push(commit.author);
        }
    }
    Ok(authors)
}

fn record_already_there(copy: &mut WorkingCopy, already: &BTreeMap<String, Option<ServerFile>>) {
    for (path, file) in already {
        match file {
            Some(file) => {
                let record = FileRecord::at_version(file.version, file.hash.clone());
                copy.state.files.insert(path.clone(), record);
            }
            None => {
                copy.state.files.remove(path);
            }
        }
    }
}

/// One op per change: a whole-file write, or a delete, based on the
/// recorded version (`absent` for a new file).
fn build_ops(copy: &WorkingCopy, changes: &[LocalChange]) -> Result<Vec<Op>, CliError> {
    let mut ops = Vec::new();
    for change in changes {
        let path = copy.state.server_path(&change.path);
        let expect = Some(change.expect);
        if change.kind == ChangeKind::Deleted {
            ops.push(Op::Delete { path, expect });
        } else {
            let content = read_text(copy, &change.path)?;
            ops.push(Op::Write {
                path,
                content,
                expect,
            });
        }
    }
    Ok(ops)
}

fn read_text(copy: &WorkingCopy, local: &str) -> Result<String, CliError> {
    let file = disk_path(&copy.root, local);
    let bytes =
        fs::read(&file).map_err(|error| CliError::Io(format!("cannot read {local}: {error}")))?;
    String::from_utf8(bytes).map_err(|_| {
        CliError::invalid(format!(
            "{local} is not UTF-8 text; Follia stores text files"
        ))
    })
}

/// Sends the commit like any other CLI commit: one resend with the same
/// idempotency key if the connection drops, and an epoch check.
async fn commit(
    copy: &WorkingCopy,
    ops: Vec<Op>,
    message: String,
) -> Result<CommitResult, CliError> {
    let config = Config::for_namespace(&copy.state.url, &copy.state.namespace)?;
    let mut session = Session::open(None, &config.url, &config.namespace)?;
    session.state.epoch = Some(copy.state.epoch);
    let request = CommitRequest::new(ops, message);
    send_with_retry(&config, &mut session, CommitCall::Commit(&request)).await
}

/// The committed versions become the bases. The hash is the server's, of
/// the content sent (which may differ from the file if it was edited again
/// while the push ran: then it shows as modified).
fn record_commit(copy: &mut WorkingCopy, result: &CommitResult) {
    for file in &result.files {
        let Some(local) = copy.state.local_path(&file.path).map(str::to_string) else {
            continue;
        };
        match &file.content_hash {
            Some(hash) if !file.deleted => {
                let record = FileRecord::at_version(file.version, hash.clone());
                copy.state.files.insert(local, record);
            }
            _ => {
                copy.state.files.remove(&local);
            }
        }
    }
}

fn committed_version(copy: &WorkingCopy, result: &CommitResult, local: &str) -> u64 {
    let server_path = copy.state.server_path(local);
    result
        .files
        .iter()
        .find(|file| file.path == server_path)
        .map_or(0, |file| file.version)
}
