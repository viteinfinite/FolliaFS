//! Working copies (UC4): `follia clone`, `pull`, `push`, `status` and
//! `resolve`. A clone is a plain folder you edit in any editor, plus a
//! `.follia-clone/` folder recording, per file, the server version it is
//! based on and its content hash.
//!
//! - `push` commits every local change in one commit, each write based on
//!   its recorded version (`absent` for new files). The server wins: if any
//!   of those files changed on the server, nothing is committed (exit 3).
//! - `pull` updates the files you did not change and never overwrites one
//!   you did; when the server changed it too, the server's copy goes to
//!   `.follia-clone/theirs/` and the file is a conflict until `resolve`.
//!
//! These commands use no session file and ignore FOLLIA_NS: the namespace
//! comes from `clone`'s argument, then from the clone's metadata.

mod clone;
mod disk;
mod fetch;
mod ignore;
mod plan;
mod pull;
mod push;
mod resolve;
mod scan;
mod state;
mod status;

use std::path::{Path, PathBuf};

use follia_client::Client;
use serde::Serialize;

use crate::cli::{Command, WorkingCopyArgs};
use crate::config::Config;
use crate::exit::CliError;

use self::fetch::timed;
use self::ignore::IgnoreRules;
use self::state::{WorkingCopy, META_DIR, THEIRS_DIR};

/// True for the commands this module runs.
pub fn handles(command: &Command) -> bool {
    matches!(
        command,
        Command::Clone(_)
            | Command::Push(_)
            | Command::Pull(_)
            | Command::Status(_)
            | Command::Resolve(_)
    )
}

/// Runs a working-copy command; `url` is used by `clone` only (the others
/// use the server the clone came from).
pub async fn run(command: Command, url: &str) -> Result<(), CliError> {
    match command {
        Command::Clone(args) => clone::run(url, args).await,
        Command::Push(args) => push::run(open(&args.working_copy)?, args.message).await,
        Command::Pull(args) => pull::run(open(&args)?).await,
        Command::Status(args) => status::run(open(&args)?),
        Command::Resolve(args) => resolve::run(open(&args.working_copy)?, &args.paths),
        _ => unreachable!("only working-copy commands are routed here"),
    }
}

fn open(args: &WorkingCopyArgs) -> Result<WorkingCopy, CliError> {
    let start = args.dir.clone().unwrap_or_else(|| PathBuf::from("."));
    WorkingCopy::open(&start)
}

/// Connects to the clone's server and namespace with FOLLIA_TOKEN.
async fn connect(url: &str, namespace: &str) -> Result<Client, CliError> {
    let config = Config::for_namespace(url, namespace)?;
    timed(Client::connect(
        &config.url,
        &config.namespace,
        &config.token,
    ))
    .await
}

/// The clone's ignore rules; none when the file is missing.
fn ignore_rules(copy: &WorkingCopy) -> IgnoreRules {
    let text = std::fs::read_to_string(copy.ignore_file()).unwrap_or_default();
    IgnoreRules::parse(&text)
}

/// Where `pull` saves the server's copy of a conflicting file, as shown
/// to the user (relative to the clone's root).
fn theirs_display_path(local: &str) -> String {
    format!("{META_DIR}/{THEIRS_DIR}/{local}")
}

/// Prints one JSON document on stdout.
fn print_json<T: Serialize>(value: &T) -> Result<(), CliError> {
    let text = serde_json::to_string_pretty(value)
        .map_err(|error| CliError::Io(format!("cannot print the result: {error}")))?;
    println!("{text}");
    Ok(())
}

/// Prints the report, then fails with `exit_code` and `hint` unless it is 0.
fn finish<T: Serialize>(report: &T, exit_code: u8, hint: String) -> Result<(), CliError> {
    print_json(report)?;
    if exit_code == crate::exit::EXIT_OK {
        return Ok(());
    }
    Err(CliError::Reported { exit_code, hint })
}

fn display(path: &Path) -> String {
    path.display().to_string()
}
