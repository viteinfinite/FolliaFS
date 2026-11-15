//! Regex replacement (the `regex_replace` operation), linear-time only.
//!
//! Implements "Security, permissions and tenancy" → regex safety: the `regex`
//! crate (no backtracking) with caps on pattern size, compiled size and
//! match count.

use regex::RegexBuilder;

use crate::error::FolliaError;

/// Maximum pattern length, in bytes.
pub const MAX_PATTERN_BYTES: usize = 4096;
/// Maximum compiled program size, in bytes.
pub const MAX_COMPILED_BYTES: usize = 1 << 20;
/// Maximum lazy DFA cache size, in bytes.
pub const MAX_DFA_BYTES: usize = 2 << 20;
/// Maximum number of matches in one replacement.
pub const MAX_MATCHES: usize = 10_000;

/// Replaces every match of `pattern` with `replacement` (regex crate syntax:
/// `$1`, `${name}`) and returns the new content with the match count.
///
/// With `expect_matches: Some(n)`, any other count fails with `match_count`.
/// With `None`, zero matches fails with `match_count`.
pub fn regex_replace(
    content: &str,
    pattern: &str,
    replacement: &str,
    expect_matches: Option<usize>,
) -> Result<(String, usize), FolliaError> {
    if pattern.len() > MAX_PATTERN_BYTES {
        return Err(FolliaError::too_large(format!(
            "regex pattern is longer than {MAX_PATTERN_BYTES} bytes"
        )));
    }
    let regex = RegexBuilder::new(pattern)
        .size_limit(MAX_COMPILED_BYTES)
        .dfa_size_limit(MAX_DFA_BYTES)
        .build()
        .map_err(compile_error)?;

    let found = regex.find_iter(content).take(MAX_MATCHES + 1).count();
    if found > MAX_MATCHES {
        return Err(FolliaError::too_large(format!(
            "regex matched more than {MAX_MATCHES} times"
        )));
    }
    let count_ok = match expect_matches {
        Some(expected) => found == expected,
        None => found > 0,
    };
    if !count_ok {
        return Err(FolliaError::MatchCount {
            path: String::new(),
            expected: expect_matches,
            found,
        });
    }

    let replaced = regex.replace_all(content, replacement).into_owned();
    Ok((replaced, found))
}

fn compile_error(err: regex::Error) -> FolliaError {
    match err {
        regex::Error::CompiledTooBig(limit) => {
            FolliaError::too_large(format!("compiled regex exceeds {limit} bytes"))
        }
        other => FolliaError::Invalid {
            message: "invalid regex pattern".to_string(),
            details: vec![other.to_string()],
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_all_matches_with_captures() {
        let (out, n) = regex_replace("a1 b2 c3", r"([a-z])(\d)", "$2$1", None).unwrap();
        assert_eq!(out, "1a 2b 3c");
        assert_eq!(n, 3);
    }

    #[test]
    fn named_groups() {
        let (out, _) = regex_replace("v=1", r"v=(?P<num>\d)", "version=${num}", Some(1)).unwrap();
        assert_eq!(out, "version=1");
    }

    #[test]
    fn expected_count_mismatch() {
        let err = regex_replace("a a", "a", "b", Some(1)).unwrap_err();
        assert_eq!(
            err,
            FolliaError::MatchCount {
                path: String::new(),
                expected: Some(1),
                found: 2
            }
        );
    }

    #[test]
    fn zero_matches_without_expectation() {
        let err = regex_replace("abc", "z", "y", None).unwrap_err();
        assert_eq!(
            err,
            FolliaError::MatchCount {
                path: String::new(),
                expected: None,
                found: 0
            }
        );
    }

    #[test]
    fn zero_matches_when_expected_zero_is_ok() {
        let (out, n) = regex_replace("abc", "z", "y", Some(0)).unwrap();
        assert_eq!((out.as_str(), n), ("abc", 0));
    }

    #[test]
    fn bad_pattern_is_invalid() {
        assert_eq!(
            regex_replace("x", "(", "", None).unwrap_err().code(),
            "invalid"
        );
    }

    #[test]
    fn backreferences_are_not_supported() {
        assert_eq!(
            regex_replace("aa", r"(a)\1", "", None).unwrap_err().code(),
            "invalid"
        );
    }

    #[test]
    fn long_pattern_is_too_large() {
        let pattern = "a".repeat(MAX_PATTERN_BYTES + 1);
        assert_eq!(
            regex_replace("a", &pattern, "", None).unwrap_err().code(),
            "too_large"
        );
    }

    #[test]
    fn huge_compiled_regex_is_too_large() {
        let err = regex_replace("a", r"\w{1000}\w{1000}", "", None).unwrap_err();
        assert_eq!(err.code(), "too_large");
    }

    #[test]
    fn too_many_matches_is_too_large() {
        let content = "a".repeat(MAX_MATCHES + 1);
        assert_eq!(
            regex_replace(&content, "a", "b", None).unwrap_err().code(),
            "too_large"
        );
        let content = "a".repeat(MAX_MATCHES);
        assert!(regex_replace(&content, "a", "b", None).is_ok());
    }
}
