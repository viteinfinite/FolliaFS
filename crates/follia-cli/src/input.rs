//! What commands take on stdin: file content byte for byte, or small JSON
//! documents, so multi-line text never needs shell quoting.

use std::io::Read;

use follia_core::CommitInput;
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;

use crate::exit::CliError;

/// `follia edit` stdin: `{"old": "...", "new": "..."}`.
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditInput {
    pub old: String,
    pub new: String,
}

/// `follia regex` stdin: `{"pattern", "replacement", "expect_matches"?}`.
#[derive(Debug, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegexInput {
    pub pattern: String,
    pub replacement: String,
    #[serde(default)]
    pub expect_matches: Option<usize>,
}

/// All of stdin as UTF-8 text, unchanged (no trimming, no newline added).
pub fn read_stdin() -> Result<String, CliError> {
    let mut bytes = Vec::new();
    std::io::stdin()
        .read_to_end(&mut bytes)
        .map_err(|error| CliError::Io(format!("cannot read stdin: {error}")))?;
    text_from_bytes(bytes)
}

fn text_from_bytes(bytes: Vec<u8>) -> Result<String, CliError> {
    String::from_utf8(bytes)
        .map_err(|_| CliError::invalid("stdin is not valid UTF-8; Follia stores text files"))
}

pub fn parse_edit(text: &str) -> Result<EditInput, CliError> {
    parse_json(
        text,
        r#"edit expects {"old": "...", "new": "..."} on stdin"#,
    )
}

pub fn parse_regex(text: &str) -> Result<RegexInput, CliError> {
    parse_json(
        text,
        r#"regex expects {"pattern": "...", "replacement": "...", "expect_matches"?: N} on stdin"#,
    )
}

/// A JSON Patch: an array of operations.
pub fn parse_patch(text: &str) -> Result<Value, CliError> {
    let patch: Value = parse_json(text, "patch expects a JSON Patch array on stdin")?;
    if !patch.is_array() {
        return Err(CliError::invalid(
            "patch expects a JSON Patch array on stdin",
        ));
    }
    Ok(patch)
}

/// `follia commit` stdin: `{"ops", "reads"?, "folders"?, "message"?}`.
pub fn parse_commit(text: &str) -> Result<CommitInput, CliError> {
    parse_json(
        text,
        r#"commit expects {"ops": [...], "reads"?: [...], "folders"?: [...], "message"?: "..."} on stdin"#,
    )
}

fn parse_json<T: DeserializeOwned>(text: &str, usage: &str) -> Result<T, CliError> {
    serde_json::from_str(text).map_err(|error| CliError::invalid(format!("{usage}: {error}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use follia_core::{Expect, Op};

    #[test]
    fn edit_keeps_multi_line_text_exactly() {
        let input =
            parse_edit(r#"{"old": "a \"quoted\"\n`tick` $HOME\n", "new": "b\r\n"}"#).unwrap();
        assert_eq!(input.old, "a \"quoted\"\n`tick` $HOME\n");
        assert_eq!(input.new, "b\r\n");
    }

    #[test]
    fn edit_rejects_other_shapes() {
        for text in [
            r#"{"old": "a"}"#,
            r#"{"old": "a", "new": "b", "x": 1}"#,
            "old new",
            "",
        ] {
            assert_eq!(parse_edit(text).unwrap_err().exit_code(), 4, "{text}");
        }
    }

    #[test]
    fn regex_reads_optional_expect_matches() {
        let input = parse_regex(r#"{"pattern": "a+", "replacement": "$1"}"#).unwrap();
        assert_eq!(input.expect_matches, None);
        let input =
            parse_regex(r#"{"pattern": "a+", "replacement": "b", "expect_matches": 2}"#).unwrap();
        assert_eq!(input.expect_matches, Some(2));
        assert!(parse_regex(r#"{"pattern": "a"}"#).is_err());
    }

    #[test]
    fn patch_must_be_an_array() {
        assert!(parse_patch(r#"[{"op": "add", "path": "/a", "value": 1}]"#).is_ok());
        assert_eq!(parse_patch(r#"{"op": "add"}"#).unwrap_err().exit_code(), 4);
    }

    #[test]
    fn commit_parses_ops_with_and_without_expect() {
        let input = parse_commit(
            r#"{"ops": [{"op": "write", "path": "a", "content": "x"},
                        {"op": "delete", "path": "b", "expect": 2}],
                "message": "m"}"#,
        )
        .unwrap();
        assert!(matches!(input.ops[0], Op::Write { expect: None, .. }));
        assert!(matches!(
            input.ops[1],
            Op::Delete {
                expect: Some(Expect::Version(2)),
                ..
            }
        ));
        assert!(input.reads.is_empty());
        assert_eq!(input.message, "m");
    }

    #[test]
    fn stdin_text_must_be_utf8_and_is_kept_exactly() {
        assert_eq!(text_from_bytes(b"a\n\n".to_vec()).unwrap(), "a\n\n");
        assert_eq!(text_from_bytes(vec![0xff]).unwrap_err().exit_code(), 4);
    }
}
