//! One persistent WebSocket to the namespace for the whole MCP session,
//! opened on first use and again whenever it is gone, plus a subscription
//! to the namespace's change stream on it (for the "changed since you
//! read" notices).
//!
//! Every new connection checks the server's epoch against the session's:
//! a different epoch means the namespace was restored, so the session's
//! versions are reset and the call fails with `epoch_changed`.

use std::time::Duration;

use follia_client::{
    Change, Client, ClientError, ErrorStatus, ServerError, StreamEvent, SubscribeRequest,
    Subscription,
};

use super::notices::Notices;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::SessionState;

/// Longest wait for a connection and the server's `hello`.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// Longest wait for one request's reply (a commit is resent once after it,
/// with the same idempotency key).
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);

pub struct Connection {
    config: Config,
    client: Option<Client>,
    stream: Option<ChangeStream>,
    /// Every change up to this seq has been received (None before the first
    /// subscription): the next subscription resumes after it.
    stream_seq: Option<u64>,
    /// The epoch `stream_seq` belongs to.
    stream_epoch: Option<u64>,
}

/// The subscription of the current connection.
struct ChangeStream {
    subscription: Subscription,
    /// Backlog changes still expected, and the head they lead to.
    pending_backlog: u64,
    backlog_head: u64,
}

impl Connection {
    pub fn new(config: Config) -> Connection {
        Connection {
            config,
            client: None,
            stream: None,
            stream_seq: None,
            stream_epoch: None,
        }
    }

    /// Runs one request on the connection. When the connection is gone or
    /// no reply comes in time, it reconnects and sends the request once
    /// more: reads are safe to repeat, and commits and reverts carry an
    /// idempotency key, so the server replays the first result instead of
    /// committing twice. An `epoch_changed` resets the session.
    pub async fn call<T>(
        &mut self,
        session: &mut SessionState,
        notices: &mut Notices,
        request: impl AsyncFn(&Client) -> Result<T, ClientError>,
    ) -> Result<T, CliError> {
        let mut attempts_left = 2;
        loop {
            attempts_left -= 1;
            let client = self.client(session, notices).await?;
            let outcome = match tokio::time::timeout(REQUEST_TIMEOUT, request(client)).await {
                Ok(outcome) => outcome,
                Err(_) => Err(ClientError::Transport(format!(
                    "no reply within {} s",
                    REQUEST_TIMEOUT.as_secs()
                ))),
            };
            match outcome {
                Err(ClientError::Transport(reason)) if attempts_left > 0 => {
                    eprintln!("follia mcp: {reason}; reconnecting and sending the request again");
                    self.disconnect(notices);
                }
                Err(ClientError::Transport(reason)) => {
                    self.disconnect(notices);
                    return Err(ClientError::Transport(reason).into());
                }
                Err(ClientError::Server(error)) if error.status == ErrorStatus::EpochChanged => {
                    let epoch = error.body.get("epoch").and_then(|epoch| epoch.as_u64());
                    session.reset_for_epoch(epoch);
                    self.disconnect(notices);
                    self.forget_stream_position();
                    return Err(ClientError::Server(error).into());
                }
                outcome => return Ok(outcome?),
            }
        }
    }

    /// Moves every change received so far into `notices`. Called after each
    /// tool call, so the notices cover what arrived up to its reply.
    pub fn collect_changes(&mut self, notices: &mut Notices) {
        let Some(stream) = &mut self.stream else {
            return;
        };
        while let Some(event) = stream.subscription.try_next() {
            match event {
                Ok(StreamEvent::Change(change)) => {
                    record_change(stream, &mut self.stream_seq, &change);
                    notices.record(&change);
                }
                Ok(StreamEvent::Resync(resync)) => {
                    // The missed commits cannot be listed: say so once, and
                    // go on from the head.
                    notices.record_gap();
                    stream.pending_backlog = 0;
                    self.stream_seq = Some(resync.head_seq);
                    self.stream_epoch = Some(resync.epoch);
                }
                // The connection ended; the next call reconnects.
                Err(_) => break,
            }
        }
    }

