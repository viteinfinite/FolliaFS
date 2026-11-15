//! Connection settings, from the environment with flag overrides.
//!
//! The token is read only from `FOLLIA_TOKEN`, never from a flag (flags show
//! up in process listings and shell history), and is never printed.

use std::path::PathBuf;

use crate::cli::Cli;
use crate::exit::CliError;

pub struct Config {
    pub url: String,
    pub namespace: String,
    pub token: String,
    pub session: Option<PathBuf>,
}

impl Config {
    pub fn from_cli(cli: &Cli) -> Result<Config, CliError> {
        let token = std::env::var("FOLLIA_TOKEN").unwrap_or_default();
        Config::new(cli, token)
    }

    fn new(cli: &Cli, token: String) -> Result<Config, CliError> {
        if token.is_empty() {
            return Err(CliError::Usage("set FOLLIA_TOKEN".into()));
        }
        let namespace = match &cli.namespace {
            Some(namespace) if !namespace.is_empty() => namespace.clone(),
            _ => return Err(CliError::Usage("set FOLLIA_NS (or pass --ns)".into())),
        };
        Ok(Config {
            url: cli.url.clone(),
            namespace,
            token,
            session: cli
                .session
                .clone()
                .filter(|path| !path.is_empty())
                .map(PathBuf::from),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::Parser;

    #[test]
    fn token_and_namespace_are_required() {
        let cli = Cli::try_parse_from(["follia", "--ns", "demo", "list"]).unwrap();
        assert!(matches!(
            Config::new(&cli, String::new()),
            Err(CliError::Usage(_))
        ));

        let cli = Cli::try_parse_from(["follia", "--ns", "", "list"]).unwrap();
        assert!(matches!(
            Config::new(&cli, "t".into()),
            Err(CliError::Usage(_))
        ));

        let cli =
            Cli::try_parse_from(["follia", "list", "--ns", "demo", "--url", "ws://x"]).unwrap();
        let config = Config::new(&cli, "t".into()).unwrap();
        assert_eq!(config.namespace, "demo");
        assert_eq!(config.url, "ws://x");

        let cli = Cli::try_parse_from(["follia", "--ns", "demo", "--session", "", "list"]).unwrap();
        assert!(Config::new(&cli, "t".into()).unwrap().session.is_none());
    }
}
