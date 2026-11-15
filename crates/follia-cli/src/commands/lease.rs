//! `follia lease PATH [--ttl SECS]`, `follia release PATH` and
//! `follia leases [PREFIX]`: advisory leases (spec "Operations and
//! protocol" → lease).
//!
//! A lease says "I am editing this path" and never blocks a commit. When
//! someone else holds it, `lease` prints `"granted": false` with their
//! name and expiry and still exits 0: it is information, not an error.
//! Leases from the CLI are never bound to the connection (it closes right
//! after the command); they end at their expiry or on `release`. Nothing
//! is recorded in the session file.

use follia_client::LeaseRequest;

use super::{connect, print_json};
use crate::cli::{LeaseArgs, LeasesArgs, ReleaseArgs};
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn lease(
    config: &Config,
    session: &mut Session,
    args: LeaseArgs,
) -> Result<(), CliError> {
    let request = LeaseRequest {
        path: args.path,
        ttl_seconds: Some(args.ttl),
        bind_to_connection: false,
    };
    let client = connect(config, session).await?;
    let result = client.lease(&request).await;
    client.close().await;
    print_json(&result?)
}

pub async fn release(
    config: &Config,
    session: &mut Session,
    args: ReleaseArgs,
) -> Result<(), CliError> {
    let client = connect(config, session).await?;
    let result = client.release(&args.path).await;
    client.close().await;
    print_json(&result?)
}

pub async fn leases(
    config: &Config,
    session: &mut Session,
    args: LeasesArgs,
) -> Result<(), CliError> {
    let prefix = args.prefix.unwrap_or_default();
    let client = connect(config, session).await?;
    let result = client.leases(&prefix).await;
    client.close().await;
    print_json(&result?)
}
