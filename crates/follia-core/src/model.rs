//! Protocol and data types shared by the evaluator and its callers.

use std::fmt;

use serde::de::{self, Deserializer, Visitor};
use serde::{Deserialize, Serialize, Serializer};
use serde_json::Value;

use crate::glob::{any_glob_matches, ALL_PATHS};

/// The version a write was based on: a version number, or `absent` for a
/// create (contract points 2 and 4).
///
/// JSON form: `5` or `"absent"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Expect {
    /// The path must not exist, or be a tombstone.
    Absent,
    /// The path must be live at exactly this version.
    Version(u64),
}

impl Serialize for Expect {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Expect::Absent => serializer.serialize_str("absent"),
            Expect::Version(version) => serializer.serialize_u64(*version),
        }
    }
}

impl<'de> Deserialize<'de> for Expect {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(ExpectVisitor)
    }
}

struct ExpectVisitor;

impl Visitor<'_> for ExpectVisitor {
    type Value = Expect;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a version number or the string \"absent\"")
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<Expect, E> {
        Ok(Expect::Version(value))
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<Expect, E> {
        u64::try_from(value)
            .map(Expect::Version)
            .map_err(|_| E::custom("version must not be negative"))
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<Expect, E> {
        if value == "absent" {
            Ok(Expect::Absent)
        } else {
            Err(E::invalid_value(de::Unexpected::Str(value), &self))
        }
    }
}

/// The base version of a `regex_replace`: like [`Expect`], or `any` to
/// replace in whatever version is current (contract point 2: the opt-out,
/// refused for agents).
///
/// JSON form: `5`, `"absent"` or `"any"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegexExpect {
    Expect(Expect),
    /// No version check: the replacement applies to the current content.
    Any,
}

impl Serialize for RegexExpect {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            RegexExpect::Expect(expect) => expect.serialize(serializer),
            RegexExpect::Any => serializer.serialize_str("any"),
        }
    }
}

impl<'de> Deserialize<'de> for RegexExpect {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(RegexExpectVisitor)
    }
}

struct RegexExpectVisitor;

impl Visitor<'_> for RegexExpectVisitor {
    type Value = RegexExpect;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("a version number, \"absent\" or \"any\"")
    }

    fn visit_u64<E: de::Error>(self, value: u64) -> Result<RegexExpect, E> {
        ExpectVisitor.visit_u64(value).map(RegexExpect::Expect)
    }

    fn visit_i64<E: de::Error>(self, value: i64) -> Result<RegexExpect, E> {
        ExpectVisitor.visit_i64(value).map(RegexExpect::Expect)
    }

    fn visit_str<E: de::Error>(self, value: &str) -> Result<RegexExpect, E> {
        if value == "any" {
            return Ok(RegexExpect::Any);
        }
        if value == "absent" {
            return Ok(RegexExpect::Expect(Expect::Absent));
        }
        Err(E::invalid_value(de::Unexpected::Str(value), &self))
    }
}

/// One row of the `files` table, tombstones included.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileState {
    /// Per-path monotonic version, never reset (contract point 4).
    pub version: u64,
    /// True for a tombstone.
    pub deleted: bool,
    pub content_hash: String,
    /// Seq of the commit that last changed this row.
    pub commit_seq: u64,
    /// Seq at which the path last became live; drives `membership_seq`.
    pub created_seq: u64,
}

impl FileState {
    /// True when the row is a live file, not a tombstone.
    pub fn is_live(&self) -> bool {
        !self.deleted
    }
}

/// One operation of a commit ("Operations and protocol").
///
/// `expect` is optional in the type so that a missing one becomes a clear
/// `invalid` error from the evaluator (contract point 2), not a parse error.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Op {
    Write {
        path: String,
        content: String,
        #[serde(default)]
        expect: Option<Expect>,
    },
    Edit {
        path: String,
        old: String,
        new: String,
        #[serde(default)]
        expect: Option<Expect>,
        /// Explicit rebase (contract point 7): when `expect` is stale only
        /// because of the caller's own commits, apply the edit to the
        /// current content instead of failing (see `rebase.rs`). Omitted
        /// from JSON when false, so payload hashes of older commits stay
        /// the same.
        #[serde(default, skip_serializing_if = "is_false")]
        rebase: bool,
    },
    RegexReplace {
        path: String,
        pattern: String,
        replacement: String,
        /// `"any"` opts out of the version check; refused for agents.
        #[serde(default)]
        expect: Option<RegexExpect>,
        #[serde(default)]
        expect_matches: Option<usize>,
    },
    Patch {
        path: String,
        ops: Value,
        #[serde(default)]
        expect: Option<Expect>,
    },
    Delete {
        path: String,
        #[serde(default)]
        expect: Option<Expect>,
    },
    Move {
        from: String,
        to: String,
        #[serde(default)]
        expect_from: Option<Expect>,
        #[serde(default)]
        expect_to: Option<Expect>,
    },
    MoveDir {
        from_prefix: String,
        to_prefix: String,
        expect_content_seq: u64,
    },
}

