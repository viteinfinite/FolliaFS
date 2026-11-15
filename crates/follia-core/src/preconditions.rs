//! File and folder precondition checks (contract points 2–4).

use crate::error::{ConflictInfo, CurrentState, FolderSeqKind, FolliaError};
use crate::model::{Expect, FileState, FolderPrecondition};

/// Checks a file's `expect` against its current row (contract points 2 and 4).
///
/// `Absent` passes when there is no row or the row is a tombstone.
/// `Version(v)` passes only when the row is live at exactly `v`.
pub fn check_expect(
    path: &str,
    expect: &Expect,
    current: Option<&FileState>,
) -> Result<(), FolliaError> {
    let live = current.filter(|row| row.is_live());
    let ok = match (expect, live) {
        (Expect::Absent, None) => true,
        (Expect::Absent, Some(_)) => false,
        (Expect::Version(expected), Some(row)) => row.version == *expected,
        (Expect::Version(_), None) => false,
    };
    if ok {
        return Ok(());
    }
    Err(FolliaError::Conflict(ConflictInfo::File {
        path: path.to_string(),
        expected: *expect,
        current: current_state(current),
        rebase_refused: None,
    }))
}

/// Describes a file's current row for a conflict response (contract point 6).
pub fn current_state(current: Option<&FileState>) -> CurrentState {
    match current {
        None => CurrentState {
            version: None,
            deleted: false,
            content_hash: None,
        },
        Some(row) => CurrentState {
            version: Some(row.version),
            deleted: row.deleted,
            content_hash: row.is_live().then(|| row.content_hash.clone()),
        },
    }
}

/// The highest seq at which a file under a prefix was added, deleted or moved
/// (contract point 3). `entries` are all `files` rows under the prefix,
/// tombstones included. Content edits do not change it.
pub fn membership_seq<'a>(entries: impl Iterator<Item = &'a FileState>) -> u64 {
    entries
        .map(|row| {
            if row.deleted {
                row.commit_seq
            } else {
                row.created_seq
            }
        })
        .max()
        .unwrap_or(0)
}

/// The highest seq at which anything under a prefix changed (contract point 3).
pub fn content_seq<'a>(entries: impl Iterator<Item = &'a FileState>) -> u64 {
    entries.map(|row| row.commit_seq).max().unwrap_or(0)
}

/// Checks a folder precondition against the rows under its prefix (contract
/// point 3). Fails when the current seq is greater than the expected one.
/// Exactly one of `membership_seq` and `content_seq` must be set.
///
/// `removed_seq` is the highest commit seq of the tombstones that history
/// pruning removed under the prefix (see `pruned.rs`), 0 when none were:
/// those tombstones still count for both sequences, so removing them never
/// lets a stale listing pass.
pub fn check_folder<'a>(
    pre: &FolderPrecondition,
    entries: impl Iterator<Item = &'a FileState>,
    removed_seq: u64,
) -> Result<(), FolliaError> {
    let (kind, expected_seq, computed_seq) = match (pre.membership_seq, pre.content_seq) {
        (Some(expected), None) => (FolderSeqKind::Membership, expected, membership_seq(entries)),
        (None, Some(expected)) => (FolderSeqKind::Content, expected, content_seq(entries)),
        _ => return Err(one_seq_required(&pre.prefix)),
    };
    let current_seq = computed_seq.max(removed_seq);
    if current_seq > expected_seq {
        return Err(FolliaError::Conflict(ConflictInfo::Folder {
            prefix: pre.prefix.clone(),
            kind,
            expected_seq,
            current_seq,
        }));
    }
    Ok(())
}

