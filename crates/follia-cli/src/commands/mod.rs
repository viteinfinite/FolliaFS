//! One module per kind of command. Each command loads the session, builds
//! its request locally (so a write with no known base version fails before
//! any connection), talks to the server, then records what it saw.

pub(crate) mod blame;
pub(crate) mod commit;
mod lease;
mod list;
mod log;
mod namespace;
mod read;
mod revert;
mod token;
mod watch;
mod write;

use follia_client::{Client, ClientError, ServerError};
use serde::Serialize;
use serde_json::Value;

use crate::cli::Command;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

/// Runs one command. When the server reports a new epoch (the namespace was
/// restored), the session's versions are reset before the error is reported.
pub async fn run(command: Command, config: &Config) -> Result<(), CliError> {
    // `watch` opens no session: what it prints is not part of any read set.
    let command = match command {
        Command::Watch(args) => return watch::run(config, args).await,
        other => other,
    };
    let mut session = Session::open(config.session.as_deref(), &config.url, &config.namespace)?;
    let outcome = execute(command, config, &mut session).await;
    if let Err(error) = &outcome {
        if error.is_epoch_changed() {
            let epoch = error.to_json().get("epoch").and_then(Value::as_u64);
            session.state.reset_for_epoch(epoch);
            session.save()?;
        }
    }
    outcome
}

async fn execute(command: Command, config: &Config, session: &mut Session) -> Result<(), CliError> {
    let planned = match command {
        Command::Read(args) => return read::run(config, session, args).await,
        Command::List(args) => return list::run(config, session, args).await,
        Command::Log(args) => return log::run(config, session, args).await,
        Command::Blame(args) => return blame::run(config, session, args).await,
        Command::Revert(args) => return revert::run(config, session, args).await,
        Command::Token(command) => return token::run(config, session, command).await,
        Command::Namespace(command) => return namespace::run(config, command).await,
        Command::Lease(args) => return lease::lease(config, session, args).await,
        Command::Release(args) => return lease::release(config, session, args).await,
        Command::Leases(args) => return lease::leases(config, session, args).await,
        Command::Write(args) => write::write(args, &session.state)?,
        Command::Edit(args) => write::edit(args, &session.state)?,
        Command::Regex(args) => write::regex(args, &session.state)?,
        Command::Patch(args) => write::patch(args, &session.state)?,
        Command::Mv(args) => write::mv(args, &session.state)?,
        Command::MvDir(args) => write::mv_dir(args, &session.state)?,
        Command::Rm(args) => write::rm(args, &session.state)?,
        Command::Commit(args) => commit::from_stdin(args, &session.state)?,
        Command::Watch(_) => unreachable!("handled by `run` without a session"),
        Command::Mcp => unreachable!("handled by main::run"),
        Command::Clone(_)
        | Command::Push(_)
        | Command::Pull(_)
        | Command::Status(_)
        | Command::Resolve(_) => unreachable!("handled by working_copy::run"),
    };
    commit::send(config, session, planned).await
}

/// Connects, and checks the server's epoch against the session's: a
/// different epoch means the namespace was restored since this session
/// last talked to it, and fails with `epoch_changed`.
async fn connect(config: &Config, session: &mut Session) -> Result<Client, CliError> {
    let client = Client::connect(&config.url, &config.namespace, &config.token).await?;
    let epoch = client.epoch();
    if !session.state.epoch_matches(epoch) {
        client.close().await;
        return Err(ClientError::Server(ServerError::epoch_changed(epoch)).into());
    }
    Ok(client)
}

/// Prints one JSON document on stdout.
fn print_json<T: Serialize>(value: &T) -> Result<(), CliError> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| CliError::Io(format!("cannot print the result: {error}")))?;
    println!("{text}");
    Ok(())
}
