//! Native Follia client: one WebSocket to a namespace, with pipelined
//! requests (spec "Operations and protocol").
//!
//! ```no_run
//! # async fn demo() -> Result<(), follia_client::ClientError> {
//! let client = follia_client::Client::connect("ws://localhost:8787", "demo", "token").await?;
//! let read = client.read(&["talks/a.md".to_string()]).await?;
//! # Ok(()) }
//! ```

mod client;
mod error;
mod types;

pub use client::Client;
pub use error::{ClientError, ErrorStatus, ServerError};
pub use types::{
    BatchItem, BatchOutput, BatchRequest, BatchResult, CommitRequest, CommitResult, CommittedFile,
    ListEntry, ListResult, NotFound, ReadFile, ReadResult,
};