/// The error for a folder precondition that sets both sequences, or neither.
pub(crate) fn one_seq_required(prefix: &str) -> FolliaError {
    FolliaError::invalid(format!(
        "folder precondition on {prefix:?}: set exactly one of membership_seq and content_seq"
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn live(version: u64, commit_seq: u64, created_seq: u64) -> FileState {
        FileState {
            version,
            deleted: false,
            content_hash: format!("h{version}"),
            commit_seq,
            created_seq,
        }
    }

    fn tombstone(version: u64, commit_seq: u64) -> FileState {
        FileState {
            version,
            deleted: true,
            content_hash: String::new(),
            commit_seq,
            created_seq: 1,
        }
    }

    #[test]
    fn absent_passes_on_missing_or_tombstone() {
        assert!(check_expect("a", &Expect::Absent, None).is_ok());
        assert!(check_expect("a", &Expect::Absent, Some(&tombstone(3, 5))).is_ok());
        assert!(check_expect("a", &Expect::Absent, Some(&live(1, 1, 1))).is_err());
    }

    #[test]
    fn version_passes_only_on_live_match() {
        assert!(check_expect("a", &Expect::Version(2), Some(&live(2, 4, 1))).is_ok());
        assert!(check_expect("a", &Expect::Version(1), Some(&live(2, 4, 1))).is_err());
        assert!(check_expect("a", &Expect::Version(3), Some(&tombstone(3, 5))).is_err());
        assert!(check_expect("a", &Expect::Version(1), None).is_err());
    }

    #[test]
    fn conflict_reports_current_state() {
        let err = check_expect("a", &Expect::Version(1), Some(&live(2, 4, 1))).unwrap_err();
        assert_eq!(
            err,
            FolliaError::Conflict(ConflictInfo::File {
                path: "a".into(),
                expected: Expect::Version(1),
                current: CurrentState {
                    version: Some(2),
                    deleted: false,
                    content_hash: Some("h2".into())
                },
                rebase_refused: None,
            })
        );
    }

    #[test]
    fn seqs_of_empty_folder_are_zero() {
        assert_eq!(membership_seq(std::iter::empty()), 0);
        assert_eq!(content_seq(std::iter::empty()), 0);
    }

    #[test]
    fn membership_ignores_edits_content_does_not() {
        // Created at seq 2, edited at seq 9.
        let rows = [live(3, 9, 2), live(1, 4, 4)];
        assert_eq!(membership_seq(rows.iter()), 4);
        assert_eq!(content_seq(rows.iter()), 9);
    }

    #[test]
    fn membership_counts_tombstones() {
        let rows = [live(1, 2, 2), tombstone(2, 7)];
        assert_eq!(membership_seq(rows.iter()), 7);
    }

    #[test]
    fn folder_check_compares_seqs() {
        let rows = [live(3, 9, 2)];
        let membership = FolderPrecondition {
            prefix: "a/".into(),
            membership_seq: Some(2),
            content_seq: None,
        };
        assert!(check_folder(&membership, rows.iter(), 0).is_ok());

        let content = FolderPrecondition {
            prefix: "a/".into(),
            membership_seq: None,
            content_seq: Some(8),
        };
        let err = check_folder(&content, rows.iter(), 0).unwrap_err();
        assert!(matches!(
            err,
            FolliaError::Conflict(ConflictInfo::Folder {
                kind: FolderSeqKind::Content,
                expected_seq: 8,
                current_seq: 9,
                ..
            })
        ));
    }

    #[test]
    fn folder_check_needs_exactly_one_seq() {
        let both = FolderPrecondition {
            prefix: "a/".into(),
            membership_seq: Some(1),
            content_seq: Some(1),
        };
        assert_eq!(
            check_folder(&both, std::iter::empty(), 0)
                .unwrap_err()
                .code(),
            "invalid"
        );
        let neither = FolderPrecondition {
            prefix: "a/".into(),
            membership_seq: None,
            content_seq: None,
        };
        assert_eq!(
            check_folder(&neither, std::iter::empty(), 0)
                .unwrap_err()
                .code(),
            "invalid"
        );
    }

    #[test]
    fn removed_tombstones_still_count() {
        // A tombstone at seq 7 was removed by pruning; the live row is older.
        let rows = [live(1, 2, 2)];
        let membership = FolderPrecondition {
            prefix: "a/".into(),
            membership_seq: Some(5),
            content_seq: None,
        };
        assert!(check_folder(&membership, rows.iter(), 0).is_ok());
        let err = check_folder(&membership, rows.iter(), 7).unwrap_err();
        assert!(matches!(
            err,
            FolliaError::Conflict(ConflictInfo::Folder { current_seq: 7, .. })
        ));
        let fresh = FolderPrecondition {
            membership_seq: Some(7),
            ..membership
        };
        assert!(check_folder(&fresh, rows.iter(), 7).is_ok());
    }
}
