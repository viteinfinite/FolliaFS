//! `follia read <path>...` and `follia read --raw <path>`, with snapshot
//! (`--at-seq`), conditional (`--if-hash`) and delta (`--since`) reads.

use std::io::Write;

use follia_client::{ReadFile, ReadRequest};
use follia_core::FolliaError;
use serde_json::{json, Value};

use super::{connect, print_json};
use crate::cli::ReadArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(config: &Config, session: &mut Session, args: ReadArgs) -> Result<(), CliError> {
    let single_path_flag = args.raw || args.if_hash.is_some() || args.since.is_some();
    if single_path_flag && args.paths.len() != 1 {
        return Err(CliError::Usage(
            "--raw, --if-hash and --since read exactly one path".into(),
        ));
    }
    let mut request = ReadRequest::paths(args.paths.iter().cloned());
    request.paths[0].if_hash = args.if_hash.clone();
    request.paths[0].since_version = args.since;
    request.at_seq = args.at_seq;

    let client = connect(config, session).await?;
    if request.at_seq.is_some() {
        // The seq belongs to this session's epoch: from another, the
        // snapshot is gone (snapshot_expired), never current content.
        request.epoch = session.state.epoch;
    }
    let result = client.read(&request).await;
    client.close().await;
    let result = result?;

    // A snapshot is history, not what the files are now: nothing is recorded.
    if result.at_seq.is_none() {
        session.state.record_read(&result);
        session.save()?;
    }

    if !args.raw {
        return print_json(&result);
    }
    match &result.files[..] {
        [file] => print_raw(file),
        _ => Err(CliError::Client(follia_client::ClientError::Protocol(
            "read returned a different number of files than asked".into(),
        ))),
    }
}

/// `--raw`: the content (or the diff) as is on stdout, a JSON header on
/// stderr (with the file's `lease`, when someone holds one).
fn print_raw(file: &ReadFile) -> Result<(), CliError> {
    let (header, body): (Value, &str) = match file {
        ReadFile::Live {
            path,
            version,
            content_hash,
            content,
            ..
        } => (
            json!({ "path": path, "version": version, "content_hash": content_hash, "kind": "content" }),
            content,
        ),
        ReadFile::Delta {
            path,
            version,
            content_hash,
            base_version,
            diff,
            ..
        } => (
            json!({
                "path": path, "version": version, "content_hash": content_hash,
                "base_version": base_version, "kind": "delta"
            }),
            diff,
        ),
        ReadFile::NotModified {
            path,
            version,
            content_hash,
            ..
        } => (
            json!({ "path": path, "version": version, "content_hash": content_hash, "kind": "not_modified" }),
            "",
        ),
        ReadFile::Missing { path, .. } => {
            return Err(CliError::rejected(
                FolliaError::NotFound { path: path.clone() },
                None,
            ))
        }
    };
    let mut header = header;
    if let Some(lease) = file.lease() {
        header["lease"] = json!(lease);
    }
    eprintln!("{header}");
    let mut stdout = std::io::stdout().lock();
    stdout
        .write_all(body.as_bytes())
        .and_then(|()| stdout.flush())
        .map_err(|error| CliError::Io(format!("cannot write stdout: {error}")))
}
