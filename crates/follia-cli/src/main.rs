//! `follia`: the Follia command line for shell agents, humans and scripts.

mod cli;
mod commands;
mod config;
mod exit;
mod input;
mod mcp;
mod session;
mod working_copy;

use std::process::ExitCode;
use std::time::Duration;

use clap::Parser;
use follia_client::ClientError;

use crate::cli::{Cli, Command};
use crate::config::Config;
use crate::exit::{CliError, EXIT_OK};

/// Longest a command may wait on the server. A commit that times out may
/// still have landed; the session is not updated, so the agent reads again.
/// `watch` runs until it is stopped, so it has no timeout; the working-copy
/// commands (`clone`, `pull`, ...) may transfer a whole namespace, so they
/// time each request instead.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(60);

fn main() -> ExitCode {
    let cli = Cli::parse();
    if matches!(cli.command, Command::Mcp) {
        return serve_mcp(&cli);
    }
    match run(cli) {
        Ok(()) => ExitCode::from(EXIT_OK),
        Err(error) => {
            if !error.is_reported() {
                println!(
                    "{}",
                    serde_json::to_string_pretty(&error.to_json()).unwrap_or_default()
                );
            }
            eprintln!("{}", error.hint());
            ExitCode::from(error.exit_code())
        }
    }
}

fn run(cli: Cli) -> Result<(), CliError> {
    if working_copy::handles(&cli.command) {
        return new_runtime()?.block_on(working_copy::run(cli.command, &cli.url));
    }
    let config = Config::from_cli(&cli)?;
    let runtime = new_runtime()?;
    let runs_forever = matches!(cli.command, Command::Watch(_));
    runtime.block_on(async {
        if runs_forever {
            return commands::run(cli.command, &config).await;
        }
        match tokio::time::timeout(COMMAND_TIMEOUT, commands::run(cli.command, &config)).await {
            Ok(outcome) => outcome,
            Err(_) => Err(CliError::Client(ClientError::Transport(format!(
                "no reply within {} s",
                COMMAND_TIMEOUT.as_secs()
            )))),
        }
    })
}

/// `follia mcp`: stdout carries protocol messages only, so a startup error
/// (no token, no namespace) goes to stderr, where hosts log it.
fn serve_mcp(cli: &Cli) -> ExitCode {
    let outcome =
        Config::from_cli(cli).and_then(|config| new_runtime()?.block_on(mcp::serve(config)));
    match outcome {
        Ok(()) => ExitCode::from(EXIT_OK),
        Err(error) => {
            eprintln!("{}", error.hint());
            ExitCode::from(error.exit_code())
        }
    }
}

fn new_runtime() -> Result<tokio::runtime::Runtime, CliError> {
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| CliError::Io(format!("cannot start the runtime: {error}")))
}
