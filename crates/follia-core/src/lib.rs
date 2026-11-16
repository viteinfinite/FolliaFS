//! Follia's core: pure, I/O-free functions that hold all of Follia's
//! correctness logic (paths, hashing, edits, regex, JSON Patch, diffs,
//! preconditions, commit evaluation, path globs, JSON Schema validation,
//! blame attribution and explicit rebase).
//!
//! Nothing in this crate touches a file system, clock, random source or
//! network, so the same code runs natively and as WASM inside the writer.

pub mod blame;
pub mod blob;
pub mod commit;
pub mod diff;
pub mod edit;
pub mod error;
pub mod glob;
pub mod hash;
pub mod json_patch;
pub mod model;
pub mod path;
pub mod preconditions;
pub mod pruned;
pub mod rebase;
pub mod regex_edit;
pub mod validation;

pub use blame::{blame_lines, BlameLine, BlameVersion};
pub use blob::{decode_blob, encode_blob, EncodedBlob, COMPRESS_THRESHOLD};
pub use commit::{
    evaluate_commit, ChangeKind, CommitInput, CommitPlan, FileChange, Limits, StateView,
};
pub use diff::unified_diff;
pub use edit::{edit_match_count, str_replace};
pub use error::{ConflictInfo, CurrentState, FolderSeqKind, FolliaError};
pub use glob::{any_glob_matches, glob_matches, globs_cover_prefix, normalize_glob, ALL_PATHS};
pub use hash::content_hash;
pub use json_patch::apply_json_patch;
pub use model::{
    Caller, Expect, FileState, FolderPrecondition, Kind, Op, ReadPrecondition, RegexExpect,
};
pub use path::{is_reserved, is_under, normalize_path, normalize_prefix};
pub use preconditions::{check_expect, check_folder, content_seq, membership_seq};
pub use pruned::{parent_prefix, PrunedFolder};
pub use rebase::{InterveningCommit, RebaseHistory, Rebased, MAX_REBASE_COMMITS};
pub use regex_edit::regex_replace;
pub use validation::{parse_rules, rules_cover_path, Rule, SchemaError, RULES_PATH};

/// Version of this crate, reported by the writer's `_info` route.
pub const CORE_VERSION: &str = env!("CARGO_PKG_VERSION");
