//! Commit evaluation: the all-or-nothing core of Follia (contract points 2–4,
//! 9 and 12, plus the per-commit limits and the caller's permissions).
//!
//! The caller loads the relevant rows from storage into a [`StateView`],
//! calls [`evaluate_commit`], and writes the returned [`CommitPlan`] in the
//! same transaction. Nothing here touches storage.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::edit::str_replace;
use crate::error::{ConflictInfo, FolderSeqKind, FolliaError};
use crate::hash::content_hash;
use crate::json_patch::apply_json_patch;
use crate::model::{
    Caller, Expect, FileState, FolderPrecondition, Kind, Op, ReadPrecondition, RegexExpect,
};
use crate::path::{is_reserved, is_under, normalize_path, normalize_prefix};
use crate::preconditions::{check_expect, check_folder, content_seq, one_seq_required};
use crate::pruned::{parent_prefix, PrunedFolder};
use crate::rebase::{rebase_edit, RebaseHistory, RebaseRequest, Rebased, Refusal};
use crate::regex_edit::regex_replace;
use crate::validation::check_changes;

/// A commit request: operations plus the read set it relied on.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct CommitInput {
    pub ops: Vec<Op>,
    #[serde(default)]
    pub reads: Vec<ReadPrecondition>,
    #[serde(default)]
    pub folders: Vec<FolderPrecondition>,
    #[serde(default)]
    pub message: String,
}

/// The slice of storage a commit needs, loaded by the caller beforehand.
///
/// `files` holds, keyed by normalized path and tombstones included:
/// - every row for paths touched or read;
/// - every row under folder-precondition and `move_dir` prefixes;
/// - for each touched path, the rows of all its ancestors (for `a/b/c.md`:
///   `a` and `a/b`) and the rows under `path + "/"` (a range scan), so that a
///   path is never both a live file and a folder.
///
/// `contents` holds the current content of live files that ops transform
/// (edit, regex, patch, move and move_dir sources).
///
/// When `.follia/rules.json` is live or the commit touches `.follia/`, both
/// maps also hold every row and live content under `.follia/`, so that
/// validation (contract point 9) sees the rules and every schema.
///
/// History (CP10), all optional:
/// - `rebase`: for each `edit` with `rebase: true` whose `expect` is stale,
///   the commits since the expected version (`rebase.rs`);
/// - `history_floor_seq`: the namespace's history floor;
/// - `pruned`: the marks of removed tombstones (`pruned.rs`) for every
///   folder-precondition and `move_dir` source prefix, and for the parent
///   folder of every touched path.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct StateView {
    pub files: BTreeMap<String, FileState>,
    pub contents: BTreeMap<String, String>,
    #[serde(default)]
    pub rebase: BTreeMap<String, RebaseHistory>,
    #[serde(default)]
    pub history_floor_seq: u64,
    #[serde(default)]
    pub pruned: BTreeMap<String, PrunedFolder>,
}

impl StateView {
    /// All rows under a normalized prefix, in path order (a range scan).
    pub fn entries_under<'a>(
        &'a self,
        prefix: &'a str,
    ) -> impl Iterator<Item = (&'a String, &'a FileState)> + 'a {
        self.files
            .range(prefix.to_string()..)
            .take_while(move |(path, _)| is_under(path, prefix))
    }

    /// True when the path has a live (non-tombstone) row.
    pub fn is_live(&self, path: &str) -> bool {
        self.files.get(path).is_some_and(FileState::is_live)
    }

    /// The highest commit seq of tombstones pruned under a prefix (0 when
    /// none were): it still counts in the prefix's folder sequences.
    pub fn removed_seq(&self, prefix: &str) -> u64 {
        self.pruned.get(prefix).map_or(0, |folder| folder.max_seq)
    }

    /// The highest version a pruned tombstone of a path without a row may
    /// have had (0 when none was pruned in its folder): a new file starts
    /// above it, so a stale `expect` never matches a different file.
    pub fn retired_version(&self, path: &str) -> u64 {
        self.pruned
            .get(parent_prefix(path))
            .map_or(0, |folder| folder.max_child_version)
    }

    /// The rows under a prefix whose paths the caller can see: folder
    /// sequences are computed over these only, exactly as `list` reports
    /// them to that caller, so they reveal nothing about other paths.
    fn visible_rows_under<'a>(
        &'a self,
        prefix: &'a str,
        caller: &'a Caller,
    ) -> impl Iterator<Item = &'a FileState> + 'a {
        self.entries_under(prefix)
            .filter(|(path, _)| caller.can_access(path))
            .map(|(_, row)| row)
    }
}

