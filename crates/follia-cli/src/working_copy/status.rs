//! `follia status`: the local changes `push` would send, the conflicts
//! waiting for `resolve`, and what neither can handle. No network.

use serde::Serialize;

use super::plan::{local_changes, ChangeKind};
use super::scan::{scan, Skipped};
use super::state::{Theirs, WorkingCopy};
use super::{finish, ignore_rules, theirs_display_path};
use crate::exit::{CliError, EXIT_OK};

#[derive(Serialize)]
struct Status<'a> {
    namespace: &'a str,
    prefix: &'a str,
    epoch: u64,
    pulled_seq: u64,
    changes: Vec<Change>,
    unresolved: Vec<Unresolved>,
    not_text: Vec<String>,
    skipped: Vec<Skipped>,
}

#[derive(Serialize)]
struct Change {
    path: String,
    change: ChangeKind,
}

#[derive(Serialize)]
struct Unresolved {
    path: String,
    /// The server's copy; None when the server deleted the file (or after a
    /// restore with nothing to compare).
    theirs: Option<String>,
}

pub fn run(copy: WorkingCopy) -> Result<(), CliError> {
    let scanned = scan(&copy.root)?;
    let found = local_changes(&copy.state.files, &scanned.files, &ignore_rules(&copy));
    let changes = found
        .changes
        .into_iter()
        .map(|change| Change {
            path: change.path,
            change: change.kind,
        })
        .collect();
    let unresolved = found
        .unresolved
        .into_iter()
        .map(|path| {
            let saved = copy
                .state
                .files
                .get(&path)
                .is_some_and(|record| matches!(record.theirs, Some(Theirs::Live { .. })));
            Unresolved {
                theirs: saved.then(|| theirs_display_path(&path)),
                path,
            }
        })
        .collect();
    let status = Status {
        namespace: &copy.state.namespace,
        prefix: &copy.state.prefix,
        epoch: copy.state.epoch,
        pulled_seq: copy.state.pulled_seq,
        changes,
        unresolved,
        not_text: found.not_text,
        skipped: scanned.skipped,
    };
    finish(&status, EXIT_OK, String::new())
}