/// A file the commit relied on reading, with the version it saw (contract point 3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReadPrecondition {
    pub path: String,
    pub version: Expect,
}

/// A folder the commit relied on listing (contract point 3). Exactly one of
/// the two sequences must be set.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FolderPrecondition {
    pub prefix: String,
    #[serde(default)]
    pub membership_seq: Option<u64>,
    #[serde(default)]
    pub content_seq: Option<u64>,
}

/// The kind of author of a commit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Agent,
    Human,
    System,
}

/// Who is committing, as established by authentication.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Caller {
    pub identity: String,
    pub kind: Kind,
    pub admin: bool,
    /// Path globs the caller's token may read and change (normalized, see
    /// `glob.rs`). Every path when omitted.
    #[serde(default = "all_paths")]
    pub paths: Vec<String>,
}

impl Caller {
    /// True when the caller's token covers `path` (a normalized path).
    pub fn can_access(&self, path: &str) -> bool {
        any_glob_matches(&self.paths, path)
    }
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn all_paths() -> Vec<String> {
    vec![ALL_PATHS.to_string()]
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn expect_json_forms() {
        assert_eq!(serde_json::to_value(Expect::Version(5)).unwrap(), json!(5));
        assert_eq!(
            serde_json::to_value(Expect::Absent).unwrap(),
            json!("absent")
        );
        assert_eq!(
            serde_json::from_value::<Expect>(json!(5)).unwrap(),
            Expect::Version(5)
        );
        assert_eq!(
            serde_json::from_value::<Expect>(json!("absent")).unwrap(),
            Expect::Absent
        );
        assert!(serde_json::from_value::<Expect>(json!("present")).is_err());
        assert!(serde_json::from_value::<Expect>(json!(-1)).is_err());
        assert!(serde_json::from_value::<Expect>(json!(1.5)).is_err());
    }

    #[test]
    fn op_parses_from_protocol_json() {
        let op: Op = serde_json::from_value(json!({
            "op": "write", "path": "a.md", "content": "hi", "expect": "absent"
        }))
        .unwrap();
        assert_eq!(
            op,
            Op::Write {
                path: "a.md".into(),
                content: "hi".into(),
                expect: Some(Expect::Absent)
            }
        );
    }

    #[test]
    fn missing_expect_parses_as_none() {
        let op: Op = serde_json::from_value(json!({"op": "delete", "path": "a.md"})).unwrap();
        assert_eq!(
            op,
            Op::Delete {
                path: "a.md".into(),
                expect: None
            }
        );
    }

    #[test]
    fn regex_replace_defaults() {
        let op: Op = serde_json::from_value(json!({
            "op": "regex_replace", "path": "a", "pattern": "x", "replacement": "y"
        }))
        .unwrap();
        assert!(matches!(
            op,
            Op::RegexReplace {
                expect: None,
                expect_matches: None,
                ..
            }
        ));
    }

    #[test]
    fn regex_expect_json_forms() {
        let parse = |value| serde_json::from_value::<RegexExpect>(value);
        assert_eq!(parse(json!("any")).unwrap(), RegexExpect::Any);
        assert_eq!(
            parse(json!(3)).unwrap(),
            RegexExpect::Expect(Expect::Version(3))
        );
        assert_eq!(
            parse(json!("absent")).unwrap(),
            RegexExpect::Expect(Expect::Absent)
        );
        assert!(parse(json!("anything")).is_err());
        assert_eq!(
            serde_json::to_value(RegexExpect::Any).unwrap(),
            json!("any")
        );
        assert_eq!(
            serde_json::to_value(RegexExpect::Expect(Expect::Version(2))).unwrap(),
            json!(2)
        );
    }

    #[test]
    fn caller_paths_default_to_everything() {
        let caller: Caller =
            serde_json::from_value(json!({"identity": "a", "kind": "agent", "admin": false}))
                .unwrap();
        assert_eq!(caller.paths, ["**"]);
        assert!(caller.can_access(".follia/rules.json"));

        let scoped = Caller {
            paths: vec!["talks/**".into()],
            ..caller
        };
        assert!(scoped.can_access("talks/a.md"));
        assert!(!scoped.can_access("deck/index.html"));
    }

    #[test]
    fn move_dir_parses() {
        let op: Op = serde_json::from_value(json!({
            "op": "move_dir", "from_prefix": "a/", "to_prefix": "b/", "expect_content_seq": 3
        }))
        .unwrap();
        assert!(matches!(
            op,
            Op::MoveDir {
                expect_content_seq: 3,
                ..
            }
        ));
    }
}
