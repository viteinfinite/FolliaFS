//! Native Follia client: one WebSocket to a namespace, with pipelined
//! requests (spec "Operations and protocol").
//!
//! ```no_run
//! # async fn demo() -> Result<(), follia_client::ClientError> {
//! let client = follia_client::Client::connect("ws://localhost:8787", "demo", "token").await?;
//! let read = client.read(&follia_client::ReadRequest::paths(["talks/a.md"])).await?;
//! # Ok(()) }
//! ```

mod admin;
mod client;
mod error;
mod stream;
mod types;

pub use admin::{create_namespace, NamespaceCreated};
pub use client::{Client, Hello};
pub use error::{ClientError, ErrorStatus, ServerError};
pub use stream::{
    Change, ChangedFile, Resync, StreamEvent, SubscribeRequest, Subscribed, Subscription,
};
pub use types::{
    BatchItem, BatchOutput, BatchRequest, BatchResult, BlameRequest, BlameResult, BlamedLine,
    CommitRequest, CommitResult, CommittedFile, IssuedToken, Lease, LeaseHolder, LeaseRequest,
    LeaseResult, LeasesResult, ListEntry, ListResult, LogCommit, LogFile, LogRequest, LogResult,
    NotFound, NotModified, ReadFile, ReadPath, ReadRequest, ReadResult, ReleaseResult,
    RevertRequest, RevokedToken, Token, TokenCreateRequest, TokenList,
};
