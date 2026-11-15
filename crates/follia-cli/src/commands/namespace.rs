//! `follia namespace create`: creates FOLLIA_NS with a static admin token
//! (`POST /v1/ns/<ns>/_admin/create`). Safe to rerun: an existing namespace
//! is reported with `"created": false`.

use super::print_json;
use crate::cli::NamespaceCommand;
use crate::config::Config;
use crate::exit::CliError;

pub async fn run(config: &Config, command: NamespaceCommand) -> Result<(), CliError> {
    match command {
        NamespaceCommand::Create => {
            let created =
                follia_client::create_namespace(&config.url, &config.namespace, &config.token)
                    .await?;
            print_json(&created)
        }
    }
}
