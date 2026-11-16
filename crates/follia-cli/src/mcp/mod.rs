//! `follia mcp`: a local MCP server over stdio (JSON-RPC 2.0, one message
//! per line) for hosts that launch local processes but give the model no
//! shell. Its tools mirror the CLI commands and follow the same session
//! rules, kept in memory for the life of the process; requests go over one
//! persistent WebSocket.
//!
//! stdout carries protocol messages only; logs go to stderr, and never
//! contain the token or file contents.

mod args;
mod connection;
mod jsonrpc;
mod notices;
mod results;
mod server;
mod tools;

use std::io::Write;

use serde_json::Value;
use tokio::io::{AsyncBufReadExt, BufReader};

use crate::config::Config;
use crate::exit::CliError;
use server::Server;

/// Serves until stdin closes (the host stopped the server).
pub async fn serve(config: Config) -> Result<(), CliError> {
    if config.session.is_some() {
        eprintln!("follia mcp: FOLLIA_SESSION is ignored; the session is kept in memory");
    }
    eprintln!(
        "follia mcp: serving namespace {} at {}",
        config.namespace, config.url
    );
    let mut server = Server::new(config);
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Some(line) = lines
        .next_line()
        .await
        .map_err(|error| CliError::Io(format!("cannot read stdin: {error}")))?
    {
        if line.trim().is_empty() {
            continue;
        }
        if let Some(reply) = server.handle_line(&line).await {
            write_message(&reply)?;
        }
    }
    server.close().await;
    Ok(())
}

/// One message on one line: serde_json escapes newlines inside strings.
fn write_message(message: &Value) -> Result<(), CliError> {
    let mut stdout = std::io::stdout().lock();
    serde_json::to_writer(&mut stdout, message)
        .map_err(std::io::Error::from)
        .and_then(|()| stdout.write_all(b"\n"))
        .and_then(|()| stdout.flush())
        .map_err(|error| CliError::Io(format!("cannot write stdout: {error}")))
}
