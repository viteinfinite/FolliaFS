//! `follia log [PATH] [--prefix P] [--before SEQ] [--limit N]`.
//!
//! The log is history, not the current state: nothing is recorded in the
//! session.

use follia_client::LogRequest;

use super::{connect, print_json};
use crate::cli::LogArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(config: &Config, session: &mut Session, args: LogArgs) -> Result<(), CliError> {
    let request = LogRequest {
        path: args.path,
        prefix: args.prefix,
        before_seq: args.before_seq,
        limit: args.limit,
    };
    let client = connect(config, session).await?;
    let result = client.log(&request).await;
    client.close().await;
    print_json(&result?)
}
