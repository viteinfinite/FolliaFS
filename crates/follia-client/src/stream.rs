//! The change stream (spec "Operations and protocol" → `subscribe`): types
//! for `subscribe` and the frames the server sends on its own afterwards.
//!
//! A subscription's events arrive in commit order: first the backlog (one
//! change per commit after `since_seq` that touched a visible path under
//! the prefix), then live changes. A `resync` means the backlog could not
//! be served (old epoch, history pruned, `since_seq` past the head, or too
//! long a backlog): re-read what you watch; the subscription goes on from
//! the head.

use serde::{Deserialize, Serialize};
use tokio::sync::mpsc;

use crate::error::ClientError;

/// A `subscribe` request.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SubscribeRequest {
    /// A folder prefix; `""` watches the whole namespace.
    pub prefix: String,
    /// Replay the commits after this seq first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_seq: Option<u64>,
    /// The epoch `since_seq` was taken in; another epoch gives a `resync`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub epoch: Option<u64>,
}

/// The reply to `subscribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Subscribed {
    pub subscription_id: String,
    /// The normalized prefix.
    pub prefix: String,
    pub epoch: u64,
    /// The head when the subscription started: live changes come after it.
    pub head_seq: u64,
    /// How many backlog changes follow the reply.
    pub backlog: u64,
}

/// A frame of the change stream, tagged by its `op`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum StreamEvent {
    Change(Change),
    Resync(Resync),
}

/// One commit, limited to the files the subscription may see. No content:
/// read the files you need.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Change {
    /// The subscriptions of this connection the commit matched.
    pub subscriptions: Vec<String>,
    pub seq: u64,
    pub epoch: u64,
    pub author: String,
    /// The author's kind: `agent`, `human` or `system`.
    pub kind: String,
    pub message: String,
    /// Milliseconds since the Unix epoch.
    pub created_at: u64,
    /// The seq this commit reverted; None unless it was made by `revert`.
    pub reverts_seq: Option<u64>,
    /// In path order.
    pub files: Vec<ChangedFile>,
    /// True when more files matched than are listed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub files_truncated: bool,
}

/// A version of a file produced by a commit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangedFile {
    pub path: String,
    pub version: u64,
    pub deleted: bool,
    /// None for a tombstone.
    pub content_hash: Option<String>,
}

/// The subscription cannot continue from where it was asked to: re-read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Resync {
    pub subscription_id: String,
    /// `epoch_changed`, `below_history_floor`, `ahead_of_head` or `backlog_too_large`.
    pub reason: String,
    pub epoch: u64,
    pub head_seq: u64,
}

/// Where the reader task sends a subscription's events. The last item, when
/// the connection ends, is the reason as an error.
pub(crate) type EventSender = mpsc::UnboundedSender<Result<StreamEvent, ClientError>>;

/// A live subscription: its reply, and its events in order.
///
/// Events are buffered without bound until read, so read them promptly.
/// `next` returns `Some(Err(_))` once when the connection ends (`epoch_changed`,
/// `forbidden`, or a transport error), then `None`.
pub struct Subscription {
    pub subscribed: Subscribed,
    events: mpsc::UnboundedReceiver<Result<StreamEvent, ClientError>>,
}

impl Subscription {
    pub(crate) fn new(
        subscribed: Subscribed,
        events: mpsc::UnboundedReceiver<Result<StreamEvent, ClientError>>,
    ) -> Subscription {
        Subscription { subscribed, events }
    }

    /// The next event, or None once the connection is gone.
    pub async fn next(&mut self) -> Option<Result<StreamEvent, ClientError>> {
        self.events.recv().await
    }

    /// The next event already received, without waiting: None when there
    /// is none yet, or once the connection is gone.
    pub fn try_next(&mut self) -> Option<Result<StreamEvent, ClientError>> {
        self.events.try_recv().ok()
    }
}
