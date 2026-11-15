//! Path globs: which paths a token may see and change ("Security,
//! permissions and tenancy" → tokens scoped to path globs), and which files a
//! validation rule applies to.
//!
//! A glob is written like a normalized path, segment by segment:
//! - `**` (a whole segment) matches zero or more segments;
//! - `*` inside a segment matches any characters except `/`;
//! - everything else is literal (no `?`, no character classes, no escapes).
//!
//! `**` matches every path, `talks/**` every path under `talks/`,
//! `data/*.json` the JSON files directly in `data/`.

use crate::error::FolliaError;
use crate::path::normalize_path;

/// The glob that matches every path: the default scope of a token.
pub const ALL_PATHS: &str = "**";

/// Checks and normalizes a glob: it must be a valid path (Unicode NFC,
/// relative, no `.` or `..` segments, length caps), and `**` must be a whole
/// segment.
pub fn normalize_glob(raw: &str) -> Result<String, FolliaError> {
    let glob = normalize_path(raw).map_err(|_| bad_glob(raw, "a glob must be a valid path"))?;
    for segment in glob.split('/') {
        if segment.contains("**") && segment != "**" {
            return Err(bad_glob(
                raw,
                "`**` must be a whole segment, as in `a/**/b`",
            ));
        }
    }
    Ok(glob)
}

/// True when `path` (normalized) matches `glob` (normalized).
pub fn glob_matches(glob: &str, path: &str) -> bool {
    let glob_segments: Vec<&str> = glob.split('/').collect();
    let path_segments: Vec<&str> = path.split('/').collect();
    segments_match(&glob_segments, &path_segments)
}

/// True when `path` matches at least one of `globs`.
pub fn any_glob_matches(globs: &[String], path: &str) -> bool {
    globs.iter().any(|glob| glob_matches(glob, path))
}

/// True when every possible path under `prefix` (a normalized prefix ending
/// in `/`, or `""` for the root) matches one of `globs`.
///
/// Conservative: a `false` may be wrong for unusual globs (`*/**` does cover
/// the root), so callers use it only to take a shortcut, never to grant
/// access; every path is still checked with [`any_glob_matches`].
pub fn globs_cover_prefix(globs: &[String], prefix: &str) -> bool {
    let prefix_segments: Vec<&str> = prefix.split('/').filter(|s| !s.is_empty()).collect();
    globs
        .iter()
        .any(|glob| glob_covers_prefix(glob, &prefix_segments))
}

/// A glob that ends in `**` covers a prefix when it matches the prefix's
/// segments: the final `**` then also absorbs whatever follows them.
fn glob_covers_prefix(glob: &str, prefix_segments: &[&str]) -> bool {
    let segments: Vec<&str> = glob.split('/').collect();
    segments.last() == Some(&"**") && segments_match(&segments, prefix_segments)
}

/// Whether the glob segments match the path segments, all of them.
///
/// Dynamic programming over the path: `reachable[j]` says the glob segments
/// seen so far can match the first `j` path segments. Linear in the number
/// of glob segments times path segments, whatever the number of `**`.
fn segments_match(glob: &[&str], path: &[&str]) -> bool {
    let mut reachable = vec![false; path.len() + 1];
    reachable[0] = true;
    for segment in glob {
        let mut next = vec![false; path.len() + 1];
        if *segment == "**" {
            // Zero or more segments: once a position is reachable, so is
            // every later one.
            let mut seen = false;
            for j in 0..=path.len() {
                seen |= reachable[j];
                next[j] = seen;
            }
        } else {
            for j in 0..path.len() {
                if reachable[j] && segment_matches(segment, path[j]) {
                    next[j + 1] = true;
                }
            }
        }
        reachable = next;
    }
    reachable[path.len()]
}

/// Whether one glob segment (literal text and `*`) matches one path segment.
///
/// The parts between `*`s must appear in order: the first at the start, the
/// last at the end, the others anywhere in between (leftmost match first,
/// which is enough for patterns without other wildcards).
fn segment_matches(pattern: &str, text: &str) -> bool {
    let parts: Vec<&str> = pattern.split('*').collect();
    if parts.len() == 1 {
        return pattern == text;
    }
    let first = parts[0];
    let last = parts[parts.len() - 1];
    if text.len() < first.len() + last.len() || !text.starts_with(first) || !text.ends_with(last) {
        return false;
    }
    let mut middle = &text[first.len()..text.len() - last.len()];
    for part in &parts[1..parts.len() - 1] {
        match middle.find(part) {
            Some(index) => middle = &middle[index + part.len()..],
            None => return false,
        }
    }
    true
}

