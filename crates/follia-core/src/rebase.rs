//! Explicit rebase of an `edit` (contract point 7: rebase is explicit, never
//! silent).
//!
//! An `edit` with `rebase: true` whose `expect` is stale is applied to the
//! current content instead of failing, but only when nobody else could have
//! been overwritten:
//!
//! - every commit that changed the path after the expected version was made
//!   by the caller's own identity, and none is a human commit or the save of
//!   a live co-editing session (CP14 sets `live_session`);
//! - none of them deleted the file;
//! - the expected version is still in history, at or above the history
//!   floor: below it the intervening authors are unknown;
//! - there are at most [`MAX_REBASE_COMMITS`] of them;
//! - `old` matches exactly once in the current content.
//!
//! Otherwise the edit is the normal conflict, with `rebase_refused` saying
//! why. Other ops and the read set stay strict, and validation runs after
//! (both in `commit.rs`). The caller loads the intervening commits into the
//! [`StateView`](crate::StateView) (`rebase`, keyed by path).

use serde::{Deserialize, Serialize};

use crate::edit::str_replace;
use crate::error::FolliaError;
use crate::model::{Caller, FileState, Kind};

/// Most intervening commits an edit may be rebased over. The caller loads
/// at most one more, so that "too many" is visible.
pub const MAX_REBASE_COMMITS: usize = 100;

/// A commit that produced a version of the path after the expected one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InterveningCommit {
    pub seq: u64,
    /// The version of the path this commit produced.
    pub version: u64,
    /// None when the commit row is gone (pruned).
    pub author: Option<String>,
    pub kind: Option<Kind>,
    /// True when this version is a tombstone.
    #[serde(default)]
    pub deleted: bool,
    /// True for the save of a live co-editing session (CP14). Never set yet.
    #[serde(default)]
    pub live_session: bool,
}

/// What the caller loaded about one path for a rebase.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RebaseHistory {
    /// The seq of the commit that produced the expected version; None when
    /// that version is no longer in history.
    pub expected_seq: Option<u64>,
    /// The commits that produced the versions after the expected one,
    /// oldest first (at most `MAX_REBASE_COMMITS + 1`).
    pub commits: Vec<InterveningCommit>,
}

/// One rebased edit, as listed in the commit result.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Rebased {
    pub path: String,
    /// The version the caller expected.
    pub from_version: u64,
    /// The current version the edit was applied to.
    pub to_version: u64,
    /// The seqs of the commits rebased over, oldest first.
    pub over: Vec<u64>,
}

/// Why an edit was not rebased.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Refusal {
    /// The edit stays a conflict; the reason goes into `rebase_refused`.
    Conflict(String),
    /// The edit itself is wrong (an empty `old`): reported as is.
    Error(FolliaError),
}

/// What a rebase decision needs about one stale `edit`.
pub struct RebaseRequest<'a> {
    pub path: &'a str,
    pub expected_version: u64,
    /// The path's current row; None when missing.
    pub current: Option<&'a FileState>,
    /// The current content when the file is live.
    pub content: Option<&'a str>,
    pub old: &'a str,
    pub new: &'a str,
    pub history: Option<&'a RebaseHistory>,
    pub history_floor_seq: u64,
    pub caller: &'a Caller,
}

/// Decides whether a stale edit may be rebased and, if so, returns what was
/// rebased with the new content.
pub fn rebase_edit(request: &RebaseRequest) -> Result<(Rebased, String), Refusal> {
    let current = match request.current {
        Some(row) if row.is_live() => row,
        _ => return Err(refuse("the file is deleted or missing")),
    };
    if current.version <= request.expected_version {
        return Err(refuse(
            "the expected version is not older than the current one",
        ));
    }
    let over = check_intervening(request, current.version)?;
    let content = request.content.ok_or_else(|| {
        Refusal::Error(FolliaError::invalid(
            "state view missing content for the rebased edit",
        ))
    })?;
    let updated = reapply(content, request.old, request.new)?;
    let rebased = Rebased {
        path: request.path.to_string(),
        from_version: request.expected_version,
        to_version: current.version,
        over,
    };
    Ok((rebased, updated))
}

