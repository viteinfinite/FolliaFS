//! Line attribution for `blame` ("Operations and protocol" → `log` /
//! `blame` / `revert`).
//!
//! The caller hands over the versions of one file, oldest first, each with
//! the seq of the commit that produced it. Every line of the newest version
//! is attributed to the commit that introduced it: walking forward, a line
//! the line diff keeps unchanged keeps its owner, and every inserted or
//! replaced line belongs to the version that inserted it.
//!
//! Like `git blame` without `-M`/`-C`, a moved or duplicated line counts as
//! a new line in the commit that moved or copied it. Lines already present
//! in the oldest version given are attributed to that version: when the
//! caller had to cut history short, it reports that, not this module.

use serde::{Deserialize, Serialize};
use similar::{capture_diff_slices, Algorithm, DiffOp};

/// One version of a file: the seq of the commit that produced it and its content.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameVersion {
    pub seq: u64,
    pub content: String,
}

/// One line of the newest version, without its line ending, and the seq of
/// the commit that introduced it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BlameLine {
    pub seq: u64,
    pub line: String,
}

/// Attributes each line of the last version in `versions` (ordered oldest to
/// newest) to the seq that introduced it. Empty input or an empty newest
/// version gives no lines.
pub fn blame_lines(versions: &[BlameVersion]) -> Vec<BlameLine> {
    let Some((oldest, newer)) = versions.split_first() else {
        return Vec::new();
    };
    let mut previous_lines = split_lines(&oldest.content);
    let mut owners = vec![oldest.seq; previous_lines.len()];

    for version in newer {
        let lines = split_lines(&version.content);
        owners = carry_owners(&previous_lines, &lines, &owners, version.seq);
        previous_lines = lines;
    }

    previous_lines
        .iter()
        .zip(owners)
        .map(|(line, seq)| BlameLine {
            seq,
            line: strip_line_ending(line).to_string(),
        })
        .collect()
}

/// The owners of `new_lines`: lines the diff keeps from `old_lines` keep
/// their owner, every other line is owned by `seq`.
fn carry_owners(old_lines: &[&str], new_lines: &[&str], old_owners: &[u64], seq: u64) -> Vec<u64> {
    let mut owners = vec![seq; new_lines.len()];
    for op in capture_diff_slices(Algorithm::Myers, old_lines, new_lines) {
        if let DiffOp::Equal {
            old_index,
            new_index,
            len,
        } = op
        {
            owners[new_index..new_index + len]
                .copy_from_slice(&old_owners[old_index..old_index + len]);
        }
    }
    owners
}

/// Lines with their endings kept, so that a last line without a newline
/// differs from the same line with one (as in the unified diff). An empty
/// text has no lines.
fn split_lines(text: &str) -> Vec<&str> {
    text.split_inclusive('\n').collect()
}

fn strip_line_ending(line: &str) -> &str {
    let line = line.strip_suffix('\n').unwrap_or(line);
    line.strip_suffix('\r').unwrap_or(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn version(seq: u64, content: &str) -> BlameVersion {
        BlameVersion {
            seq,
            content: content.to_string(),
        }
    }

    /// The blame as (seq, line) pairs, easier to compare.
    fn blame(versions: &[BlameVersion]) -> Vec<(u64, String)> {
        blame_lines(versions)
            .into_iter()
            .map(|line| (line.seq, line.line))
            .collect()
    }

    fn owned(pairs: &[(u64, &str)]) -> Vec<(u64, String)> {
        pairs
            .iter()
            .map(|(seq, line)| (*seq, line.to_string()))
            .collect()
    }

    #[test]
    fn no_versions_no_lines() {
        assert!(blame_lines(&[]).is_empty());
        assert!(blame_lines(&[version(1, "")]).is_empty());
    }

    #[test]
    fn a_single_version_owns_every_line() {
        assert_eq!(
            blame(&[version(4, "a\nb\nc")]),
            owned(&[(4, "a"), (4, "b"), (4, "c")])
        );
    }

    #[test]
    fn insertions_belong_to_the_inserting_commit() {
        let versions = [
            version(1, "title\nend\n"),
            version(3, "title\nintro\nend\n"),
            version(7, "title\nintro\nbody\nend\nfooter\n"),
        ];
        assert_eq!(
            blame(&versions),
            owned(&[
                (1, "title"),
                (3, "intro"),
                (7, "body"),
                (1, "end"),
                (7, "footer")
            ])
        );
    }

    #[test]
    fn deletions_keep_the_owners_of_the_remaining_lines() {
        let versions = [
            version(1, "a\nb\nc\n"),
            version(2, "a\nB\nc\n"),
            version(5, "a\nc\n"),
        ];
        assert_eq!(blame(&versions), owned(&[(1, "a"), (1, "c")]));
    }

    #[test]
    fn replaced_lines_belong_to_the_replacing_commit() {
        let versions = [version(1, "a\nb\nc\n"), version(2, "a\nbee\nc\n")];
        assert_eq!(blame(&versions), owned(&[(1, "a"), (2, "bee"), (1, "c")]));
    }

    #[test]
    fn a_moved_line_belongs_to_the_moving_commit() {
        let versions = [version(1, "a\nb\nc\n"), version(2, "b\nc\na\n")];
        assert_eq!(blame(&versions), owned(&[(1, "b"), (1, "c"), (2, "a")]));
    }

    #[test]
    fn a_duplicated_line_belongs_to_the_copying_commit() {
        let versions = [version(1, "x\ny\n"), version(2, "x\ny\nx\n")];
        assert_eq!(blame(&versions), owned(&[(1, "x"), (1, "y"), (2, "x")]));
    }

    #[test]
    fn a_line_removed_then_restored_belongs_to_the_restoring_commit() {
        let versions = [
            version(1, "a\nb\n"),
            version(2, "a\n"),
            version(3, "a\nb\n"),
        ];
        assert_eq!(blame(&versions), owned(&[(1, "a"), (3, "b")]));
    }

    #[test]
    fn a_full_rewrite_owns_every_line() {
        // A file recreated after a tombstone is blamed from its recreation
        // only (the caller passes no version before it); a rewrite inside the
        // versions given behaves the same way.
        let versions = [version(1, "old\ntext\n"), version(9, "new\nwords\n")];
        assert_eq!(blame(&versions), owned(&[(9, "new"), (9, "words")]));
    }

    #[test]
    fn lines_older_than_the_window_belong_to_the_oldest_version_given() {
        // History cut short at seq 40: "kept" may be older, but 40 is the
        // oldest commit the caller could see.
        let versions = [version(40, "kept\nold\n"), version(41, "kept\nnew\n")];
        assert_eq!(blame(&versions), owned(&[(40, "kept"), (41, "new")]));
    }

    #[test]
    fn a_newline_added_at_the_end_changes_the_last_line() {
        let versions = [version(1, "a\nb"), version(2, "a\nb\n")];
        assert_eq!(blame(&versions), owned(&[(1, "a"), (2, "b")]));
    }

    #[test]
    fn crlf_endings_are_stripped() {
        assert_eq!(
            blame(&[version(1, "a\r\nb\r\n")]),
            owned(&[(1, "a"), (1, "b")])
        );
    }

    #[test]
    fn blank_lines_are_lines() {
        assert_eq!(
            blame(&[version(1, "a\n\n"), version(2, "a\n\n\n")]),
            owned(&[(1, "a"), (1, ""), (2, "")])
        );
    }
}