fn bad_glob(raw: &str, reason: &str) -> FolliaError {
    FolliaError::Invalid {
        message: format!("invalid path glob {raw:?}: {reason}"),
        details: vec![reason.to_string()],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn globs(list: &[&str]) -> Vec<String> {
        list.iter().map(|glob| glob.to_string()).collect()
    }

    #[test]
    fn double_star_matches_everything() {
        for path in ["a", "a/b", "talks/2026/x.md", ".follia/rules.json"] {
            assert!(glob_matches("**", path), "{path}");
        }
    }

    #[test]
    fn literal_globs_match_only_themselves() {
        assert!(glob_matches("data/prices.json", "data/prices.json"));
        assert!(!glob_matches("data/prices.json", "data/prices.jsonx"));
        assert!(!glob_matches("data/prices.json", "data"));
        assert!(!glob_matches("data", "data/prices.json"));
    }

    #[test]
    fn star_stays_within_one_segment() {
        assert!(glob_matches("data/*.json", "data/prices.json"));
        assert!(glob_matches("data/*.json", "data/.json"));
        assert!(!glob_matches("data/*.json", "data/sub/prices.json"));
        assert!(!glob_matches("data/*.json", "data/prices.md"));
        assert!(glob_matches("*", "readme.md"));
        assert!(!glob_matches("*", "a/b"));
        assert!(glob_matches("a*b*c", "abc"));
        assert!(glob_matches("a*b*c", "aXbYc"));
        assert!(!glob_matches("a*b*c", "aXcYb"));
        assert!(!glob_matches("ab*ba", "aba"));
    }

    #[test]
    fn double_star_spans_segments() {
        assert!(glob_matches("talks/**", "talks/a.md"));
        assert!(glob_matches("talks/**", "talks/2026/a.md"));
        assert!(!glob_matches("talks/**", "talksx/a.md"));
        // `**` may match zero segments.
        assert!(glob_matches("talks/**/a.md", "talks/a.md"));
        assert!(glob_matches("talks/**/a.md", "talks/x/y/a.md"));
        assert!(glob_matches("**/*.json", "data/prices.json"));
        assert!(glob_matches("**/*.json", "prices.json"));
        assert!(!glob_matches("**/*.json", "prices.md"));
        assert!(glob_matches("a/**/**/b", "a/b"));
    }

    #[test]
    fn many_double_stars_stay_fast() {
        let glob = vec!["**"; 50].join("/") + "/z";
        let path = vec!["a"; 500].join("/");
        assert!(!glob_matches(&glob, &path));
    }

    #[test]
    fn any_of_several_globs() {
        let scope = globs(&["talks/**", "data/*.json"]);
        assert!(any_glob_matches(&scope, "talks/a.md"));
        assert!(any_glob_matches(&scope, "data/prices.json"));
        assert!(!any_glob_matches(&scope, "deck/index.html"));
        assert!(!any_glob_matches(&[], "a"));
    }

    #[test]
    fn coverage_of_prefixes() {
        assert!(globs_cover_prefix(&globs(&["**"]), ""));
        assert!(globs_cover_prefix(&globs(&["**"]), "a/b/"));
        assert!(globs_cover_prefix(&globs(&["talks/**"]), "talks/"));
        assert!(globs_cover_prefix(&globs(&["talks/**"]), "talks/2026/"));
        assert!(!globs_cover_prefix(&globs(&["talks/**"]), ""));
        assert!(!globs_cover_prefix(&globs(&["talks/**"]), "deck/"));
        assert!(!globs_cover_prefix(&globs(&["talks/*.md"]), "talks/"));
        assert!(globs_cover_prefix(&globs(&["*/drafts/**"]), "x/drafts/"));
        assert!(!globs_cover_prefix(&globs(&["*/drafts/**"]), "x/"));
        assert!(globs_cover_prefix(
            &globs(&["deck/**", "talks/**"]),
            "talks/"
        ));
    }

    #[test]
    fn globs_are_normalized_and_checked() {
        assert_eq!(normalize_glob("talks/**").unwrap(), "talks/**");
        assert_eq!(normalize_glob("cafe\u{301}/*").unwrap(), "caf\u{e9}/*");
        for bad in ["", "/a", "a//b", "../a", "a/../b", "a**", "**b/c", "a/**x"] {
            assert_eq!(
                normalize_glob(bad).unwrap_err().code(),
                "invalid",
                "{bad:?}"
            );
        }
    }
}