/// Checks the commits between the expected and the current version and
/// returns their seqs, oldest first.
fn check_intervening(request: &RebaseRequest, current_version: u64) -> Result<Vec<u64>, Refusal> {
    let Some(history) = request.history else {
        return Err(refuse("the history of the file was not loaded"));
    };
    match history.expected_seq {
        Some(seq) if seq >= request.history_floor_seq => {}
        _ => {
            return Err(refuse(
                "the expected version is below the history floor; who changed the file since is unknown",
            ))
        }
    }
    let needed = current_version - request.expected_version;
    if needed > MAX_REBASE_COMMITS as u64 {
        return Err(refuse(&format!(
            "more than {MAX_REBASE_COMMITS} commits changed the file since the expected version"
        )));
    }
    if !is_contiguous(&history.commits, request.expected_version, current_version) {
        return Err(refuse(
            "the history since the expected version is incomplete",
        ));
    }
    for commit in &history.commits {
        check_commit(commit, request.caller)?;
    }
    Ok(history.commits.iter().map(|commit| commit.seq).collect())
}

/// True when `commits` produced exactly the versions after `expected` up
/// to `current`, in order: nothing in between is missing.
fn is_contiguous(commits: &[InterveningCommit], expected: u64, current: u64) -> bool {
    let versions = commits.iter().map(|commit| commit.version);
    versions.eq(expected + 1..=current)
}

/// One intervening commit must be the caller's own, by an agent or system
/// identity, and must not have deleted the file.
fn check_commit(commit: &InterveningCommit, caller: &Caller) -> Result<(), Refusal> {
    let seq = commit.seq;
    if commit.author.as_deref() != Some(caller.identity.as_str()) {
        return Err(refuse(&format!(
            "commit #{seq} was made by another identity"
        )));
    }
    match commit.kind {
        Some(Kind::Human) => return Err(refuse(&format!("commit #{seq} is a human commit"))),
        None => return Err(refuse(&format!("commit #{seq} is no longer in history"))),
        Some(Kind::Agent | Kind::System) => {}
    }
    if commit.live_session {
        return Err(refuse(&format!(
            "commit #{seq} saved a live co-editing session"
        )));
    }
    if commit.deleted {
        return Err(refuse(&format!("commit #{seq} deleted the file")));
    }
    Ok(())
}

/// Applies the edit to the current content: `old` must match exactly once.
fn reapply(content: &str, old: &str, new: &str) -> Result<String, Refusal> {
    match str_replace(content, old, new) {
        Ok(updated) => Ok(updated),
        Err(FolliaError::MatchCount { found, .. }) => Err(refuse(&format!(
            "`old` matches {found} times in the current content; it must match exactly once"
        ))),
        Err(other) => Err(Refusal::Error(other)),
    }
}

