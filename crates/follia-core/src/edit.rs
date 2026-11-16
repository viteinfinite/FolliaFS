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
    let found = edit_match_count(content, old);
    if found != 1 {
        return Err(FolliaError::MatchCount {
            path: String::new(),
            expected: Some(1),
            found,
        });
    }
    Ok(content.replacen(old, new, 1))
}

/// How many times an `edit` anchor matches, as [`str_replace`] counts:
/// non-overlapping occurrences, except that a single match with a second,
/// overlapping occurrence starting inside it counts as two. Linear in
/// `content`. An empty anchor counts as 0 (it is invalid). The writer uses
/// it to decide whether an agent's `edit` can merge into a live session.
pub fn edit_match_count(content: &str, needle: &str) -> usize {
    if needle.is_empty() {
        return 0;
    }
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
    fn match_count_agrees_with_str_replace() {
        assert_eq!(edit_match_count("a b a", "a"), 2);
        assert_eq!(edit_match_count("aaa", "aa"), 2);
        assert_eq!(edit_match_count("hello", "ell"), 1);
        assert_eq!(edit_match_count("hello", "x"), 0);
        assert_eq!(edit_match_count("hello", ""), 0);
    }

    #[test]
    fn handles_multibyte_text() {
        assert_eq!(
            str_replace("città è bella", "è", "e'").unwrap(),
            "città e' bella"
        );
    }
}
