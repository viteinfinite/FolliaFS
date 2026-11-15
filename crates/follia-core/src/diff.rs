//! Unified diffs for conflict responses (contract point 6).

use similar::TextDiff;

/// Lines of context around each change.
pub const CONTEXT_LINES: usize = 3;

/// Returns a unified diff (`---`/`+++`/`@@`) from `old` to `new` with three
/// lines of context, or an empty string when they are equal.
pub fn unified_diff(old: &str, new: &str, old_label: &str, new_label: &str) -> String {
    if old == new {
        return String::new();
    }
    TextDiff::from_lines(old, new)
        .unified_diff()
        .context_radius(CONTEXT_LINES)
        .header(old_label, new_label)
        .to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn equal_texts_give_empty_diff() {
        assert_eq!(unified_diff("a\n", "a\n", "a", "b"), "");
    }

    #[test]
    fn standard_unified_format() {
        let diff = unified_diff("one\ntwo\nthree\n", "one\n2\nthree\n", "v5", "v6");
        assert_eq!(
            diff,
            "--- v5\n+++ v6\n@@ -1,3 +1,3 @@\n one\n-two\n+2\n three\n"
        );
    }

    #[test]
    fn context_is_three_lines() {
        let old: String = (1..=20).map(|n| format!("{n}\n")).collect();
        let new = old.replace("10\n", "ten\n");
        let diff = unified_diff(&old, &new, "a", "b");
        assert!(diff.contains("@@ -7,7 +7,7 @@"), "{diff}");
        assert!(!diff.contains(" 6\n"));
        assert!(!diff.contains(" 14\n"));
    }
}
