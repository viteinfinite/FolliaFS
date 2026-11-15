//! `follia list [prefix]`.

use super::{connect, print_json};
use crate::cli::ListArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(config: &Config, session: &mut Session, args: ListArgs) -> Result<(), CliError> {
    let client = connect(config, session).await?;
    let result = client.list(args.prefix.as_deref().unwrap_or("")).await;
    client.close().await;
    let result = result?;

    session.state.record_list(&result);
    session.save()?;
    print_json(&result)
}
