//! `follia pull`: brings the server's state into the clone, file by file
//! (see `plan::pull_action`). Files you changed are never overwritten.

use std::collections::BTreeMap;
use std::fs;
use std::io;

use follia_client::Client;
use serde::Serialize;

use super::disk::{remove_file, write_file};
use super::fetch::{batches, read_batch, server_files, timed, Fetched};
use super::plan::{conflict_record, place_files, pull_action, union, PullAction, ServerFile};
use super::scan::{disk_path, scan, LocalContent, Skipped};
use super::state::{Base, FileRecord, WorkingCopy};
use super::{connect, finish, theirs_display_path};
use crate::exit::{CliError, EXIT_CONFLICT, EXIT_OK, EXIT_OTHER};

/// What a pull did.
#[derive(Debug, Default, Serialize)]
pub struct PullReport {
    pub created: Vec<String>,
    pub updated: Vec<String>,
    pub deleted: Vec<String>,
    pub conflicts: Vec<Conflict>,
    /// Files that could not be written or deleted; their records are unchanged.
    pub failed: Vec<Skipped>,
    /// Server files that cannot be files of the clone.
    pub skipped: Vec<Skipped>,
}

impl PullReport {
    /// Every list in path order (files needing content are applied last).
    fn sorted(mut self) -> PullReport {
        self.created.sort();
        self.updated.sort();
        self.deleted.sort();
        self.conflicts.sort_by(|a, b| a.path.cmp(&b.path));
        self.failed.sort_by(|a, b| a.path.cmp(&b.path));
        self
    }
}

/// A file both sides changed: the local file is kept as it is.
#[derive(Debug, Serialize)]
pub struct Conflict {
    pub path: String,
    /// `modified`, `added` or `deleted`.
    pub local: &'static str,
    /// `modified`, `created` or `deleted`.
    pub server: &'static str,
    /// Where the server's copy was saved; None when the server deleted it.
    pub theirs: Option<String>,
}

#[derive(Serialize)]
struct PullOutput<'a> {
    status: &'static str,
    namespace: &'a str,
    prefix: &'a str,
    epoch: u64,
    epoch_changed: bool,
    seq: u64,
    #[serde(flatten)]
    report: &'a PullReport,
}

pub async fn run(mut copy: WorkingCopy) -> Result<(), CliError> {
    let client = connect(&copy.state.url, &copy.state.namespace).await?;
    let epoch_before = copy.state.epoch;
    let outcome = sync(&client, &mut copy).await;
    client.close().await;
    let report = outcome?;

    let (status, exit_code, hint) = if !report.conflicts.is_empty() {
        (
            "conflict",
            EXIT_CONFLICT,
            format!(
                "follia: {} file(s) changed both here and on the server; kept yours, saved theirs under .follia-clone/theirs/; merge, then `follia resolve <path>` and `follia push`",
                report.conflicts.len()
            ),
        )
    } else if !report.failed.is_empty() {
        let hint = "follia: some files could not be written (see `failed`)";
        ("failed", EXIT_OTHER, hint.to_string())
    } else {
        ("ok", EXIT_OK, String::new())
    };
    let output = PullOutput {
        status,
        namespace: &copy.state.namespace,
        prefix: &copy.state.prefix,
        epoch: copy.state.epoch,
        epoch_changed: copy.state.epoch != epoch_before,
        seq: copy.state.pulled_seq,
        report: &report,
    };
    finish(&output, exit_code, hint)
}

/// Pulls on an open connection and saves the clone's state. Also used by
/// `clone`, on an empty clone.
pub async fn sync(client: &Client, copy: &mut WorkingCopy) -> Result<PullReport, CliError> {
    let local = scan(&copy.root)?.files;
    let epoch = client.epoch();
    let epoch_changed = epoch != copy.state.epoch;
    let listing = timed(client.list(&copy.state.prefix)).await?;

    let mut report = PullReport::default();
    let (server, sizes) = placed_server_files(copy, &listing, &mut report);
    let mut pull = Pull {
        copy,
        local: &local,
        epoch_changed,
        report,
    };
    let mut to_fetch = Vec::new();
    let paths: Vec<String> = union(
        union(pull.copy.state.files.keys(), local.keys()).into_iter(),
        server.keys(),
    )
    .into_iter()
    .cloned()
    .collect();
    for path in paths {
        let action = pull_action(
            pull.copy.state.files.get(&path),
            local.get(&path),
            server.get(&path),
            epoch_changed,
        );
        if needs_content(&action) {
            to_fetch.push((path, action));
        } else {
            pull.apply(&path, action, None);
        }
    }

    let fetch_sizes: Vec<(String, u64)> = to_fetch
        .iter()
        .map(|(path, _)| (pull.copy.state.server_path(path), sizes[path]))
        .collect();
    let mut actions: BTreeMap<String, PullAction> = to_fetch.into_iter().collect();
    for batch in batches(&fetch_sizes) {
        for fetched in read_batch(client, &batch, listing.head_seq, epoch).await? {
            let local_path = pull
                .copy
                .state
                .local_path(&fetched.path)
                .map(str::to_string);
            let action = local_path.as_ref().and_then(|path| actions.remove(path));
            match (local_path, action) {
                (Some(path), Some(action)) => pull.apply(&path, action, Some(fetched)),
                _ => return Err(unexpected(&fetched.path)),
            }
        }
    }

    pull.copy.state.epoch = epoch;
    pull.copy.state.pulled_seq = listing.head_seq;
    pull.copy.save()?;
    Ok(pull.report.sorted())
}