/// Per-commit limits ("Concepts and data model" → limits; "Architecture" →
/// limits enforced per commit).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Limits {
    pub max_ops: usize,
    pub max_file_bytes: usize,
    pub max_commit_bytes: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            max_ops: 500,
            max_file_bytes: 4 * 1024 * 1024,
            max_commit_bytes: 8 * 1024 * 1024,
        }
    }
}

/// What storage must write for one path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChange {
    pub path: String,
    pub new_version: u64,
    pub kind: ChangeKind,
}

/// New content for a path, or a tombstone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChangeKind {
    /// `created` is true when the path was missing or a tombstone, so storage
    /// sets `created_seq` to this commit's seq.
    Upsert {
        content: String,
        content_hash: String,
        created: bool,
    },
    Tombstone,
}

/// The validated result of a commit, in op order.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CommitPlan {
    pub changes: Vec<FileChange>,
    /// The edits applied with an explicit rebase (contract point 7).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub rebased: Vec<Rebased>,
}

/// An op after structural validation: normalized paths, `expect` present
/// where required, `move_dir` expanded.
enum CheckedOp<'a> {
    Write {
        path: String,
        content: &'a str,
        expect: Expect,
    },
    Edit {
        path: String,
        old: &'a str,
        new: &'a str,
        expect: Expect,
        rebase: bool,
    },
    RegexReplace {
        path: String,
        pattern: &'a str,
        replacement: &'a str,
        expect: Option<Expect>,
        expect_matches: Option<usize>,
    },
    Patch {
        path: String,
        ops: &'a Value,
        expect: Expect,
    },
    Delete {
        path: String,
        expect: Expect,
    },
    Move {
        from: String,
        to: String,
        expect_from: Expect,
        expect_to: Expect,
    },
    MoveDir {
        from_prefix: String,
        expect_content_seq: u64,
        moves: Vec<(String, String)>,
    },
}

impl CheckedOp<'_> {
    /// Every path this op writes to (sources of moves included).
    fn touched_paths(&self) -> Vec<&str> {
        match self {
            CheckedOp::Write { path, .. }
            | CheckedOp::Edit { path, .. }
            | CheckedOp::RegexReplace { path, .. }
            | CheckedOp::Patch { path, .. }
            | CheckedOp::Delete { path, .. } => vec![path],
            CheckedOp::Move { from, to, .. } => vec![from, to],
            CheckedOp::MoveDir { moves, .. } => moves
                .iter()
                .flat_map(|(from, to)| [from.as_str(), to.as_str()])
                .collect(),
        }
    }
}

/// Normalized read set of a commit.
struct CheckedInput<'a> {
    ops: Vec<CheckedOp<'a>>,
    reads: Vec<(String, Expect)>,
    folders: Vec<FolderPrecondition>,
}

