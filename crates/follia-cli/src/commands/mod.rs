//! One module per kind of command. Each command loads the session, builds
//! its request locally (so a write with no known base version fails before
//! any connection), talks to the server, then records what it saw.

mod commit;
mod list;
mod read;
mod write;

use follia_client::Client;
use serde::Serialize;

use crate::cli::Command;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(command: Command, config: &Config) -> Result<(), CliError> {
    let mut session = Session::open(config.session.as_deref(), &config.url, &config.namespace)?;
    let planned = match command {
        Command::Read(args) => return read::run(config, &mut session, args).await,
        Command::List(args) => return list::run(config, &mut session, args).await,
        Command::Write(args) => write::write(args, &session.state)?,
        Command::Edit(args) => write::edit(args, &session.state)?,
        Command::Regex(args) => write::regex(args, &session.state)?,
        Command::Patch(args) => write::patch(args, &session.state)?,
        Command::Mv(args) => write::mv(args, &session.state)?,
        Command::MvDir(args) => write::mv_dir(args, &session.state)?,
        Command::Rm(args) => write::rm(args, &session.state)?,
        Command::Commit(args) => commit::from_stdin(args, &session.state)?,
    };
    commit::send(config, &mut session, planned).await
}

async fn connect(config: &Config) -> Result<Client, CliError> {
    Ok(Client::connect(&config.url, &config.namespace, &config.token).await?)
}

/// Prints one JSON document on stdout.
fn print_json<T: Serialize>(value: &T) -> Result<(), CliError> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| CliError::Io(format!("cannot print the result: {error}")))?;
    println!("{text}");
    Ok(())
}
