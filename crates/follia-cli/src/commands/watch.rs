//! `follia watch [PREFIX] [--since SEQ]`: one JSON line on stdout per
//! commit that touched a visible path under the prefix, flushed as it
//! arrives, until the process is stopped.
//!
//! The stream survives transport loss: the command reconnects with
//! backoff and subscribes again from the last seq it printed, with the
//! epoch of its first connection, so the server replays exactly the
//! commits it missed (no gap, no duplicate).
//!
//! It stops, after printing the frame as its last line, when it can no
//! longer promise that:
//! - `resync` (exit 3): the missed commits cannot be replayed (history
//!   pruned, epoch changed while disconnected, too long a backlog). Read
//!   again, then watch from the new head.
//! - `epoch_changed` (exit 3): the namespace was restored while connected.
//! - `forbidden` (exit 5): the token expired, was revoked, or never worked.
//!
//! `watch` keeps no session: printing a change is not reading the file.

use std::io::Write;
use std::time::Duration;

use follia_client::{
    Change, Client, ClientError, ErrorStatus, StreamEvent, SubscribeRequest, Subscribed,
};
use serde::Serialize;
use serde_json::{json, Value};

use crate::cli::WatchArgs;
use crate::config::Config;
use crate::exit::{exit_code_for_status, CliError, EXIT_CONFLICT};

/// First wait before reconnecting; doubled after each failed attempt.
const INITIAL_BACKOFF: Duration = Duration::from_millis(250);
/// Longest wait between attempts.
const MAX_BACKOFF: Duration = Duration::from_secs(5);

pub async fn run(config: &Config, args: WatchArgs) -> Result<(), CliError> {
    let prefix = args.prefix.unwrap_or_default();
    let mut position = Position::new(args.since);
    let mut backoff = INITIAL_BACKOFF;
    loop {
        match watch_connection(config, &prefix, &mut position).await {
            Ok(Disconnected { was_subscribed }) => {
                if was_subscribed {
                    backoff = INITIAL_BACKOFF;
                }
                eprintln!(
                    "follia: connection lost; reconnecting in {} ms",
                    backoff.as_millis()
                );
                tokio::time::sleep(backoff).await;
                backoff = (backoff * 2).min(MAX_BACKOFF);
            }
            Err(error) => return Err(error),
        }
    }
}

/// The connection ended in a way worth retrying.
struct Disconnected {
    /// True when it got as far as a subscription (the backoff starts over).
    was_subscribed: bool,
}

/// How far the output has got.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Position {
    /// Every matching commit up to this seq has been printed (or was
    /// already known to the caller, with `--since`). None before the first
    /// subscription without `--since`.
    resume_from: Option<u64>,
    /// The epoch of the first subscription: a later one that differs is a
    /// `resync`, never a silent restart.
    epoch: Option<u64>,
    /// Backlog changes still expected on the current subscription, and the
    /// head they lead up to.
    pending_backlog: u64,
    backlog_head: u64,
}

impl Position {
    fn new(since: Option<u64>) -> Position {
        Position {
            resume_from: since,
            epoch: None,
            pending_backlog: 0,
            backlog_head: 0,
        }
    }

    fn subscribe_request(&self, prefix: &str) -> SubscribeRequest {
        SubscribeRequest {
            prefix: prefix.to_string(),
            since_seq: self.resume_from,
            epoch: self.epoch,
        }
    }

    /// A subscription started: once its backlog is printed, everything up
    /// to its head has been seen.
    fn subscribed(&mut self, subscribed: &Subscribed) {
        self.epoch.get_or_insert(subscribed.epoch);
        self.pending_backlog = subscribed.backlog;
        self.backlog_head = subscribed.head_seq;
        if subscribed.backlog == 0 {
            self.advance(subscribed.head_seq);
        }
    }

    /// True when the change has not been printed yet (a guard: the server
    /// never sends one twice on a subscription).
    fn is_new(&self, change: &Change) -> bool {
        self.resume_from.is_none_or(|seq| change.seq > seq)
    }

    /// A change was printed.
    fn printed(&mut self, change: &Change) {
        self.advance(change.seq);
        if self.pending_backlog > 0 {
            self.pending_backlog -= 1;
            if self.pending_backlog == 0 {
                self.advance(self.backlog_head);
            }
        }
    }

    fn advance(&mut self, seq: u64) {
        self.resume_from = Some(self.resume_from.map_or(seq, |current| current.max(seq)));
    }
}

