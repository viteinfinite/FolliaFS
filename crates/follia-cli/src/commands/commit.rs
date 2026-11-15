//! `follia commit`, and sending every write command's commit.

use follia_client::CommitRequest;
use follia_core::{FolderPrecondition, Op, ReadPrecondition};

use super::{connect, print_json};
use crate::cli::CommitArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::input;
use crate::session::{Session, SessionState};

/// A commit built from a command, before the session's read set is added.
pub struct PlannedCommit {
    pub ops: Vec<Op>,
    pub reads: Vec<ReadPrecondition>,
    pub folders: Vec<FolderPrecondition>,
    pub message: String,
    pub attach_read_set: bool,
}

/// `follia commit`: `{ops, reads?, folders?, message?}` on stdin; ops
/// without `expect` get the version this session saw.
pub fn from_stdin(args: CommitArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let mut commit = input::parse_commit(&input::read_stdin()?)?;
    state.fill_missing_expects(&mut commit.ops)?;
    let message = match args.flags.message {
        Some(message) => message,
        None if !commit.message.is_empty() => commit.message,
        None => "follia commit".to_string(),
    };
    Ok(PlannedCommit {
        ops: commit.ops,
        reads: commit.reads,
        folders: commit.folders,
        message,
        attach_read_set: !args.flags.no_read_set,
    })
}

/// Sends the commit with the read set attached. Only a successful commit
/// changes the session; on any error the agent has to read again.
pub async fn send(
    config: &Config,
    session: &mut Session,
    planned: PlannedCommit,
) -> Result<(), CliError> {
    let mut request = CommitRequest::new(planned.ops, planned.message);
    request.reads = planned.reads;
    request.folders = planned.folders;
    if planned.attach_read_set {
        session.state.attach_read_set(&mut request);
    }

    let client = connect(config).await?;
    let result = client.commit(&request).await;
    client.close().await;
    let result = result?;

    session
        .state
        .record_commit(&result, planned.attach_read_set);
    session.save()?;
    print_json(&result)
}