/// Evaluates a commit against the loaded state and returns the changes to
/// write, or the first failure. All or nothing: any error means nothing is
/// written.
///
/// Order (first failure wins): (a) structural validation — paths, op count,
/// one op per path, `expect` present (contract point 2), permissions (every
/// touched and read path inside the caller's globs, `.follia/` admin-only);
/// (b) read preconditions and (c) folder preconditions (contract point 3),
/// over the paths the caller can see; (d) ops in order — `expect` check
/// (contract points 2 and 4), then the transformation, then size limits;
/// (e) JSON Schema validation of the changed files (contract point 9).
/// Every change bumps the path's version, tombstones included, so a
/// recreate continues the sequence (contract point 4).
pub fn evaluate_commit(
    input: &CommitInput,
    state: &StateView,
    caller: &Caller,
    limits: &Limits,
) -> Result<CommitPlan, FolliaError> {
    let checked = validate_structure(input, state, caller, limits)?;

    for (path, expected) in &checked.reads {
        check_expect(path, expected, state.files.get(path))?;
    }
    for folder in &checked.folders {
        let rows = state.visible_rows_under(&folder.prefix, caller);
        check_folder(folder, rows, state.removed_seq(&folder.prefix))?;
    }

    let mut plan = PlanBuilder::new(limits, state);
    for op in &checked.ops {
        apply_op(op, state, caller, &mut plan)?;
    }
    let plan = plan.finish();
    check_changes(&plan.changes, state)?;
    Ok(plan)
}

// ---------------------------------------------------------------------------
// (a) Structural validation
// ---------------------------------------------------------------------------

fn validate_structure<'a>(
    input: &'a CommitInput,
    state: &StateView,
    caller: &Caller,
    limits: &Limits,
) -> Result<CheckedInput<'a>, FolliaError> {
    if input.ops.is_empty() {
        return Err(FolliaError::invalid("commit has no operations"));
    }
    if input.ops.len() > limits.max_ops {
        return Err(FolliaError::too_large(format!(
            "commit has {} operations; the limit is {}",
            input.ops.len(),
            limits.max_ops
        )));
    }

    let mut ops = Vec::with_capacity(input.ops.len());
    let mut touched = BTreeSet::new();
    for op in &input.ops {
        let checked = check_op(op, state, caller)?;
        check_permissions(&checked, caller)?;
        for path in checked.touched_paths() {
            if !touched.insert(path.to_string()) {
                return Err(FolliaError::invalid(format!(
                    "{path} is touched by more than one operation in this commit"
                )));
            }
        }
        ops.push(checked);
    }

    let mut reads = Vec::with_capacity(input.reads.len());
    for read in &input.reads {
        let path = normalize_path(&read.path)?;
        // A read precondition reports the current version (and a conflict
        // the diff) of its path, so it is a read like any other.
        if !caller.can_access(&path) {
            return Err(outside_paths(&path));
        }
        reads.push((path, read.version));
    }

    let mut folders = Vec::with_capacity(input.folders.len());
    for folder in &input.folders {
        if folder.membership_seq.is_some() == folder.content_seq.is_some() {
            return Err(one_seq_required(&folder.prefix));
        }
        folders.push(FolderPrecondition {
            prefix: normalize_prefix(&folder.prefix)?,
            membership_seq: folder.membership_seq,
            content_seq: folder.content_seq,
        });
    }

    Ok(CheckedInput {
        ops,
        reads,
        folders,
    })
}

/// Every path an op writes must be inside the caller's globs, and paths
/// under `.follia/` need an admin ("Security, permissions and tenancy").
fn check_permissions(op: &CheckedOp, caller: &Caller) -> Result<(), FolliaError> {
    for path in op.touched_paths() {
        if is_reserved(path) && !caller.admin {
            return Err(FolliaError::forbidden(format!(
                "{path} is under .follia/, which only admins can change"
            )));
        }
        if caller.can_access(path) {
            continue;
        }
        // A directory move names its prefix, not the file: the file may be
        // one the caller cannot see.
        return Err(match op {
            CheckedOp::MoveDir { from_prefix, .. } => FolliaError::forbidden(format!(
                "move_dir of {from_prefix} would move files outside this token's paths"
            )),
            _ => outside_paths(path),
        });
    }
    Ok(())
}

fn outside_paths(path: &str) -> FolliaError {
    FolliaError::forbidden(format!("{path} is outside this token's paths"))
}