/// The server's live files that can be files of the clone, by local path,
/// with their sizes; the others go to `skipped`.
fn placed_server_files(
    copy: &WorkingCopy,
    listing: &follia_client::ListResult,
    report: &mut PullReport,
) -> (BTreeMap<String, ServerFile>, BTreeMap<String, u64>) {
    let by_local: BTreeMap<String, (&str, u64)> = listing
        .entries
        .iter()
        .filter_map(|entry| {
            let local = copy.state.local_path(&entry.path)?;
            Some((local.to_string(), (entry.path.as_str(), entry.size)))
        })
        .collect();
    let (placed, skipped) = place_files(by_local.keys().map(String::as_str));
    report.skipped = skipped;
    let all = server_files(listing);
    let mut server = BTreeMap::new();
    let mut sizes = BTreeMap::new();
    for local in placed {
        let (server_path, size) = by_local[&local];
        server.insert(local.clone(), all[server_path].clone());
        sizes.insert(local, size);
    }
    (server, sizes)
}

fn needs_content(action: &PullAction) -> bool {
    matches!(action, PullAction::Write(_) | PullAction::Conflict(Some(_)))
}

/// One pull in progress: applies actions and records what happened.
struct Pull<'a> {
    copy: &'a mut WorkingCopy,
    local: &'a BTreeMap<String, LocalContent>,
    epoch_changed: bool,
    report: PullReport,
}

impl Pull<'_> {
    fn apply(&mut self, path: &str, action: PullAction, fetched: Option<Fetched>) {
        let outcome = match (action, fetched) {
            (PullAction::Keep, _) => Ok(()),
            (PullAction::Record(file), _) => {
                self.set_record(path, FileRecord::at_version(file.version, file.hash));
                Ok(())
            }
            (PullAction::Forget, _) => {
                self.copy.state.files.remove(path);
                self.remove_theirs(path)
            }
            (PullAction::Write(_), Some(fetched)) => self.write(path, fetched),
            (PullAction::Delete, _) => self.delete(path),
            (PullAction::Conflict(server), fetched) => self.conflict(path, server, fetched),
            (PullAction::Write(_), None) => Err(io::Error::other("no content was read")),
        };
        if let Err(error) = outcome {
            self.failed(path, error);
        }
    }

    fn write(&mut self, path: &str, fetched: Fetched) -> io::Result<()> {
        self.check_unchanged(path)?;
        let existed = self.local.contains_key(path);
        write_file(&self.copy.root, path, fetched.content.as_bytes())?;
        self.set_record(path, FileRecord::at_version(fetched.version, fetched.hash));
        let list = if existed {
            &mut self.report.updated
        } else {
            &mut self.report.created
        };
        list.push(path.to_string());
        Ok(())
    }

    fn delete(&mut self, path: &str) -> io::Result<()> {
        self.check_unchanged(path)?;
        remove_file(&self.copy.root, path)?;
        self.copy.state.files.remove(path);
        self.report.deleted.push(path.to_string());
        self.remove_theirs(path)
    }

    fn conflict(
        &mut self,
        path: &str,
        server: Option<ServerFile>,
        fetched: Option<Fetched>,
    ) -> io::Result<()> {
        let record = self.copy.state.files.get(path);
        let local_side = match (record.map(|record| &record.base), self.local.get(path)) {
            (_, None) => "deleted",
            (None | Some(Base::Absent), Some(_)) => "added",
            _ => "modified",
        };
        let server_side = match (record.map(|record| &record.base), &server) {
            (_, None) => "deleted",
            (None | Some(Base::Absent), Some(_)) => "created",
            _ => "modified",
        };
        let new_record = conflict_record(record, server.as_ref(), self.epoch_changed);
        let theirs = match fetched {
            Some(fetched) => {
                write_file(&self.copy.theirs_root(), path, fetched.content.as_bytes())?;
                Some(theirs_display_path(path))
            }
            None => {
                self.remove_theirs(path)?;
                None
            }
        };
        self.copy.state.files.insert(path.to_string(), new_record);
        self.report.conflicts.push(Conflict {
            path: path.to_string(),
            local: local_side,
            server: server_side,
            theirs,
        });
        Ok(())
    }

    fn set_record(&mut self, path: &str, record: FileRecord) {
        self.copy.state.files.insert(path.to_string(), record);
        if let Err(error) = self.remove_theirs(path) {
            self.failed(path, error);
        }
    }

    fn remove_theirs(&self, path: &str) -> io::Result<()> {
        remove_file(&self.copy.theirs_root(), path)
    }

    /// Refuses to replace or delete a file that changed since the scan
    /// (being edited while the pull runs).
    fn check_unchanged(&self, path: &str) -> io::Result<()> {
        let now = match fs::read(disk_path(&self.copy.root, path)) {
            Ok(bytes) => Some(LocalContent::of(&bytes)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => None,
            Err(error) => return Err(error),
        };
        if now.as_ref() == self.local.get(path) {
            Ok(())
        } else {
            Err(io::Error::other("changed while pulling; pull again"))
        }
    }

    /// After a restore, a file left as it was keeps no version: the one
    /// recorded belongs to the old epoch.
    fn failed(&mut self, path: &str, error: io::Error) {
        if self.epoch_changed {
            if let Some(record) = self.copy.state.files.get_mut(path) {
                if let Base::Version { hash, .. } = &record.base {
                    record.base = Base::Unknown { hash: hash.clone() };
                }
            }
        }
        self.report
            .failed
            .push(Skipped::new(path, error.to_string()));
    }
}

fn unexpected(path: &str) -> CliError {
    CliError::Client(follia_client::ClientError::Protocol(format!(
        "read returned {path}, which was not asked for"
    )))
}
