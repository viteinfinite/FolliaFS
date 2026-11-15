//! Talking to the server for the working-copy commands: each request has
//! its own timeout (a clone may take longer than one command timeout), and
//! file contents are read in batches of up to 100 paths, all at one seq.

use std::collections::BTreeMap;
use std::future::Future;
use std::time::Duration;

use follia_client::{Client, ClientError, ListResult, ReadFile, ReadRequest};
use follia_core::content_hash;

use super::plan::ServerFile;
use crate::exit::CliError;

/// Longest one request may wait for its reply.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// The server's limit on paths per `read`.
const MAX_PATHS_PER_READ: usize = 100;
/// Content per `read`, by the sizes `list` reports (a bigger file goes alone).
const MAX_BYTES_PER_READ: u64 = 8 * 1024 * 1024;

pub async fn timed<T>(
    request: impl Future<Output = Result<T, ClientError>>,
) -> Result<T, CliError> {
    match tokio::time::timeout(REQUEST_TIMEOUT, request).await {
        Ok(outcome) => Ok(outcome?),
        Err(_) => Err(CliError::Client(ClientError::Transport(format!(
            "no reply within {} s",
            REQUEST_TIMEOUT.as_secs()
        )))),
    }
}

/// The live files of a listing, by server path.
pub fn server_files(listing: &ListResult) -> BTreeMap<String, ServerFile> {
    listing
        .entries
        .iter()
        .map(|entry| {
            let file = ServerFile {
                version: entry.version,
                hash: entry.content_hash.clone(),
            };
            (entry.path.clone(), file)
        })
        .collect()
}

/// Groups server paths (with their sizes) into batches for `read`.
pub fn batches(files: &[(String, u64)]) -> Vec<Vec<String>> {
    let mut batches: Vec<Vec<String>> = Vec::new();
    let mut current: Vec<String> = Vec::new();
    let mut current_bytes = 0;
    for (path, size) in files {
        let full = current.len() == MAX_PATHS_PER_READ || current_bytes + size > MAX_BYTES_PER_READ;
        if full && !current.is_empty() {
            batches.push(std::mem::take(&mut current));
            current_bytes = 0;
        }
        current.push(path.clone());
        current_bytes += size;
    }
    if !current.is_empty() {
        batches.push(current);
    }
    batches
}

/// A file's content as of the read seq.
pub struct Fetched {
    pub path: String,
    pub version: u64,
    pub hash: String,
    pub content: String,
}

/// Reads one batch as of `at_seq` in `epoch` (a snapshot, so every batch
/// shows the same state). Each content is checked against its hash.
pub async fn read_batch(
    client: &Client,
    paths: &[String],
    at_seq: u64,
    epoch: u64,
) -> Result<Vec<Fetched>, CliError> {
    let mut request = ReadRequest::paths(paths.iter().cloned());
    request.at_seq = Some(at_seq);
    request.epoch = Some(epoch);
    let result = timed(client.read(&request)).await?;
    result.files.into_iter().map(fetched).collect()
}

fn fetched(file: ReadFile) -> Result<Fetched, CliError> {
    let ReadFile::Live {
        path,
        version,
        content_hash: hash,
        content,
        ..
    } = file
    else {
        return Err(protocol(format!(
            "{} has no content at the listed seq",
            file.path()
        )));
    };
    if content_hash(&content) != hash {
        return Err(protocol(format!("{path}: content does not match its hash")));
    }
    Ok(Fetched {
        path,
        version,
        hash,
        content,
    })
}

fn protocol(message: String) -> CliError {
    CliError::Client(ClientError::Protocol(message))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sized(count: usize, size: u64) -> Vec<(String, u64)> {
        (0..count)
            .map(|index| (format!("f{index}"), size))
            .collect()
    }

    #[test]
    fn batches_respect_path_and_byte_limits() {
        let lens = |batches: Vec<Vec<String>>| batches.iter().map(Vec::len).collect::<Vec<_>>();
        assert_eq!(lens(batches(&sized(250, 1))), [100, 100, 50]);
        assert_eq!(lens(batches(&sized(5, 3 * 1024 * 1024))), [2, 2, 1]);
        // A file over the byte budget still goes, alone.
        assert_eq!(lens(batches(&sized(2, 20 * 1024 * 1024))), [1, 1]);
        assert!(batches(&[]).is_empty());
    }
}