fn check_op<'a>(
    op: &'a Op,
    state: &StateView,
    caller: &Caller,
) -> Result<CheckedOp<'a>, FolliaError> {
    let checked = match op {
        Op::Write {
            path,
            content,
            expect,
        } => CheckedOp::Write {
            path: normalize_path(path)?,
            content,
            expect: require_expect("write", path, *expect)?,
        },
        Op::Edit {
            path,
            old,
            new,
            expect,
            rebase,
        } => CheckedOp::Edit {
            path: normalize_path(path)?,
            old,
            new,
            expect: require_expect("edit", path, *expect)?,
            rebase: *rebase,
        },
        Op::RegexReplace {
            path,
            pattern,
            replacement,
            expect,
            expect_matches,
        } => CheckedOp::RegexReplace {
            path: normalize_path(path)?,
            pattern,
            replacement,
            expect: regex_expect(path, *expect, caller)?,
            expect_matches: *expect_matches,
        },
        Op::Patch { path, ops, expect } => CheckedOp::Patch {
            path: normalize_path(path)?,
            ops,
            expect: require_expect("patch", path, *expect)?,
        },
        Op::Delete { path, expect } => {
            let expect = require_expect("delete", path, *expect)?;
            if expect == Expect::Absent {
                return Err(FolliaError::invalid(format!(
                    "delete of {path}: nothing to delete when expect is \"absent\""
                )));
            }
            CheckedOp::Delete {
                path: normalize_path(path)?,
                expect,
            }
        }
        Op::Move {
            from,
            to,
            expect_from,
            expect_to,
        } => {
            let expect_from = require_expect("move", from, *expect_from)?;
            let expect_to = require_expect("move", to, *expect_to)?;
            if expect_from == Expect::Absent {
                return Err(FolliaError::invalid(format!(
                    "move of {from}: nothing to move when expect_from is \"absent\""
                )));
            }
            CheckedOp::Move {
                from: normalize_path(from)?,
                to: normalize_path(to)?,
                expect_from,
                expect_to,
            }
        }
        Op::MoveDir {
            from_prefix,
            to_prefix,
            expect_content_seq,
        } => check_move_dir(from_prefix, to_prefix, *expect_content_seq, state)?,
    };
    Ok(checked)
}

/// Contract point 2: every write op carries `expect`.
fn require_expect(op: &str, path: &str, expect: Option<Expect>) -> Result<Expect, FolliaError> {
    expect.ok_or_else(|| {
        FolliaError::invalid(format!(
            "{op} on {path} has no `expect`; pass the version you read, or \"absent\" to create"
        ))
    })
}

/// Contract point 2: `regex_replace` may skip the version check only when a
/// non-agent caller explicitly opts out with `expect: "any"`. Returns None
/// for the opt-out.
fn regex_expect(
    path: &str,
    expect: Option<RegexExpect>,
    caller: &Caller,
) -> Result<Option<Expect>, FolliaError> {
    match expect {
        Some(RegexExpect::Any) if caller.kind == Kind::Agent => Err(FolliaError::invalid(format!(
            "regex_replace on {path}: agents must pass the version they read; `expect: \"any\"` is only for people and backends"
        ))),
        Some(RegexExpect::Any) => Ok(None),
        Some(RegexExpect::Expect(expect)) => Ok(Some(expect)),
        None => require_expect("regex_replace", path, None).map(Some),
    }
}

/// Contract point 12: a directory move expands to per-file moves of every
/// live file under `from_prefix`.
fn check_move_dir<'a>(
    from_prefix: &str,
    to_prefix: &str,
    expect_content_seq: u64,
    state: &StateView,
) -> Result<CheckedOp<'a>, FolliaError> {
    let from_prefix = normalize_prefix(from_prefix)?;
    let to_prefix = normalize_prefix(to_prefix)?;
    if from_prefix.is_empty() {
        return Err(FolliaError::invalid("move_dir cannot move the root prefix"));
    }
    if is_under(&to_prefix, &from_prefix) {
        return Err(FolliaError::invalid(format!(
            "move_dir: {to_prefix:?} is inside {from_prefix:?}"
        )));
    }

    let mut moves = Vec::new();
    for (path, row) in state.entries_under(&from_prefix) {
        if !row.is_live() {
            continue;
        }
        let rest = &path[from_prefix.len()..];
        let destination = normalize_path(&format!("{to_prefix}{rest}"))?;
        moves.push((path.clone(), destination));
    }
    Ok(CheckedOp::MoveDir {
        from_prefix,
        expect_content_seq,
        moves,
    })
}

