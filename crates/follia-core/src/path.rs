//! Path and prefix normalization ("Security, permissions and tenancy" → path rules).

use unicode_normalization::UnicodeNormalization;

use crate::error::FolliaError;

/// Maximum length of a normalized path, in bytes.
pub const MAX_PATH_BYTES: usize = 1024;
/// Maximum length of one path segment, in bytes.
pub const MAX_SEGMENT_BYTES: usize = 255;
/// Reserved prefix for schemas and config, writable by admins only.
pub const RESERVED_PREFIX: &str = ".follia/";

/// Normalizes a file path: Unicode NFC, relative, no empty, `.` or `..`
/// segments, no backslash, no control characters, at most 1024 bytes in total
/// and 255 bytes per segment.
pub fn normalize_path(raw: &str) -> Result<String, FolliaError> {
    let path: String = raw.nfc().collect();

    if path.is_empty() {
        return Err(bad_path(raw, "path is empty"));
    }
    if path.starts_with('/') {
        return Err(bad_path(raw, "path must be relative"));
    }
    if path.contains('\\') {
        return Err(bad_path(raw, "path must not contain a backslash"));
    }
    if path.chars().any(char::is_control) {
        return Err(bad_path(raw, "path must not contain control characters"));
    }
    if path.len() > MAX_PATH_BYTES {
        return Err(bad_path(raw, "path is longer than 1024 bytes"));
    }
    for segment in path.split('/') {
        check_segment(raw, segment)?;
    }
    Ok(path)
}

/// Normalizes a folder prefix. The result always ends in `/`, except the
/// root prefix, which is the empty string (contract point 3).
///
/// A trailing `/` in the input is optional: `talks` and `talks/` both give `talks/`.
pub fn normalize_prefix(raw: &str) -> Result<String, FolliaError> {
    if raw.is_empty() {
        return Ok(String::new());
    }
    let without_slash = raw.strip_suffix('/').unwrap_or(raw);
    let mut prefix = normalize_path(without_slash)?;
    prefix.push('/');
    Ok(prefix)
}

/// True when the path lives under the reserved `.follia/` prefix, or is
/// `.follia` itself.
pub fn is_reserved(path: &str) -> bool {
    path == ".follia" || path.starts_with(RESERVED_PREFIX)
}

/// True when a normalized path lies under a normalized prefix. Every path is
/// under the root prefix `""`.
pub fn is_under(path: &str, prefix: &str) -> bool {
    path.starts_with(prefix)
}

fn check_segment(raw: &str, segment: &str) -> Result<(), FolliaError> {
    if segment.is_empty() {
        return Err(bad_path(raw, "path has an empty segment"));
    }
    if segment == "." || segment == ".." {
        return Err(bad_path(raw, "path must not contain `.` or `..` segments"));
    }
    if segment.len() > MAX_SEGMENT_BYTES {
        return Err(bad_path(raw, "path segment is longer than 255 bytes"));
    }
    Ok(())
}

fn bad_path(raw: &str, reason: &str) -> FolliaError {
    FolliaError::Invalid {
        message: format!("invalid path {raw:?}: {reason}"),
        details: vec![reason.to_string()],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rejects(raw: &str) {
        let err = normalize_path(raw).unwrap_err();
        assert_eq!(err.code(), "invalid", "{raw:?} should be invalid");
    }

    #[test]
    fn accepts_plain_relative_paths() {
        assert_eq!(normalize_path("talks/a.md").unwrap(), "talks/a.md");
        assert_eq!(normalize_path("a").unwrap(), "a");
        assert_eq!(
            normalize_path(".follia/schema.json").unwrap(),
            ".follia/schema.json"
        );
    }

    #[test]
    fn applies_nfc() {
        // "e" + combining acute accent becomes a single "é".
        assert_eq!(normalize_path("cafe\u{301}.md").unwrap(), "caf\u{e9}.md");
    }

    #[test]
    fn rejects_bad_shapes() {
        rejects("");
        rejects("/etc/passwd");
        rejects("a//b");
        rejects("a/");
        rejects("./a");
        rejects("a/../b");
        rejects("..");
        rejects("a\\b");
        rejects("a\0b");
        rejects("a\nb");
        rejects("a\u{7f}b");
    }

    #[test]
    fn enforces_length_caps() {
        let long_segment = "x".repeat(256);
        rejects(&long_segment);
        assert!(normalize_path(&"x".repeat(255)).is_ok());

        let segment = "y".repeat(200);
        let long_path = [segment.as_str(); 6].join("/");
        assert!(long_path.len() > MAX_PATH_BYTES);
        rejects(&long_path);
    }

    #[test]
    fn prefixes_end_in_slash() {
        assert_eq!(normalize_prefix("").unwrap(), "");
        assert_eq!(normalize_prefix("talks").unwrap(), "talks/");
        assert_eq!(normalize_prefix("talks/").unwrap(), "talks/");
        assert_eq!(normalize_prefix("a/b/").unwrap(), "a/b/");
        assert!(normalize_prefix("/").is_err());
        assert!(normalize_prefix("a//").is_err());
        assert!(normalize_prefix("../").is_err());
    }

    #[test]
    fn reserved_paths() {
        assert!(is_reserved(".follia/schema.json"));
        assert!(is_reserved(".follia"));
        assert!(!is_reserved(".foliage/x"));
        assert!(!is_reserved("a/.follia/x"));
    }

    #[test]
    fn under_prefix() {
        assert!(is_under("talks/a.md", "talks/"));
        assert!(is_under("talks/a.md", ""));
        assert!(!is_under("talksx/a.md", "talks/"));
        assert!(!is_under("talks", "talks/"));
    }
}
