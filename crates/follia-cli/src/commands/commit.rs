//! `follia commit`, and sending every write command's commit.

use std::time::Duration;

use follia_client::{ClientError, CommitRequest, CommitResult, ErrorStatus};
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

    let result = match send_with_retry(config, session, &request).await {
        Ok(result) => result,
        Err(error) => {
            if error.server_status() == Some(&ErrorStatus::Conflict) {
                session.state.record_conflict();
                session.save()?;
            }
            return Err(error);
        }
    };
    session
        .state
        .record_commit(&result, planned.attach_read_set);
    session.save()?;
    print_json(&result)
}

/// Sends a commit. When the connection drops or no reply comes in time, the
/// commit may or may not have landed, so it reconnects once and resends it
/// with the same idempotency key: the server then either commits it or
/// replays the first result (`"replayed": true`), never both.
async fn send_with_retry(
    config: &Config,
    session: &mut Session,
    request: &CommitRequest,
) -> Result<CommitResult, CliError> {
    let client = connect(config, session).await?;
    match attempt(client, request).await {
        Err(ClientError::Transport(reason)) => {
            eprintln!("follia: {reason}; resending the commit with the same idempotency key");
            let client = connect(config, session).await?;
            Ok(attempt(client, request).await?)
        }
        outcome => Ok(outcome?),
    }
}

/// One commit on one connection, then closes it.
async fn attempt(
    client: follia_client::Client,
    request: &CommitRequest,
) -> Result<CommitResult, ClientError> {
    let outcome = match tokio::time::timeout(ATTEMPT_TIMEOUT, client.commit(request)).await {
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

        let result = send_with_retry(&config, &mut session, &request)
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