// ---------------------------------------------------------------------------
// (d) Applying ops
// ---------------------------------------------------------------------------

fn apply_op(
    op: &CheckedOp,
    state: &StateView,
    caller: &Caller,
    plan: &mut PlanBuilder,
) -> Result<(), FolliaError> {
    match op {
        CheckedOp::Write {
            path,
            content,
            expect,
        } => {
            let current = state.files.get(path);
            check_expect(path, expect, current)?;
            plan.upsert(path, content.to_string(), current, true)
        }
        CheckedOp::Edit {
            path,
            old,
            new,
            expect,
            rebase,
        } => {
            let current = state.files.get(path);
            if let Err(conflict) = check_expect(path, expect, current) {
                if !rebase {
                    return Err(conflict);
                }
                let edit = StaleEdit {
                    path,
                    old,
                    new,
                    expect,
                };
                return apply_rebased_edit(&edit, conflict, state, caller, plan);
            }
            let content = live_content(state, path)?;
            let updated = str_replace(content, old, new).map_err(|err| with_path(err, path))?;
            plan.upsert(path, updated, current, true)
        }
        CheckedOp::RegexReplace {
            path,
            pattern,
            replacement,
            expect,
            expect_matches,
        } => {
            let current = state.files.get(path);
            if let Some(expect) = expect {
                check_expect(path, expect, current)?;
            }
            let content = live_content(state, path)?;
            let (updated, _) = regex_replace(content, pattern, replacement, *expect_matches)
                .map_err(|err| with_path(err, path))?;
            plan.upsert(path, updated, current, true)
        }
        CheckedOp::Patch { path, ops, expect } => {
            let current = state.files.get(path);
            check_expect(path, expect, current)?;
            let content = live_content(state, path)?;
            let updated = apply_json_patch(path, content, ops)?;
            plan.upsert(path, updated, current, true)
        }
        CheckedOp::Delete { path, expect } => {
            let current = state.files.get(path);
            check_expect(path, expect, current)?;
            plan.tombstone(path, current);
            Ok(())
        }
        CheckedOp::Move {
            from,
            to,
            expect_from,
            expect_to,
        } => {
            let source = state.files.get(from);
            let target = state.files.get(to);
            check_expect(from, expect_from, source)?;
            check_expect(to, expect_to, target)?;
            move_file(state, plan, from, to)
        }
        CheckedOp::MoveDir {
            from_prefix,
            expect_content_seq,
            moves,
        } => {
            let current_seq = content_seq(state.visible_rows_under(from_prefix, caller))
                .max(state.removed_seq(from_prefix));
            if current_seq > *expect_content_seq {
                return Err(FolliaError::Conflict(ConflictInfo::Folder {
                    prefix: from_prefix.clone(),
                    kind: FolderSeqKind::Content,
                    expected_seq: *expect_content_seq,
                    current_seq,
                }));
            }
            if moves.is_empty() {
                return Err(FolliaError::NotFound {
                    path: from_prefix.clone(),
                });
            }
            for (from, to) in moves {
                check_expect(to, &Expect::Absent, state.files.get(to))?;
                move_file(state, plan, from, to)?;
            }
            Ok(())
        }
    }
}

/// An `edit` with `rebase: true` whose `expect` failed.
struct StaleEdit<'a> {
    path: &'a str,
    old: &'a str,
    new: &'a str,
    expect: &'a Expect,
}