/// Connects, subscribes, and prints events until the connection ends.
async fn watch_connection(
    config: &Config,
    prefix: &str,
    position: &mut Position,
) -> Result<Disconnected, CliError> {
    let not_subscribed = Disconnected {
        was_subscribed: false,
    };
    let client = match Client::connect(&config.url, &config.namespace, &config.token).await {
        Ok(client) => client,
        Err(ClientError::Transport(_)) => return Ok(not_subscribed),
        Err(error) => return Err(fatal(error)),
    };
    let mut subscription = match client.subscribe(&position.subscribe_request(prefix)).await {
        Ok(subscription) => subscription,
        Err(ClientError::Transport(_)) => return Ok(not_subscribed),
        Err(error) => return Err(fatal(error)),
    };
    position.subscribed(&subscription.subscribed);
    eprintln!(
        "follia: watching {:?} from seq {}",
        subscription.subscribed.prefix,
        position.resume_from.unwrap_or(0)
    );

    while let Some(event) = subscription.next().await {
        match event {
            Ok(StreamEvent::Change(change)) => {
                if position.is_new(&change) {
                    print_line(&StreamEvent::Change(change.clone()))?;
                    position.printed(&change);
                }
            }
            Ok(StreamEvent::Resync(resync)) => {
                let reason = resync.reason.clone();
                print_line(&StreamEvent::Resync(resync))?;
                return Err(CliError::Reported {
                    exit_code: EXIT_CONFLICT,
                    hint: format!(
                        "follia: resync ({reason}): read again, then watch from the new head"
                    ),
                });
            }
            Err(ClientError::Transport(_)) => break,
            Err(error) => return Err(fatal(error)),
        }
    }
    Ok(Disconnected {
        was_subscribed: true,
    })
}

/// Prints an error that ends the watch as one JSON line, like the events:
/// `{"op":"epoch_changed","epoch"}` for a restored namespace, the server's
/// error body otherwise. Transport errors never get here: they reconnect.
fn fatal(error: ClientError) -> CliError {
    let as_cli = CliError::Client(error);
    let line = match as_cli.server_status() {
        Some(ErrorStatus::EpochChanged) => {
            let epoch = as_cli
                .to_json()
                .get("epoch")
                .cloned()
                .unwrap_or(Value::Null);
            json!({ "op": "epoch_changed", "epoch": epoch })
        }
        _ => as_cli.to_json(),
    };
    if let Err(print_error) = print_line(&line) {
        return print_error;
    }
    let exit_code = match as_cli.server_status() {
        Some(status) => exit_code_for_status(status),
        None => as_cli.exit_code(),
    };
    CliError::Reported {
        exit_code,
        hint: as_cli.hint(),
    }
}

/// One compact JSON line on stdout, flushed at once so a reader sees each
/// event as it happens.
fn print_line<T: Serialize>(value: &T) -> Result<(), CliError> {
    let text = serde_json::to_string(value)
        .map_err(|error| CliError::Io(format!("cannot print an event: {error}")))?;
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{text}")
        .and_then(|()| stdout.flush())
        .map_err(|error| CliError::Io(format!("cannot write to stdout: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn subscribed(head_seq: u64, backlog: u64) -> Subscribed {
        Subscribed {
            subscription_id: "s".into(),
            prefix: "data/".into(),
            epoch: 1,
            head_seq,
            backlog,
        }
    }

    fn change(seq: u64) -> Change {
        Change {
            subscriptions: vec!["s".into()],
            seq,
            epoch: 1,
            author: "a".into(),
            kind: "agent".into(),
            message: String::new(),
            created_at: 0,
            reverts_seq: None,
            files: vec![],
            files_truncated: false,
        }
    }

    #[test]
    fn without_since_it_starts_at_the_head() {
        let mut position = Position::new(None);
        assert_eq!(position.subscribe_request("p").since_seq, None);
        position.subscribed(&subscribed(7, 0));
        assert_eq!(position.resume_from, Some(7));
        assert_eq!(position.subscribe_request("p").epoch, Some(1));
    }

    #[test]
    fn it_resumes_from_the_last_printed_seq_until_the_backlog_is_done() {
        let mut position = Position::new(Some(2));
        position.subscribed(&subscribed(9, 2));
        assert_eq!(position.resume_from, Some(2));
        position.printed(&change(4));
        // Lost here: resume after 4, so 6 comes back in the next backlog.
        assert_eq!(position.subscribe_request("p").since_seq, Some(4));
        position.printed(&change(6));
        // The backlog is done: nothing else matched up to the head.
        assert_eq!(position.resume_from, Some(9));
        position.printed(&change(12));
        assert_eq!(position.resume_from, Some(12));
    }

    #[test]
    fn it_never_prints_a_seq_twice() {
        let mut position = Position::new(Some(5));
        assert!(!position.is_new(&change(5)));
        assert!(position.is_new(&change(6)));
        position.printed(&change(6));
        assert!(!position.is_new(&change(6)));
    }

    #[test]
    fn the_first_epoch_sticks() {
        let mut position = Position::new(None);
        position.subscribed(&subscribed(1, 0));
        let mut later = subscribed(3, 0);
        later.epoch = 2;
        position.subscribed(&later);
        assert_eq!(position.epoch, Some(1));
    }
}
