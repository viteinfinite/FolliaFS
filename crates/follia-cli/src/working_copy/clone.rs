//! `follia clone <ns>[/<prefix>] <dir>`: a new working copy. It is a pull
//! into an empty folder, so an interrupted clone is finished by `follia pull`.

use std::fs;
use std::path::Path;

use follia_core::normalize_prefix;
use serde::Serialize;

use super::ignore::DEFAULT_IGNORE;
use super::scan::Skipped;
use super::state::{CloneState, WorkingCopy};
use super::{connect, display, finish, pull};
use crate::cli::CloneArgs;
use crate::exit::{CliError, EXIT_OK};

#[derive(Serialize)]
struct CloneReport {
    namespace: String,
    prefix: String,
    dir: String,
    epoch: u64,
    seq: u64,
    files: usize,
    skipped: Vec<Skipped>,
}

pub async fn run(url: &str, args: CloneArgs) -> Result<(), CliError> {
    let (namespace, prefix) = parse_source(&args.source)?;
    check_empty_folder(&args.dir)?;
    let client = connect(url, &namespace).await?;
    let state = CloneState::new(url, &namespace, &prefix, client.epoch());
    let mut copy = match WorkingCopy::create(&args.dir, state, DEFAULT_IGNORE) {
        Ok(copy) => copy,
        Err(error) => {
            client.close().await;
            return Err(error);
        }
    };
    let outcome = pull::sync(&client, &mut copy).await;
    client.close().await;
    let report = outcome.inspect_err(|_| {
        eprintln!(
            "follia: the clone in {} is incomplete; run `follia pull` there to finish it",
            display(&args.dir)
        );
    })?;

    let failed = !report.failed.is_empty();
    let mut skipped = report.skipped;
    skipped.extend(report.failed);
    let summary = CloneReport {
        namespace,
        prefix,
        dir: display(&args.dir),
        epoch: copy.state.epoch,
        seq: copy.state.pulled_seq,
        files: copy.state.files.len(),
        skipped,
    };
    if failed {
        let hint = "follia: some files could not be written (see `skipped`); fix that and run `follia pull`";
        return finish(&summary, crate::exit::EXIT_OTHER, hint.to_string());
    }
    finish(&summary, EXIT_OK, String::new())
}

/// `demo` → (`demo`, ""), `demo/talks` → (`demo`, `talks/`).
fn parse_source(source: &str) -> Result<(String, String), CliError> {
    let (namespace, prefix) = source.split_once('/').unwrap_or((source, ""));
    if namespace.is_empty() {
        return Err(CliError::Usage(format!(
            "`{source}` does not start with a namespace"
        )));
    }
    let prefix = normalize_prefix(prefix)
        .map_err(|error| CliError::Usage(format!("bad folder in `{source}`: {error}")))?;
    Ok((namespace.to_string(), prefix))
}

/// A clone goes into a new or empty folder, never over existing files.
fn check_empty_folder(dir: &Path) -> Result<(), CliError> {
    match fs::read_dir(dir).map(|mut entries| entries.next().is_none()) {
        Ok(true) => Ok(()),
        Ok(false) => Err(CliError::Usage(format!(
            "{} is not empty; clone into a new or empty folder",
            display(dir)
        ))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => fs::create_dir_all(dir)
            .map_err(|error| CliError::Io(format!("cannot create {}: {error}", display(dir)))),
        Err(error) => Err(CliError::Io(format!(
            "cannot open {}: {error}",
            display(dir)
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sources_split_into_namespace_and_prefix() {
        assert_eq!(parse_source("demo").unwrap(), ("demo".into(), "".into()));
        assert_eq!(
            parse_source("demo/talks").unwrap(),
            ("demo".into(), "talks/".into())
        );
        assert_eq!(
            parse_source("demo/talks/2026/").unwrap(),
            ("demo".into(), "talks/2026/".into())
        );
        assert_eq!(parse_source("demo/").unwrap(), ("demo".into(), "".into()));
        assert_eq!(parse_source("/talks").unwrap_err().exit_code(), 2);
        assert_eq!(parse_source("demo/../x").unwrap_err().exit_code(), 2);
    }

    #[test]
    fn clones_go_into_new_or_empty_folders_only() {
        let dir = tempfile::tempdir().unwrap();
        check_empty_folder(dir.path()).unwrap();
        let fresh = dir.path().join("a/b");
        check_empty_folder(&fresh).unwrap();
        assert!(fresh.is_dir());
        fs::write(fresh.join("x"), "x").unwrap();
        assert_eq!(check_empty_folder(&fresh).unwrap_err().exit_code(), 2);
    }
}