    /// Closes the connection when the server stops.
    pub async fn close(&mut self) {
        self.stream = None;
        if let Some(client) = self.client.take() {
            client.close().await;
        }
    }

    /// The open connection, or a new one (with its subscription).
    async fn client(
        &mut self,
        session: &mut SessionState,
        notices: &mut Notices,
    ) -> Result<&Client, CliError> {
        if self.client.as_ref().is_some_and(Client::is_closed) {
            self.disconnect(notices);
        }
        if self.client.is_none() {
            let client = self.connect(session).await?;
            self.subscribe(&client).await;
            self.client = Some(client);
        }
        Ok(self.client.as_ref().expect("connected above"))
    }

    async fn connect(&mut self, session: &mut SessionState) -> Result<Client, CliError> {
        let config = &self.config;
        let connecting = Client::connect(&config.url, &config.namespace, &config.token);
        let client = match tokio::time::timeout(CONNECT_TIMEOUT, connecting).await {
            Ok(client) => client?,
            Err(_) => {
                return Err(ClientError::Transport(format!(
                    "no connection within {} s",
                    CONNECT_TIMEOUT.as_secs()
                ))
                .into())
            }
        };
        let epoch = client.epoch();
        if !session.epoch_matches(epoch) {
            session.reset_for_epoch(Some(epoch));
            self.forget_stream_position();
            client.close().await;
            return Err(ClientError::Server(ServerError::epoch_changed(epoch)).into());
        }
        eprintln!(
            "follia mcp: connected to namespace {} (epoch {epoch})",
            config.namespace
        );
        Ok(client)
    }

    /// Subscribes to the whole namespace (the server filters by the
    /// token's paths), resuming after the last change received. Without a
    /// subscription the tools still work; only the notices are missing.
    async fn subscribe(&mut self, client: &Client) {
        let request = SubscribeRequest {
            prefix: String::new(),
            since_seq: self.stream_seq,
            epoch: self.stream_epoch,
        };
        match tokio::time::timeout(REQUEST_TIMEOUT, client.subscribe(&request)).await {
            Ok(Ok(subscription)) => {
                let subscribed = &subscription.subscribed;
                self.stream_epoch = Some(subscribed.epoch);
                if subscribed.backlog == 0 {
                    self.stream_seq = Some(subscribed.head_seq);
                }
                self.stream = Some(ChangeStream {
                    pending_backlog: subscribed.backlog,
                    backlog_head: subscribed.head_seq,
                    subscription,
                });
            }
            Ok(Err(error)) => {
                eprintln!("follia mcp: no change notifications (subscribe failed: {error})")
            }
            Err(_) => eprintln!("follia mcp: no change notifications (subscribe timed out)"),
        }
    }

    /// After an epoch change the model is told that everything it read is
    /// forgotten, so the next subscription starts at the new head instead
    /// of asking for a backlog the server can only answer with a resync.
    fn forget_stream_position(&mut self) {
        self.stream_seq = None;
        self.stream_epoch = None;
    }

    /// Drops the connection, keeping the changes it had already received.
    fn disconnect(&mut self, notices: &mut Notices) {
        self.collect_changes(notices);
        self.stream = None;
        self.client = None;
    }
}

/// Moves the resume point past a received change, and to the head once the
/// backlog is complete.
fn record_change(stream: &mut ChangeStream, stream_seq: &mut Option<u64>, change: &Change) {
    *stream_seq = Some(stream_seq.map_or(change.seq, |seq| seq.max(change.seq)));
    if stream.pending_backlog > 0 {
        stream.pending_backlog -= 1;
        if stream.pending_backlog == 0 {
            *stream_seq = Some(stream_seq.unwrap_or(0).max(stream.backlog_head));
        }
    }
}
