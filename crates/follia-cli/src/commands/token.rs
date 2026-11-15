//! `follia token create|list|revoke`: the namespace's issued tokens, for
//! admin tokens only (a non-admin token exits 5).
//!
//! `create` prints the new token as JSON on stdout, secret included: the
//! only time the server returns it. Nothing about tokens is recorded in the
//! session file.

use follia_client::{ClientError, TokenCreateRequest};
use serde::Serialize;

use super::{connect, print_json};
use crate::cli::{TokenCommand, TokenCreateArgs};
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

/// The glob every token covers unless `--path` narrows it.
const ALL_PATHS: &str = "**";

pub async fn run(
    config: &Config,
    session: &mut Session,
    command: TokenCommand,
) -> Result<(), CliError> {
    let client = connect(config, session).await?;
    let printed = match command {
        TokenCommand::Create(args) => print_reply(client.token_create(&create_request(args)).await),
        TokenCommand::List => print_reply(client.token_list().await),
        TokenCommand::Revoke(args) => print_reply(client.token_revoke(&args.id).await),
    };
    client.close().await;
    printed
}

/// Prints a successful reply as JSON; an error is reported by the caller.
fn print_reply<T: Serialize>(reply: Result<T, ClientError>) -> Result<(), CliError> {
    print_json(&reply?)
}

fn create_request(args: TokenCreateArgs) -> TokenCreateRequest {
    let paths = if args.paths.is_empty() {
        vec![ALL_PATHS.to_string()]
    } else {
        args.paths
    };
    TokenCreateRequest {
        name: args.name,
        kind: args.kind.as_str().to_string(),
        access: if args.read_only { "read" } else { "write" }.to_string(),
        paths,
        admin: args.admin,
        expires_in: args.expires_in,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cli::TokenKind;

    fn args() -> TokenCreateArgs {
        TokenCreateArgs {
            name: "bot".into(),
            kind: TokenKind::Backend,
            read_only: false,
            paths: Vec::new(),
            admin: false,
            expires_in: 60,
        }
    }

    #[test]
    fn defaults_to_write_access_on_every_path() {
        let request = create_request(args());
        assert_eq!(request.paths, ["**"]);
        assert_eq!(request.access, "write");
        assert_eq!(request.kind, "backend");
        assert_eq!(request.expires_in, 60);
    }

    #[test]
    fn read_only_and_paths_are_passed_on() {
        let request = create_request(TokenCreateArgs {
            read_only: true,
            paths: vec!["talks/**".into()],
            ..args()
        });
        assert_eq!(request.access, "read");
        assert_eq!(request.paths, ["talks/**"]);
    }
}
