//! Tool arguments: parsed strictly (unknown fields and wrong types are
//! refused) and checked before anything is sent. Paths and prefixes go
//! through the core's normalization, the same rules the server applies.
//!
//! There is deliberately no `expect` argument: a write is always based on
//! the version this server saw the model read (contract point 5), so a
//! model cannot get past a conflict by quoting the current version.

use follia_core::{normalize_path, normalize_prefix, Expect, Op, RegexExpect};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::Value;

use super::tools::{MAX_COMMIT_OPS, MAX_LEASE_TTL, MAX_LOG_LIMIT, MAX_READ_PATHS};

/// Arguments that cannot be used: the message goes back to the model.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ArgumentError(pub String);

type Checked<T> = Result<T, ArgumentError>;

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReadArgs {
    pub paths: Vec<String>,
    pub since_version: Option<u64>,
    pub at_seq: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PrefixArgs {
    #[serde(default)]
    pub prefix: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WriteArgs {
    pub path: String,
    pub content: String,
    #[serde(default)]
    pub create: bool,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EditArgs {
    pub path: String,
    pub old: String,
    pub new: String,
    #[serde(default)]
    pub rebase: bool,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RegexArgs {
    pub path: String,
    pub pattern: String,
    pub replacement: String,
    pub expect_matches: Option<usize>,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PatchArgs {
    pub path: String,
    pub patch: Vec<Value>,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommitArgs {
    pub ops: Vec<CommitOp>,
    pub message: Option<String>,
}

/// One op of the `commit` tool: the core's ops without their `expect`.
#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum CommitOp {
    Write {
        path: String,
        content: String,
        #[serde(default)]
        create: bool,
    },
    Edit {
        path: String,
        old: String,
        new: String,
        #[serde(default)]
        rebase: bool,
    },
    RegexReplace {
        path: String,
        pattern: String,
        replacement: String,
        expect_matches: Option<usize>,
    },
    Patch {
        path: String,
        patch: Vec<Value>,
    },
    Delete {
        path: String,
    },
    Move {
        from: String,
        to: String,
        #[serde(default)]
        overwrite: bool,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MvArgs {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub overwrite: bool,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RmArgs {
    pub path: String,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LogArgs {
    pub path: Option<String>,
    pub prefix: Option<String>,
    pub before_seq: Option<u64>,
    pub limit: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct BlameArgs {
    pub path: String,
    pub at_seq: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RevertArgs {
    pub seq: u64,
    pub paths: Option<Vec<String>>,
    pub message: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LeaseArgs {
    pub path: String,
    pub ttl_seconds: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PathArgs {
    pub path: String,
}

/// Parses a tool's `arguments` (absent means `{}`) into its type.
pub fn parse<T: DeserializeOwned>(tool: &str, arguments: Option<Value>) -> Checked<T> {
    let arguments = arguments.unwrap_or_else(|| Value::Object(Default::default()));
    if !arguments.is_object() {
        return Err(ArgumentError(format!(
            "the arguments of `{tool}` must be a JSON object"
        )));
    }
    serde_json::from_value(arguments)
        .map_err(|error| ArgumentError(format!("invalid arguments for `{tool}`: {error}")))
}

impl ReadArgs {
    pub fn check(&self) -> Checked<()> {
        if self.paths.is_empty() || self.paths.len() > MAX_READ_PATHS {
            return Err(ArgumentError(format!(
                "paths must list 1 to {MAX_READ_PATHS} files"
            )));
        }
        for path in &self.paths {
            check_path(path)?;
        }
        if self.since_version.is_some() && self.paths.len() != 1 {
            return Err(ArgumentError("since_version needs exactly one path".into()));
        }
        if self.since_version.is_some() && self.at_seq.is_some() {
            return Err(ArgumentError(
                "since_version and at_seq cannot be combined".into(),
            ));
        }
        Ok(())
    }
}

impl PrefixArgs {
    pub fn check(&self) -> Checked<()> {
        check_prefix(&self.prefix)
    }
}

impl LogArgs {
    pub fn check(&self) -> Checked<()> {
        if self.path.is_some() && self.prefix.is_some() {
            return Err(ArgumentError("give path or prefix, not both".into()));
        }
        if let Some(path) = &self.path {
            check_path(path)?;
        }
        if let Some(prefix) = &self.prefix {
            check_prefix(prefix)?;
        }
        check_range("limit", self.limit, 1, MAX_LOG_LIMIT)?;
        check_range("before_seq", self.before_seq, 1, u64::MAX)
    }
}

impl BlameArgs {
    pub fn check(&self) -> Checked<()> {
        check_path(&self.path)
    }
}

impl RevertArgs {
    pub fn check(&self) -> Checked<()> {
        check_range("seq", Some(self.seq), 1, u64::MAX)?;
        if let Some(paths) = &self.paths {
            if paths.is_empty() {
                return Err(ArgumentError(
                    "paths must list at least one file (omit it to revert the whole commit)".into(),
                ));
            }
            for path in paths {
                check_path(path)?;
            }
        }
        Ok(())
    }
}

impl LeaseArgs {
    pub fn check(&self) -> Checked<()> {
        check_path(&self.path)?;
        check_range("ttl_seconds", self.ttl_seconds, 1, MAX_LEASE_TTL)
    }
}

impl PathArgs {
    pub fn check(&self) -> Checked<()> {
        check_path(&self.path)
    }
}

impl WriteArgs {
    pub fn into_commit_op(self) -> (CommitOp, Option<String>) {
        let op = CommitOp::Write {
            path: self.path,
            content: self.content,
            create: self.create,
        };
        (op, self.message)
    }
}

impl EditArgs {
    pub fn into_commit_op(self) -> (CommitOp, Option<String>) {
        let op = CommitOp::Edit {
            path: self.path,
            old: self.old,
            new: self.new,
            rebase: self.rebase,
        };
        (op, self.message)
    }
}

impl RegexArgs {
    pub fn into_commit_op(self) -> (CommitOp, Option<String>) {
        let op = CommitOp::RegexReplace {
            path: self.path,
            pattern: self.pattern,
            replacement: self.replacement,
            expect_matches: self.expect_matches,
        };
        (op, self.message)
    }
}

impl PatchArgs {
    pub fn into_commit_op(self) -> (CommitOp, Option<String>) {
        let op = CommitOp::Patch {
            path: self.path,
            patch: self.patch,
        };
        (op, self.message)
    }
}

impl MvArgs {
    pub fn into_commit_op(self) -> (CommitOp, Option<String>) {
        let op = CommitOp::Move {
            from: self.from,
            to: self.to,
            overwrite: self.overwrite,
        };
        (op, self.message)
    }
}

impl RmArgs {
    pub fn into_commit_op(self) -> (CommitOp, Option<String>) {
        (CommitOp::Delete { path: self.path }, self.message)
    }
}

impl CommitArgs {
    pub fn check(&self) -> Checked<()> {
        if self.ops.is_empty() || self.ops.len() > MAX_COMMIT_OPS {
            return Err(ArgumentError(format!(
                "ops must list 1 to {MAX_COMMIT_OPS} operations"
            )));
        }
        Ok(())
    }
}

impl CommitOp {
    /// The path this op is named after in a default commit message.
    pub fn path(&self) -> &str {
        match self {
            CommitOp::Write { path, .. }
            | CommitOp::Edit { path, .. }
            | CommitOp::RegexReplace { path, .. }
            | CommitOp::Patch { path, .. }
            | CommitOp::Delete { path } => path,
            CommitOp::Move { from, .. } => from,
        }
    }

    /// The `to` of a move that replaces an existing file: its base version
    /// comes from the session like `from`'s.
    pub fn overwrites(&self) -> Option<&str> {
        match self {
            CommitOp::Move {
                to,
                overwrite: true,
                ..
            } => Some(to),
            _ => None,
        }
    }

    /// The core op with its `expect` left for the session to fill: None
    /// (the version the model read), or `absent` for a file to create. A
    /// move's `expect_to` is filled as `absent` unless it overwrites.
    pub fn into_core(self) -> Checked<Op> {
        Ok(match self {
            CommitOp::Write {
                path,
                content,
                create,
            } => Op::Write {
                path: checked_path(path)?,
                content,
                expect: create.then_some(Expect::Absent),
            },
            CommitOp::Edit {
                path,
                old,
                new,
                rebase,
            } => {
                if old.is_empty() {
                    return Err(ArgumentError("old must not be empty".into()));
                }
                Op::Edit {
                    path: checked_path(path)?,
                    old,
                    new,
                    expect: None,
                    rebase,
                }
            }
            CommitOp::RegexReplace {
                path,
                pattern,
                replacement,
                expect_matches,
            } => {
                if pattern.is_empty() {
                    return Err(ArgumentError("pattern must not be empty".into()));
                }
                Op::RegexReplace {
                    path: checked_path(path)?,
                    pattern,
                    replacement,
                    expect: None::<RegexExpect>,
                    expect_matches,
                }
            }
            CommitOp::Patch { path, patch } => Op::Patch {
                path: checked_path(path)?,
                ops: checked_patch(patch)?,
                expect: None,
            },
            CommitOp::Delete { path } => Op::Delete {
                path: checked_path(path)?,
                expect: None,
            },
            CommitOp::Move { from, to, .. } => Op::Move {
                from: checked_path(from)?,
                to: checked_path(to)?,
                expect_from: None,
                expect_to: None,
            },
        })
    }
}

fn checked_path(path: String) -> Checked<String> {
    check_path(&path)?;
    Ok(path)
}

fn check_path(path: &str) -> Checked<()> {
    normalize_path(path)
        .map(|_| ())
        .map_err(|error| ArgumentError(format!("invalid path {path:?}: {error}")))
}

fn check_prefix(prefix: &str) -> Checked<()> {
    normalize_prefix(prefix)
        .map(|_| ())
        .map_err(|error| ArgumentError(format!("invalid prefix {prefix:?}: {error}")))
}

fn check_range(name: &str, value: Option<u64>, min: u64, max: u64) -> Checked<()> {
    match value {
        Some(value) if value < min || value > max => Err(ArgumentError(format!(
            "{name} must be between {min} and {max}"
        ))),
        _ => Ok(()),
    }
}

/// A JSON Patch: a non-empty array of objects with a string `op` and
/// `path`. The core checks the rest when it applies it.
fn checked_patch(patch: Vec<Value>) -> Checked<Value> {
    if patch.is_empty() {
        return Err(ArgumentError(
            "patch must list at least one operation".into(),
        ));
    }
    for operation in &patch {
        let has = |key: &str| operation.get(key).is_some_and(Value::is_string);
        if !operation.is_object() || !has("op") || !has("path") {
            return Err(ArgumentError(
                "each patch operation must be an object with string `op` and `path`".into(),
            ));
        }
    }
    Ok(Value::Array(patch))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse_as<T: DeserializeOwned>(value: Value) -> Checked<T> {
        parse("tool", Some(value))
    }

    #[test]
    fn unknown_fields_and_wrong_types_are_refused() {
        let error =
            parse_as::<EditArgs>(json!({"path": "a.md", "old": "x", "new": "y", "expect": 3}))
                .unwrap_err();
        assert!(error.0.contains("unknown field `expect`"), "{}", error.0);
        assert!(parse_as::<ReadArgs>(json!({"paths": "a.md"})).is_err());
        assert!(parse_as::<ReadArgs>(json!({"paths": ["a.md"], "since_version": "3"})).is_err());
        assert!(parse_as::<EditArgs>(json!({"path": "a.md", "old": "x"})).is_err());
        assert!(parse::<PrefixArgs>("list", Some(json!(["x"]))).is_err());
        // Absent arguments are an empty object.
        let args: PrefixArgs = parse("list", None).unwrap();
        assert_eq!(args.prefix, "");
    }

    #[test]
    fn read_limits() {
        let read = |value: Value| parse_as::<ReadArgs>(value).unwrap().check();
        assert!(read(json!({"paths": ["a.md", "b/c.json"]})).is_ok());
        assert!(read(json!({"paths": []})).is_err());
        assert!(read(json!({"paths": ["../etc/passwd"]})).is_err());
        assert!(read(json!({"paths": ["a.md", "b.md"], "since_version": 2})).is_err());
        assert!(read(json!({"paths": ["a.md"], "since_version": 2, "at_seq": 4})).is_err());
        let many: Vec<String> = (0..=MAX_READ_PATHS).map(|i| format!("f{i}.md")).collect();
        assert!(read(json!({ "paths": many })).is_err());
    }

    #[test]
    fn ranges_are_checked() {
        let log = |value: Value| parse_as::<LogArgs>(value).unwrap().check();
        assert!(log(json!({"limit": 20})).is_ok());
        assert!(log(json!({"limit": 0})).is_err());
        assert!(log(json!({"limit": 501})).is_err());
        assert!(log(json!({"path": "a.md", "prefix": "t/"})).is_err());
        let lease = |value: Value| parse_as::<LeaseArgs>(value).unwrap().check();
        assert!(lease(json!({"path": "a.md", "ttl_seconds": 3600})).is_ok());
        assert!(lease(json!({"path": "a.md", "ttl_seconds": 3601})).is_err());
        let revert = |value: Value| parse_as::<RevertArgs>(value).unwrap().check();
        assert!(revert(json!({"seq": 0})).is_err());
        assert!(revert(json!({"seq": 3, "paths": []})).is_err());
        assert!(revert(json!({"seq": 3, "paths": ["a.md"]})).is_ok());
    }

    #[test]
    fn single_ops_carry_no_version_but_create_is_absent() {
        let write: WriteArgs =
            parse_as(json!({"path": "a.md", "content": "x", "create": true})).unwrap();
        let op = write.into_commit_op().0.into_core().unwrap();
        assert!(matches!(
            op,
            Op::Write {
                expect: Some(Expect::Absent),
                ..
            }
        ));
        let edit: EditArgs = parse_as(json!({"path": "a.md", "old": "x", "new": "y"})).unwrap();
        assert!(matches!(
            edit.into_commit_op().0.into_core().unwrap(),
            Op::Edit { expect: None, .. }
        ));
        let empty: EditArgs = parse_as(json!({"path": "a.md", "old": "", "new": "y"})).unwrap();
        assert!(empty.into_commit_op().0.into_core().is_err());
    }

    #[test]
    fn commit_ops_are_tagged_and_closed() {
        let commit: CommitArgs = parse_as(json!({"ops": [
            {"op": "edit", "path": "data/prices.json", "old": "1", "new": "2"},
            {"op": "write", "path": "data/new.json", "content": "{}", "create": true},
            {"op": "move", "from": "a.md", "to": "b.md", "overwrite": true}
        ]}))
        .unwrap();
        assert!(commit.check().is_ok());
        assert_eq!(commit.message, None);
        assert_eq!(commit.ops[2].overwrites(), Some("b.md"));
        assert_eq!(commit.ops[2].path(), "a.md");
        assert_eq!(commit.ops[0].overwrites(), None);

        let unknown = parse_as::<CommitArgs>(json!({"ops": [{"op": "exec", "path": "a"}]}));
        assert!(unknown.is_err());
        let extra =
            parse_as::<CommitArgs>(json!({"ops": [{"op": "delete", "path": "a", "expect": 2}]}));
        assert!(extra.is_err());
        let empty: CommitArgs = parse_as(json!({"ops": []})).unwrap();
        assert!(empty.check().is_err());
    }

    #[test]
    fn patches_must_be_operation_objects() {
        let ok = CommitOp::Patch {
            path: "a.json".into(),
            patch: vec![json!({"op": "replace", "path": "/a", "value": 1})],
        };
        assert!(ok.into_core().is_ok());
        for patch in [vec![], vec![json!(1)], vec![json!({"op": "add"})]] {
            let op = CommitOp::Patch {
                path: "a.json".into(),
                patch,
            };
            assert!(op.into_core().is_err());
        }
    }
}