fn refuse(reason: &str) -> Refusal {
    Refusal::Conflict(reason.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    const ME: &str = "agent-1";

    fn caller(kind: Kind) -> Caller {
        Caller {
            identity: ME.into(),
            kind,
            admin: false,
            paths: vec!["**".into()],
        }
    }

    fn live(version: u64) -> FileState {
        FileState {
            version,
            deleted: false,
            content_hash: String::new(),
            commit_seq: 10,
            created_seq: 1,
        }
    }

    fn commit(seq: u64, version: u64, author: &str, kind: Kind) -> InterveningCommit {
        InterveningCommit {
            seq,
            version,
            author: Some(author.into()),
            kind: Some(kind),
            deleted: false,
            live_session: false,
        }
    }

    /// Expected v2 (seq 4); v3 and v4 came from `commits`; current v4.
    fn history(commits: Vec<InterveningCommit>) -> RebaseHistory {
        RebaseHistory {
            expected_seq: Some(4),
            commits,
        }
    }

    fn attempt(
        content: &str,
        old: &str,
        history: &RebaseHistory,
        floor: u64,
        who: &Caller,
    ) -> Result<(Rebased, String), Refusal> {
        let current = live(4);
        rebase_edit(&RebaseRequest {
            path: "a.md",
            expected_version: 2,
            current: Some(&current),
            content: Some(content),
            old,
            new: "NEW",
            history: Some(history),
            history_floor_seq: floor,
            caller: who,
        })
    }

    fn refusal_reason(outcome: Result<(Rebased, String), Refusal>) -> String {
        match outcome {
            Err(Refusal::Conflict(reason)) => reason,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn same_identity_rebases_and_lists_the_commits() {
        let history = history(vec![
            commit(5, 3, ME, Kind::Agent),
            commit(7, 4, ME, Kind::Agent),
        ]);
        let (rebased, content) =
            attempt("one two three", "two", &history, 0, &caller(Kind::Agent)).unwrap();
        assert_eq!(content, "one NEW three");
        assert_eq!(
            rebased,
            Rebased {
                path: "a.md".into(),
                from_version: 2,
                to_version: 4,
                over: vec![5, 7],
            }
        );
    }

    #[test]
    fn another_identity_in_between_refuses() {
        let history = history(vec![
            commit(5, 3, ME, Kind::Agent),
            commit(7, 4, "agent-2", Kind::Agent),
        ]);
        let reason = refusal_reason(attempt("two", "two", &history, 0, &caller(Kind::Agent)));
        assert!(reason.contains("#7"), "{reason}");
    }

    #[test]
    fn a_human_commit_in_between_refuses_even_from_the_same_identity() {
        let history = history(vec![
            commit(5, 3, ME, Kind::Human),
            commit(7, 4, ME, Kind::Agent),
        ]);
        let reason = refusal_reason(attempt("two", "two", &history, 0, &caller(Kind::Human)));
        assert!(reason.contains("human"), "{reason}");
    }

    #[test]
    fn a_live_session_commit_refuses() {
        let mut saved = commit(7, 4, ME, Kind::Agent);
        saved.live_session = true;
        let history = history(vec![commit(5, 3, ME, Kind::Agent), saved]);
        let reason = refusal_reason(attempt("two", "two", &history, 0, &caller(Kind::Agent)));
        assert!(reason.contains("live"), "{reason}");
    }

    #[test]
    fn anchor_must_match_exactly_once() {
        let history = history(vec![
            commit(5, 3, ME, Kind::Agent),
            commit(7, 4, ME, Kind::Agent),
        ]);
        let none = refusal_reason(attempt("one", "two", &history, 0, &caller(Kind::Agent)));
        assert!(none.contains("matches 0 times"), "{none}");
        let twice = refusal_reason(attempt("two two", "two", &history, 0, &caller(Kind::Agent)));
        assert!(twice.contains("matches 2 times"), "{twice}");
    }

    #[test]
    fn below_the_history_floor_refuses() {
        let history = history(vec![
            commit(5, 3, ME, Kind::Agent),
            commit(7, 4, ME, Kind::Agent),
        ]);
        // The expected version was committed at seq 4; the floor is at 5.
        let reason = refusal_reason(attempt("two", "two", &history, 5, &caller(Kind::Agent)));
        assert!(reason.contains("history floor"), "{reason}");
        // The expected version is gone from history altogether.
        let gone = RebaseHistory {
            expected_seq: None,
            ..history
        };
        let reason = refusal_reason(attempt("two", "two", &gone, 0, &caller(Kind::Agent)));
        assert!(reason.contains("history floor"), "{reason}");
    }

    #[test]
    fn missing_or_pruned_history_refuses() {
        let gap = history(vec![commit(7, 4, ME, Kind::Agent)]);
        let reason = refusal_reason(attempt("two", "two", &gap, 0, &caller(Kind::Agent)));
        assert!(reason.contains("incomplete"), "{reason}");

        let mut pruned = commit(5, 3, ME, Kind::Agent);
        pruned.author = None;
        pruned.kind = None;
        let unknown = history(vec![pruned, commit(7, 4, ME, Kind::Agent)]);
        let reason = refusal_reason(attempt("two", "two", &unknown, 0, &caller(Kind::Agent)));
        assert!(reason.contains("another identity"), "{reason}");
    }

    #[test]
    fn a_delete_in_between_refuses() {
        let mut deleted = commit(5, 3, ME, Kind::Agent);
        deleted.deleted = true;
        let history = history(vec![deleted, commit(7, 4, ME, Kind::Agent)]);
        let reason = refusal_reason(attempt("two", "two", &history, 0, &caller(Kind::Agent)));
        assert!(reason.contains("deleted"), "{reason}");
    }

    #[test]
    fn too_many_commits_refuse() {
        let current = live(2 + MAX_REBASE_COMMITS as u64 + 1);
        let commits = (0..=MAX_REBASE_COMMITS as u64)
            .map(|i| commit(10 + i, 3 + i, ME, Kind::Agent))
            .collect();
        let history = history(commits);
        let outcome = rebase_edit(&RebaseRequest {
            path: "a.md",
            expected_version: 2,
            current: Some(&current),
            content: Some("two"),
            old: "two",
            new: "NEW",
            history: Some(&history),
            history_floor_seq: 0,
            caller: &caller(Kind::Agent),
        });
        assert!(refusal_reason(outcome).contains("more than"));
    }

    #[test]
    fn an_empty_anchor_is_an_error_not_a_conflict() {
        let history = history(vec![
            commit(5, 3, ME, Kind::Agent),
            commit(7, 4, ME, Kind::Agent),
        ]);
        let outcome = attempt("two", "", &history, 0, &caller(Kind::Agent));
        assert!(matches!(outcome, Err(Refusal::Error(error)) if error.code() == "invalid"));
    }
}
