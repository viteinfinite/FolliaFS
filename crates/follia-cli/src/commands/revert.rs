//! `follia revert SEQ [--path P ...] [-m M] [--idempotency-key K]`.
//!
//! A revert is a commit built by the server, so it is sent, retried and
//! recorded exactly like `follia commit`: one resend with the same
//! idempotency key when the connection drops; the new versions are recorded
//! as seen; a conflict clears the read set. The session's read set is not
//! attached (the server sets the revert's preconditions), so a successful
//! revert leaves it as it was.

use follia_client::RevertRequest;

use super::commit::{record_outcome, send_with_retry, CommitCall};
use crate::cli::RevertArgs;
use crate::config::Config;
use crate::exit::CliError;
use crate::session::Session;

pub async fn run(config: &Config, session: &mut Session, args: RevertArgs) -> Result<(), CliError> {
    let request = build_request(args);
    let outcome = send_with_retry(config, session, CommitCall::Revert(&request)).await;
    record_outcome(session, outcome, false)
}

fn build_request(args: RevertArgs) -> RevertRequest {
    let mut request = RevertRequest::new(args.seq);
    if !args.paths.is_empty() {
        request.paths = Some(args.paths);
    }
    request.message = args.message;
    if let Some(key) = args.idempotency_key {
        request.idempotency_key = key;
    }
    request
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn request_uses_the_given_flags() {
        let request = build_request(RevertArgs {
            seq: 5,
            paths: vec!["a.md".into()],
            message: Some("undo".into()),
            idempotency_key: Some("k1".into()),
        });
        assert_eq!(request.seq, 5);
        assert_eq!(request.paths, Some(vec!["a.md".to_string()]));
        assert_eq!(request.message.as_deref(), Some("undo"));
        assert_eq!(request.idempotency_key, "k1");
    }

    #[test]
    fn no_paths_means_the_whole_commit() {
        let request = build_request(RevertArgs {
            seq: 5,
            paths: Vec::new(),
            message: None,
            idempotency_key: None,
        });
        assert_eq!(request.paths, None);
        assert_eq!(request.message, None);
        assert!(!request.idempotency_key.is_empty());
    }
}