/// Contract point 7: applies a stale edit to the current content when
/// `rebase.rs` allows it, and records it in the plan; otherwise returns the
/// original conflict with the reason it was not rebased.
fn apply_rebased_edit(
    edit: &StaleEdit,
    conflict: FolliaError,
    state: &StateView,
    caller: &Caller,
    plan: &mut PlanBuilder,
) -> Result<(), FolliaError> {
    let Expect::Version(expected_version) = *edit.expect else {
        return Err(with_rebase_refusal(
            conflict,
            "only an edit based on a version can be rebased".into(),
        ));
    };
    let current = state.files.get(edit.path);
    let request = RebaseRequest {
        path: edit.path,
        expected_version,
        current,
        content: state.contents.get(edit.path).map(String::as_str),
        old: edit.old,
        new: edit.new,
        history: state.rebase.get(edit.path),
        history_floor_seq: state.history_floor_seq,
        caller,
    };
    match rebase_edit(&request) {
        Ok((rebased, updated)) => {
            plan.upsert(edit.path, updated, current, true)?;
            plan.rebased.push(rebased);
            Ok(())
        }
        Err(Refusal::Conflict(reason)) => Err(with_rebase_refusal(conflict, reason)),
        Err(Refusal::Error(error)) => Err(error),
    }
}

/// Adds the reason a rebase was refused to a file conflict.
fn with_rebase_refusal(conflict: FolliaError, reason: String) -> FolliaError {
    match conflict {
        FolliaError::Conflict(ConflictInfo::File {
            path,
            expected,
            current,
            ..
        }) => FolliaError::Conflict(ConflictInfo::File {
            path,
            expected,
            current,
            rebase_refused: Some(reason),
        }),
        other => other,
    }
}

/// Tombstones `from` and writes its content at `to`. Preconditions on both
/// paths must already have passed.
fn move_file(
    state: &StateView,
    plan: &mut PlanBuilder,
    from: &str,
    to: &str,
) -> Result<(), FolliaError> {
    let content = live_content(state, from)?.to_string();
    plan.tombstone(from, state.files.get(from));
    plan.upsert(to, content, state.files.get(to), false)
}

/// The content of a live file, or `not_found` when the path is missing or a
/// tombstone. A live file without content in the view is a caller bug.
fn live_content<'a>(state: &'a StateView, path: &str) -> Result<&'a str, FolliaError> {
    let is_live = state.files.get(path).is_some_and(FileState::is_live);
    if !is_live {
        return Err(FolliaError::NotFound {
            path: path.to_string(),
        });
    }
    state
        .contents
        .get(path)
        .map(String::as_str)
        .ok_or_else(|| FolliaError::invalid(format!("state view missing content for {path}")))
}

/// Fills in the path of a `match_count` error raised by an edit helper.
fn with_path(err: FolliaError, path: &str) -> FolliaError {
    match err {
        FolliaError::MatchCount {
            expected, found, ..
        } => FolliaError::MatchCount {
            path: path.to_string(),
            expected,
            found,
        },
        other => other,
    }
}

/// Collects changes and enforces the per-file and per-commit size limits,
/// and that no path is both a live file and a folder.
struct PlanBuilder<'a> {
    limits: &'a Limits,
    state: &'a StateView,
    changes: Vec<FileChange>,
    rebased: Vec<Rebased>,
    new_content_bytes: usize,
    /// Paths changed by earlier ops of this commit: true when made live,
    /// false when tombstoned. Consulted before `state`.
    overlay: BTreeMap<String, bool>,
}

impl<'a> PlanBuilder<'a> {
    fn new(limits: &'a Limits, state: &'a StateView) -> Self {
        PlanBuilder {
            limits,
            state,
            changes: Vec::new(),
            rebased: Vec::new(),
            new_content_bytes: 0,
            overlay: BTreeMap::new(),
        }
    }

    /// Whether a path is live after the ops applied so far.
    fn is_live(&self, path: &str) -> bool {
        match self.overlay.get(path) {
            Some(live) => *live,
            None => self.state.is_live(path),
        }
    }

    /// A new file must not sit under a live file, nor over a folder that
    /// still holds live files.
    fn check_no_collision(&self, path: &str) -> Result<(), FolliaError> {
        for (slash, _) in path.match_indices('/') {
            let ancestor = &path[..slash];
            if self.is_live(ancestor) {
                return Err(path_collision(path, ancestor));
            }
        }

        let folder = format!("{path}/");
        let in_state = self.state.entries_under(&folder).map(|(p, _)| p);
        let in_overlay = self
            .overlay
            .range(folder.clone()..)
            .take_while(|(p, _)| is_under(p, &folder))
            .map(|(p, _)| p);
        for descendant in in_state.chain(in_overlay) {
            if self.is_live(descendant) {
                return Err(path_collision(path, descendant));
            }
        }
        Ok(())
    }

