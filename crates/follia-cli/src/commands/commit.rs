//! `follia commit`, and sending every write command's commit (and
//! `follia revert`'s, which creates a commit the same way).

use std::time::Duration;

use follia_client::{Client, ClientError, CommitRequest, CommitResult, ErrorStatus, RevertRequest};
use follia_core::{FolderPrecondition, Op, ReadPrecondition};

use super::{connect, print_json};
use crate::cli::CommitArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::input;
use crate::session::{Session, SessionState};

/// Longest one commit attempt waits for its reply. Two attempts fit in the
/// command timeout (see main.rs).
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(25);

/// A commit built from a command, before the session's read set is added.
pub struct PlannedCommit {
    pub ops: Vec<Op>,
    pub reads: Vec<ReadPrecondition>,
    pub folders: Vec<FolderPrecondition>,
    pub message: String,
    pub attach_read_set: bool,
    /// From `--idempotency-key`; a fresh random key otherwise.
    pub idempotency_key: Option<String>,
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
        idempotency_key: args.idempotency_key,
    })
}

/// Sends the commit with the read set attached. A successful commit records
/// the new versions; a conflict clears the read set; any other error leaves
/// the session as it was.
pub async fn send(
    config: &Config,
    session: &mut Session,
    planned: PlannedCommit,
) -> Result<(), CliError> {
    let mut request = CommitRequest::new(planned.ops, planned.message);
    if let Some(key) = planned.idempotency_key {
        request.idempotency_key = key;
    }
    request.reads = planned.reads;
    request.folders = planned.folders;
    if planned.attach_read_set {
        session.state.attach_read_set(&mut request);
    }

    let outcome = send_with_retry(config, session, CommitCall::Commit(&request)).await;
    record_outcome(session, outcome, planned.attach_read_set)
}

/// Records a commit's outcome in the session and prints the result: a
/// successful commit records the new versions (and clears the read set
/// when it was attached); a conflict clears the read set; any other error
/// leaves the session as it was.
pub fn record_outcome(
    session: &mut Session,
    outcome: Result<CommitResult, CliError>,
    read_set_attached: bool,
) -> Result<(), CliError> {
    let is_conflict = matches!(
        &outcome,
        Err(error) if error.server_status() == Some(&ErrorStatus::Conflict)
    );
    let outcome = apply_outcome(&mut session.state, outcome, read_set_attached);
    if outcome.is_ok() || is_conflict {
        session.save()?;
    }
    print_json(&outcome?)
}

/// The session rules for a commit's outcome, without saving or printing
/// (shared with `follia mcp`): a success records the new versions and
/// clears the read set when it was attached; a conflict clears the read
/// set; any other error leaves the state as it was.
pub fn apply_outcome(
    state: &mut SessionState,
    outcome: Result<CommitResult, CliError>,
    read_set_attached: bool,
) -> Result<CommitResult, CliError> {
    match &outcome {
        Ok(result) => state.record_commit(result, read_set_attached),
        Err(error) if error.server_status() == Some(&ErrorStatus::Conflict) => {
            state.record_conflict()
        }
        Err(_) => {}
    }
    outcome
}

/// A request that creates a commit: a `commit`, or a `revert` (which the
/// server turns into one). Both are retried and recorded the same way.
#[derive(Clone, Copy)]
pub enum CommitCall<'a> {
    Commit(&'a CommitRequest),
    Revert(&'a RevertRequest),
}

impl CommitCall<'_> {
    async fn send(self, client: &Client) -> Result<CommitResult, ClientError> {
        match self {
            CommitCall::Commit(request) => client.commit(request).await,
            CommitCall::Revert(request) => client.revert(request).await,
        }
    }
}

/// Sends a commit. When the connection drops or no reply comes in time, the
/// commit may or may not have landed, so it reconnects once and resends it
/// with the same idempotency key: the server then either commits it or
/// replays the first result (`"replayed": true`), never both.
pub async fn send_with_retry(
    config: &Config,
    session: &mut Session,
    call: CommitCall<'_>,
) -> Result<CommitResult, CliError> {
    let client = connect(config, session).await?;
    match attempt(client, call).await {
        Err(ClientError::Transport(reason)) => {
            eprintln!("follia: {reason}; resending the commit with the same idempotency key");
            let client = connect(config, session).await?;
            Ok(attempt(client, call).await?)
        }
        outcome => Ok(outcome?),
    }
}

/// One commit on one connection, then closes it.
async fn attempt(client: Client, call: CommitCall<'_>) -> Result<CommitResult, ClientError> {
    let outcome = match tokio::time::timeout(ATTEMPT_TIMEOUT, call.send(&client)).await {
        Ok(outcome) => outcome,
        Err(_) => Err(ClientError::Transport(format!(
            "no reply to the commit within {} s",
            ATTEMPT_TIMEOUT.as_secs()
        ))),
    };
    client.close().await;
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;
    use follia_core::Expect;
    use futures_util::{SinkExt, StreamExt};
    use serde_json::{json, Value};
    use tokio::net::TcpListener;
    use tokio_tungstenite::tungstenite::Message;

    /// A server whose first connection drops right after receiving the
    /// commit, and whose second connection answers it. Returns the URL and
    /// the commit frames it received.
    async fn flaky_server() -> (String, tokio::task::JoinHandle<Vec<Value>>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("ws://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let mut received = Vec::new();
            for answer in [false, true] {
                let (tcp, _) = listener.accept().await.unwrap();
                let mut socket = tokio_tungstenite::accept_async(tcp).await.unwrap();
                let hello = json!({"op": "hello", "epoch": 1, "head_seq": 0}).to_string();
                socket.send(Message::text(hello)).await.unwrap();
                let Some(Ok(Message::Text(text))) = socket.next().await else {
                    panic!("expected a commit frame");
                };
                let frame: Value = serde_json::from_str(text.as_str()).unwrap();
                if answer {
                    let result = json!({"seq": 7, "epoch": 1, "files": [], "replayed": true});
                    let reply = json!({"id": frame["id"], "result": result}).to_string();
                    socket.send(Message::text(reply)).await.unwrap();
                    let _ = socket.next().await;
                }
                received.push(frame);
                // Dropping the socket without a close frame cuts the connection.
            }
            received
        });
        (url, server)
    }

    #[tokio::test]
    async fn a_dropped_commit_is_resent_once_with_the_same_key() {
        let (url, server) = flaky_server().await;
        let config = Config {
            url,
            namespace: "demo".into(),
            token: "token".into(),
            session: None,
        };
        let mut session = Session::open(None, &config.url, "demo").unwrap();
        let op = Op::Write {
            path: "a.md".into(),
            content: "x".into(),
            expect: Some(Expect::Absent),
        };
        let request = CommitRequest::new(vec![op], "m");

        let result = send_with_retry(&config, &mut session, CommitCall::Commit(&request))
            .await
            .unwrap();
        assert!(result.replayed);
        assert_eq!(result.seq, 7);

        let frames = server.await.unwrap();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["idempotency_key"], json!(request.idempotency_key));
        assert_eq!(frames[1]["idempotency_key"], frames[0]["idempotency_key"]);
        assert_eq!(frames[1]["ops"], frames[0]["ops"]);
    }
}
