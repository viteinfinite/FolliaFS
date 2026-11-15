//! `follia resolve <path>...`: you merged the server's copy (saved by
//! `pull` under `.follia-clone/theirs/`) into the local file, so the local
//! file is now based on the server's version and `push` may send it. If
//! the server changed the file again meanwhile, `push` still conflicts.

use follia_core::{normalize_path, FolliaError};
use serde::Serialize;

use super::disk::remove_file;
use super::finish;
use super::plan::resolved_record;
use super::state::{Theirs, WorkingCopy};
use crate::exit::{CliError, EXIT_OK};

#[derive(Serialize)]
struct Resolved {
    path: String,
    /// The server version the file is now based on (None: the server
    /// deleted it, so pushing the file creates it again).
    base_version: Option<u64>,
}

pub fn run(mut copy: WorkingCopy, paths: &[String]) -> Result<(), CliError> {
    // Every path is checked before anything changes.
    let mut conflicts = Vec::new();
    for raw in paths {
        let path = normalize_path(raw).map_err(|error| CliError::rejected(error, None))?;
        let theirs = copy
            .state
            .files
            .get(&path)
            .and_then(|record| record.theirs.clone())
            .ok_or_else(|| nothing_to_resolve(&path))?;
        conflicts.push((path, theirs));
    }

    let mut resolved = Vec::new();
    for (path, theirs) in conflicts {
        let base_version = match &theirs {
            Theirs::Live { version, .. } => Some(*version),
            Theirs::Deleted => None,
        };
        match resolved_record(&theirs) {
            Some(record) => copy.state.files.insert(path.clone(), record),
            None => copy.state.files.remove(&path),
        };
        resolved.push(Resolved { path, base_version });
    }
    copy.save()?;
    for file in &resolved {
        if let Err(error) = remove_file(&copy.theirs_root(), &file.path) {
            eprintln!(
                "follia: cannot remove the saved copy of {}: {error}",
                file.path
            );
        }
    }
    finish(
        &serde_json::json!({ "resolved": resolved }),
        EXIT_OK,
        String::new(),
    )
}

fn nothing_to_resolve(path: &str) -> CliError {
    CliError::rejected(
        FolliaError::invalid(format!("{path} has no conflict to resolve")),
        Some(format!(
            "{path} has no conflict to resolve (see `follia status`)"
        )),
    )
}
