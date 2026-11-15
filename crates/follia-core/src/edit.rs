//! Exact `str_replace` edits (the `edit` operation).

use crate::error::FolliaError;

/// Replaces the single occurrence of `old` with `new`.
///
/// `old` must be non-empty and occur exactly once ("Operations and protocol":
/// `edit` — `old` must match once). Overlapping occurrences count as
/// ambiguous: `"aa"` in `"aaa"` is reported as two matches.
pub fn str_replace(content: &str, old: &str, new: &str) -> Result<String, FolliaError> {
    if old.is_empty() {
        return Err(FolliaError::invalid("edit: `old` must not be empty"));
    }
    let found = count_matches(content, old);
    if found != 1 {
        return Err(FolliaError::MatchCount {
            path: String::new(),
            expected: Some(1),
            found,
        });
    }
    Ok(content.replacen(old, new, 1))
}

/// Counts non-overlapping occurrences, then reports a single match as two if
/// a second, overlapping occurrence starts inside it. Linear in `content`.
fn count_matches(content: &str, needle: &str) -> usize {
    let count = content.matches(needle).count();
    if count != 1 {
        return count;
    }
    let first = content.find(needle).unwrap_or(0);
    let next_char = content[first..].chars().next().map_or(1, char::len_utf8);
    if content[first + next_char..].contains(needle) {
        2
    } else {
        1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn replaces_the_single_match() {
        assert_eq!(
            str_replace("hello world", "world", "there").unwrap(),
            "hello there"
        );
    }

    #[test]
    fn zero_matches_is_match_count() {
        let err = str_replace("hello", "bye", "x").unwrap_err();
        assert_eq!(
            err,
            FolliaError::MatchCount {
                path: String::new(),
                expected: Some(1),
                found: 0
            }
        );
    }

    #[test]
    fn two_matches_is_match_count() {
        let err = str_replace("a b a", "a", "x").unwrap_err();
        assert!(matches!(err, FolliaError::MatchCount { found: 2, .. }));
    }

    #[test]
    fn overlapping_matches_are_ambiguous() {
        let err = str_replace("aaa", "aa", "x").unwrap_err();
        assert!(matches!(err, FolliaError::MatchCount { found: 2, .. }));
    }

    #[test]
    fn empty_old_is_invalid() {
        assert_eq!(str_replace("abc", "", "x").unwrap_err().code(), "invalid");
    }

    #[test]
    fn handles_multibyte_text() {
        assert_eq!(
            str_replace("città è bella", "è", "e'").unwrap(),
            "città e' bella"
        );
    }
}
