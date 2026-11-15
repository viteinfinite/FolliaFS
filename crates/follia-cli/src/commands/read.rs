//! `follia read <path>...` and `follia read --raw <path>`.

use std::io::Write;

use follia_client::ReadFile;
use follia_core::FolliaError;
use serde_json::json;

use super::{connect, print_json};
use crate::cli::ReadArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(config: &Config, session: &mut Session, args: ReadArgs) -> Result<(), CliError> {
    if args.raw && args.paths.len() != 1 {
        return Err(CliError::Usage("--raw reads exactly one path".into()));
    }
    let client = connect(config).await?;
    let result = client.read(&args.paths).await;
    client.close().await;
    let result = result?;

    session.state.record_read(&result);
    session.save()?;

    if !args.raw {
        return print_json(&result);
    }
    match &result.files[..] {
        [ReadFile::Live {
            path,
            version,
            content_hash,
            content,
        }] => {
            let header = json!({ "path": path, "version": version, "content_hash": content_hash });
            eprintln!("{header}");
            let mut stdout = std::io::stdout().lock();
            stdout
                .write_all(content.as_bytes())
                .and_then(|()| stdout.flush())
                .map_err(|error| CliError::Io(format!("cannot write stdout: {error}")))
        }
        [missing] => Err(CliError::Rejected {
            error: FolliaError::NotFound {
                path: missing.path().to_string(),
            },
            hint: None,
        }),
        _ => Err(CliError::Client(follia_client::ClientError::Protocol(
            "read returned a different number of files than asked".into(),
        ))),
    }
}