    /// Adds new content for `path`. `counts_as_new` is false for moves,
    /// whose content is already stored and deduplicated by hash.
    fn upsert(
        &mut self,
        path: &str,
        content: String,
        current: Option<&FileState>,
        counts_as_new: bool,
    ) -> Result<(), FolliaError> {
        if content.len() > self.limits.max_file_bytes {
            return Err(FolliaError::too_large(format!(
                "{path} would be {} bytes; the limit is {}",
                content.len(),
                self.limits.max_file_bytes
            )));
        }
        if counts_as_new {
            self.new_content_bytes += content.len();
            if self.new_content_bytes > self.limits.max_commit_bytes {
                return Err(FolliaError::too_large(format!(
                    "commit content exceeds {} bytes",
                    self.limits.max_commit_bytes
                )));
            }
        }
        let created = !current.is_some_and(FileState::is_live);
        if created {
            self.check_no_collision(path)?;
        }
        self.overlay.insert(path.to_string(), true);
        self.changes.push(FileChange {
            path: path.to_string(),
            new_version: self.next_version(path, current),
            kind: ChangeKind::Upsert {
                content_hash: content_hash(&content),
                content,
                created,
            },
        });
        Ok(())
    }

    fn tombstone(&mut self, path: &str, current: Option<&FileState>) {
        self.overlay.insert(path.to_string(), false);
        self.changes.push(FileChange {
            path: path.to_string(),
            new_version: self.next_version(path, current),
            kind: ChangeKind::Tombstone,
        });
    }

    /// Contract point 4: versions never reset, tombstones included. A path
    /// without a row starts above any pruned tombstone it may have had.
    fn next_version(&self, path: &str, current: Option<&FileState>) -> u64 {
        match current {
            Some(row) => row.version + 1,
            None => self.state.retired_version(path) + 1,
        }
    }

    fn finish(self) -> CommitPlan {
        CommitPlan {
            changes: self.changes,
            rebased: self.rebased,
        }
    }
}

