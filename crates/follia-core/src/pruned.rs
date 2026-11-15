//! What history pruning leaves behind when it removes tombstones (contract
//! point 4: tombstones are only removed below the history floor).
//!
//! A tombstone does two jobs: its version keeps the path's version sequence
//! going (a stale `expect: N` must never match a later, different file at
//! the same path), and its commit seq counts in the folder sequences of
//! every prefix above it (contract point 3). Once a tombstone row is gone,
//! one small row per folder keeps both jobs done:
//!
//! - `max_child_version`: the highest version of a removed tombstone directly
//!   in that folder. A path with no row starts above it, so its versions
//!   never repeat one an old writer may still hold.
//! - `max_seq`: the highest commit seq of a removed tombstone anywhere under
//!   that folder. Folder sequences are at least this, as if the tombstones
//!   were still there.
//!
//! The writer keeps these rows (`pruned_folders`) and loads the ones a
//! commit needs into the [`StateView`](crate::StateView).

use serde::{Deserialize, Serialize};

/// The marks of the tombstones removed under one folder prefix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PrunedFolder {
    /// Highest commit seq of a tombstone removed anywhere under the prefix.
    pub max_seq: u64,
    /// Highest version of a tombstone removed directly in the folder.
    pub max_child_version: u64,
}

/// The folder prefix holding a normalized path: `a/b/c.md` → `a/b/`,
/// `c.md` → `""` (the root).
pub fn parent_prefix(path: &str) -> &str {
    match path.rfind('/') {
        Some(slash) => &path[..=slash],
        None => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parent_prefix_of_nested_and_root_paths() {
        assert_eq!(parent_prefix("a/b/c.md"), "a/b/");
        assert_eq!(parent_prefix("a/c.md"), "a/");
        assert_eq!(parent_prefix("c.md"), "");
    }
}