fn path_collision(path: &str, existing: &str) -> FolliaError {
    FolliaError::Conflict(ConflictInfo::PathCollision {
        path: path.to_string(),
        existing: existing.to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn human() -> Caller {
        Caller {
            identity: "ui".into(),
            kind: Kind::Human,
            admin: false,
            paths: vec!["**".into()],
        }
    }

    fn live(version: u64, seq: u64) -> FileState {
        FileState {
            version,
            deleted: false,
            content_hash: String::new(),
            commit_seq: seq,
            created_seq: seq,
        }
    }

    fn state_with(path: &str, row: FileState, content: &str) -> StateView {
        let mut state = StateView::default();
        state.files.insert(path.into(), row);
        state.contents.insert(path.into(), content.into());
        state
    }

    fn run(ops: Vec<Op>, state: &StateView) -> Result<CommitPlan, FolliaError> {
        let input = CommitInput {
            ops,
            ..CommitInput::default()
        };
        evaluate_commit(&input, state, &human(), &Limits::default())
    }

    #[test]
    fn entries_under_is_a_prefix_range() {
        let mut state = StateView::default();
        for path in ["a/1", "a/2", "a0", "b/1", "a"] {
            state.files.insert(path.into(), live(1, 1));
        }
        let paths: Vec<_> = state.entries_under("a/").map(|(p, _)| p.as_str()).collect();
        assert_eq!(paths, ["a/1", "a/2"]);
        assert_eq!(state.entries_under("").count(), 5);
    }

    #[test]
    fn empty_commit_is_invalid() {
        assert_eq!(
            run(vec![], &StateView::default()).unwrap_err().code(),
            "invalid"
        );
    }

    #[test]
    fn edit_bumps_version_and_hashes() {
        let state = state_with("a.md", live(5, 3), "hello world\n");
        let plan = run(
            vec![Op::Edit {
                path: "a.md".into(),
                old: "world".into(),
                new: "there".into(),
                expect: Some(Expect::Version(5)),
                rebase: false,
            }],
            &state,
        )
        .unwrap();
        assert_eq!(
            plan.changes,
            vec![FileChange {
                path: "a.md".into(),
                new_version: 6,
                kind: ChangeKind::Upsert {
                    content: "hello there\n".into(),
                    content_hash: content_hash("hello there\n"),
                    created: false,
                },
            }]
        );
    }

    #[test]
    fn edit_on_missing_file_is_not_found() {
        let err = run(
            vec![Op::Edit {
                path: "a.md".into(),
                old: "x".into(),
                new: "y".into(),
                expect: Some(Expect::Absent),
                rebase: false,
            }],
            &StateView::default(),
        )
        .unwrap_err();
        assert_eq!(
            err,
            FolliaError::NotFound {
                path: "a.md".into()
            }
        );
    }

    #[test]
    fn missing_content_in_view_is_reported() {
        let mut state = StateView::default();
        state.files.insert("a.md".into(), live(1, 1));
        let err = run(
            vec![Op::Edit {
                path: "a.md".into(),
                old: "x".into(),
                new: "y".into(),
                expect: Some(Expect::Version(1)),
                rebase: false,
            }],
            &state,
        )
        .unwrap_err();
        assert_eq!(err.code(), "invalid");
        assert!(err
            .to_string()
            .contains("state view missing content for a.md"));
    }

    #[test]
    fn delete_with_absent_is_invalid() {
        let err = run(
            vec![Op::Delete {
                path: "a.md".into(),
                expect: Some(Expect::Absent),
            }],
            &StateView::default(),
        )
        .unwrap_err();
        assert_eq!(err.code(), "invalid");
    }

    #[test]
    fn paths_are_normalized_in_the_plan() {
        let plan = run(
            vec![Op::Write {
                path: "cafe\u{301}.md".into(),
                content: "x".into(),
                expect: Some(Expect::Absent),
            }],
            &StateView::default(),
        )
        .unwrap();
        assert_eq!(plan.changes[0].path, "caf\u{e9}.md");
    }

    #[test]
    fn move_dir_into_itself_is_invalid() {
        let err = run(
            vec![Op::MoveDir {
                from_prefix: "a/".into(),
                to_prefix: "a/b/".into(),
                expect_content_seq: 0,
            }],
            &StateView::default(),
        )
        .unwrap_err();
        assert_eq!(err.code(), "invalid");
    }

    #[test]
    fn move_dir_of_empty_folder_is_not_found() {
        let err = run(
            vec![Op::MoveDir {
                from_prefix: "a/".into(),
                to_prefix: "b/".into(),
                expect_content_seq: 0,
            }],
            &StateView::default(),
        )
        .unwrap_err();
        assert_eq!(err, FolliaError::NotFound { path: "a/".into() });
    }

    #[test]
    fn move_dir_with_stale_content_seq_conflicts() {
        let state = state_with("a/x", live(1, 7), "x");
        let err = run(
            vec![Op::MoveDir {
                from_prefix: "a".into(),
                to_prefix: "b".into(),
                expect_content_seq: 6,
            }],
            &state,
        )
        .unwrap_err();
        assert!(matches!(
            err,
            FolliaError::Conflict(ConflictInfo::Folder {
                kind: FolderSeqKind::Content,
                current_seq: 7,
                ..
            })
        ));
    }

    #[test]
    fn commit_byte_limit_counts_all_new_content() {
        let limits = Limits {
            max_ops: 500,
            max_file_bytes: 10,
            max_commit_bytes: 15,
        };
        let write = |path: &str| Op::Write {
            path: path.into(),
            content: "12345678".into(),
            expect: Some(Expect::Absent),
        };
        let input = CommitInput {
            ops: vec![write("a"), write("b")],
            ..CommitInput::default()
        };
        let err = evaluate_commit(&input, &StateView::default(), &human(), &limits).unwrap_err();
        assert_eq!(err.code(), "too_large");
    }
}
