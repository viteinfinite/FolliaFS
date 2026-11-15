//! The decisions of `push`, `pull` and `clone`, as pure functions over the
//! recorded state, the local files and the server's files.

use std::collections::{BTreeMap, BTreeSet, HashSet};

use follia_core::{normalize_path, Expect};
use serde::Serialize;

use super::ignore::IgnoreRules;
use super::scan::{LocalContent, Skipped};
use super::state::{Base, FileRecord, Theirs, META_DIR};

/// A live server file, as `list` shows it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerFile {
    pub version: u64,
    pub hash: String,
}

// --- Where server files can go -------------------------------------------------

/// Splits server files (by local path, in order) into those that can be
/// files of the working copy and those that cannot: under the metadata
/// folder, not a valid relative path, differing only in case from another
/// file (they would be one file on macOS and Windows), or below a path that
/// is a file itself.
pub fn place_files<'a>(paths: impl IntoIterator<Item = &'a str>) -> (Vec<String>, Vec<Skipped>) {
    let mut placed = Vec::new();
    let mut skipped = Vec::new();
    let mut files = HashSet::new();
    let mut folders = HashSet::new();
    for path in paths {
        match placement_problem(path, &files, &folders) {
            Some(reason) => skipped.push(Skipped::new(path, reason)),
            None => {
                let folded = path.to_lowercase();
                folders.extend(ancestors(&folded));
                files.insert(folded);
                placed.push(path.to_string());
            }
        }
    }
    (placed, skipped)
}

fn placement_problem(
    path: &str,
    files: &HashSet<String>,
    folders: &HashSet<String>,
) -> Option<&'static str> {
    if path == META_DIR || path.starts_with(&format!("{META_DIR}/")) {
        return Some("collides with the clone's metadata folder .follia-clone/");
    }
    if normalize_path(path).ok().as_deref() != Some(path) {
        return Some("not a valid relative path");
    }
    let folded = path.to_lowercase();
    if files.contains(&folded) || folders.contains(&folded) {
        return Some("differs only in case from another path");
    }
    if ancestors(&folded)
        .iter()
        .any(|folder| files.contains(folder))
    {
        return Some("a folder of its path is a file");
    }
    None
}

/// `a/b/c.md` → `["a", "a/b"]`.
fn ancestors(path: &str) -> Vec<String> {
    path.match_indices('/')
        .map(|(index, _)| path[..index].to_string())
        .collect()
}

// --- push -------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeKind {
    Added,
    Modified,
    Deleted,
}

/// A local change `push` sends, with the base it expects on the server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalChange {
    pub path: String,
    pub kind: ChangeKind,
    pub expect: Expect,
}

/// What `push` (and `status`) found.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct LocalChanges {
    pub changes: Vec<LocalChange>,
    /// Changed files that are not UTF-8 text.
    pub not_text: Vec<String>,
    /// Changed files with a conflict `pull` recorded, not yet resolved.
    pub unresolved: Vec<String>,
}

pub fn local_changes(
    records: &BTreeMap<String, FileRecord>,
    local: &BTreeMap<String, LocalContent>,
    ignore: &IgnoreRules,
) -> LocalChanges {
    let mut found = LocalChanges::default();
    for path in union(records.keys(), local.keys()) {
        let record = records.get(path);
        let content = local.get(path);
        if record.is_none() && ignore.matches(path) {
            continue;
        }
        let base = record.map_or(&Base::Absent, |record| &record.base);
        if is_clean(base, content) {
            continue;
        }
        let unresolved = record.is_some_and(|record| record.theirs.is_some())
            || matches!(base, Base::Unknown { .. });
        if unresolved {
            found.unresolved.push(path.clone());
            continue;
        }
        if content == Some(&LocalContent::NotText) {
            found.not_text.push(path.clone());
            continue;
        }
        let (kind, expect) = match (base, content) {
            (Base::Version { version, .. }, None) => {
                (ChangeKind::Deleted, Expect::Version(*version))
            }
            (Base::Version { version, .. }, Some(_)) => {
                (ChangeKind::Modified, Expect::Version(*version))
            }
            (_, _) => (ChangeKind::Added, Expect::Absent),
        };
        found.changes.push(LocalChange {
            path: path.clone(),
            kind,
            expect,
        });
    }
    found
}

/// What a change found on the server when `push` checked it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PushCheck {
    /// The server is still at the change's base: send it.
    Send,
    /// The server already has the local content (or both deleted it):
    /// nothing to send; record the server's version.
    AlreadyThere(Option<ServerFile>),
    /// The server changed the file since the base: the server wins.
    Conflict(Option<ServerFile>),
}

pub fn check_change(
    change: &LocalChange,
    local: Option<&LocalContent>,
    server: Option<&ServerFile>,
) -> PushCheck {
    let at_base = match (change.expect, server) {
        (Expect::Version(version), Some(file)) => file.version == version,
        (Expect::Absent, None) => true,
        _ => false,
    };
    if at_base {
        return PushCheck::Send;
    }
    let same = match (local.and_then(LocalContent::hash), server) {
        (Some(hash), Some(file)) => hash == file.hash,
        (None, None) => change.kind == ChangeKind::Deleted,
        _ => false,
    };
    if same {
        PushCheck::AlreadyThere(server.cloned())
    } else {
        PushCheck::Conflict(server.cloned())
    }
}

// --- pull -------------------------------------------------------------------

/// What `pull` does with one path.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PullAction {
    /// Nothing: in sync, or a local change waiting for `push`.
    Keep,
    /// The local file already matches the server (or the server is still
    /// at the base after a restore): record this version, keep the file.
    Record(ServerFile),
    /// The local file is unchanged: replace it with the server's (or create it).
    Write(ServerFile),
    /// The local file is unchanged and the server deleted it.
    Delete,
    /// Neither side has the file any more: drop the record.
    Forget,
    /// Both sides changed it: keep the local file, save the server's side
    /// (None: the server deleted it).
    Conflict(Option<ServerFile>),
}

/// `epoch_changed`: the namespace was restored, so recorded versions mean
/// nothing; a base is compared with the server by content hash instead.
pub fn pull_action(
    record: Option<&FileRecord>,
    local: Option<&LocalContent>,
    server: Option<&ServerFile>,
    epoch_changed: bool,
) -> PullAction {
    match (local, server) {
        (Some(content), Some(file)) if content.hash() == Some(file.hash.as_str()) => {
            return record_unless_current(record, file);
        }
        (None, None) => {
            return match record {
                Some(_) => PullAction::Forget,
                None => PullAction::Keep,
            };
        }
        _ => {}
    }
    let base = record.map_or(&Base::Absent, |record| &record.base);
    if server_at_base(base, server, epoch_changed) {
        return match server {
            Some(file) => record_unless_current(record, file),
            // Base absent and nothing on the server: an addition waiting
            // for push. A stale conflict record goes.
            None if record.is_some() => PullAction::Forget,
            None => PullAction::Keep,
        };
    }
    if !is_clean(base, local) {
        return PullAction::Conflict(server.cloned());
    }
    match server {
        Some(file) => PullAction::Write(file.clone()),
        None => PullAction::Delete,
    }
}

/// The record after `pull` saved a conflict: the base stays (it is what the
/// local edit started from), except after a restore, when its version no
/// longer means anything.
pub fn conflict_record(
    record: Option<&FileRecord>,
    server: Option<&ServerFile>,
    epoch_changed: bool,
) -> FileRecord {
    let base = match record.map(|record| &record.base) {
        Some(Base::Version { hash, .. }) if epoch_changed => Base::Unknown { hash: hash.clone() },
        Some(base) => base.clone(),
        None => Base::Absent,
    };
    let theirs = match server {
        Some(file) => Theirs::Live {
            version: file.version,
            hash: file.hash.clone(),
        },
        None => Theirs::Deleted,
    };
    FileRecord {
        base,
        theirs: Some(theirs),
    }
}

/// `follia resolve`: the local file is now based on the server's side.
/// None when there is nothing left to record (the server deleted it).
pub fn resolved_record(theirs: &Theirs) -> Option<FileRecord> {
    match theirs {
        Theirs::Live { version, hash } => Some(FileRecord::at_version(*version, hash.clone())),
        Theirs::Deleted => None,
    }
}

fn record_unless_current(record: Option<&FileRecord>, file: &ServerFile) -> PullAction {
    let current = FileRecord::at_version(file.version, file.hash.clone());
    if record == Some(&current) {
        PullAction::Keep
    } else {
        PullAction::Record(file.clone())
    }
}

/// True when the server still has the content the local file is based on.
fn server_at_base(base: &Base, server: Option<&ServerFile>, epoch_changed: bool) -> bool {
    match (base, server) {
        (Base::Absent, None) => true,
        (Base::Version { version, hash }, Some(file)) => {
            if epoch_changed {
                file.hash == *hash
            } else {
                file.version == *version
            }
        }
        (Base::Unknown { hash }, Some(file)) => file.hash == *hash,
        _ => false,
    }
}

/// True when the local file is exactly its base (both absent included).
fn is_clean(base: &Base, local: Option<&LocalContent>) -> bool {
    match (base, local) {
        (Base::Version { hash, .. } | Base::Unknown { hash }, Some(content)) => {
            content.hash() == Some(hash.as_str())
        }
        (Base::Absent, None) => true,
        _ => false,
    }
}

/// Every key of two maps, in order, once.
pub fn union<'a>(
    first: impl Iterator<Item = &'a String>,
    second: impl Iterator<Item = &'a String>,
) -> BTreeSet<&'a String> {
    first.chain(second).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(hash: &str) -> LocalContent {
        LocalContent::Text { hash: hash.into() }
    }

    fn server(version: u64, hash: &str) -> ServerFile {
        ServerFile {
            version,
            hash: hash.into(),
        }
    }

    fn at(version: u64, hash: &str) -> FileRecord {
        FileRecord::at_version(version, hash)
    }

    // --- place_files

    #[test]
    fn metadata_folder_case_twins_and_file_folders_are_skipped() {
        let paths = [
            ".follia-clone/state.json",
            ".follia/rules.json",
            "A.md",
            "a",
            "a.md",
            "a/b.md",
            "docs/x.md",
            "Docs",
        ];
        let (placed, skipped) = place_files(paths);
        assert_eq!(placed, [".follia/rules.json", "A.md", "a", "docs/x.md"]);
        let reasons: Vec<(&str, &str)> = skipped
            .iter()
            .map(|skip| (skip.path.as_str(), skip.reason.as_str()))
            .collect();
        assert_eq!(
            reasons,
            [
                (
                    ".follia-clone/state.json",
                    "collides with the clone's metadata folder .follia-clone/"
                ),
                ("a.md", "differs only in case from another path"),
                ("a/b.md", "a folder of its path is a file"),
                ("Docs", "differs only in case from another path"),
            ]
        );
    }

    #[test]
    fn paths_that_could_escape_are_skipped() {
        let (placed, skipped) = place_files(["../x", "/etc/passwd", "a/../../b", "a\\b", "ok"]);
        assert_eq!(placed, ["ok"]);
        assert_eq!(skipped.len(), 4);
        assert!(skipped
            .iter()
            .all(|skip| skip.reason == "not a valid relative path"));
    }

    // --- local_changes

    fn changes_of(records: &[(&str, FileRecord)], local: &[(&str, LocalContent)]) -> LocalChanges {
        let records = records
            .iter()
            .map(|(path, record)| (path.to_string(), record.clone()))
            .collect();
        let local = local
            .iter()
            .map(|(path, content)| (path.to_string(), content.clone()))
            .collect();
        local_changes(&records, &local, &IgnoreRules::parse("*.swp\n"))
    }

    #[test]
    fn modified_added_and_deleted_files_carry_their_bases() {
        let found = changes_of(
            &[
                ("same.md", at(1, "s")),
                ("mod.md", at(4, "m")),
                ("gone.md", at(2, "g")),
            ],
            &[
                ("same.md", text("s")),
                ("mod.md", text("m2")),
                ("new.md", text("n")),
                ("x.md.swp", text("w")),
            ],
        );
        assert_eq!(
            found.changes,
            [
                LocalChange {
                    path: "gone.md".into(),
                    kind: ChangeKind::Deleted,
                    expect: Expect::Version(2)
                },
                LocalChange {
                    path: "mod.md".into(),
                    kind: ChangeKind::Modified,
                    expect: Expect::Version(4)
                },
                LocalChange {
                    path: "new.md".into(),
                    kind: ChangeKind::Added,
                    expect: Expect::Absent
                },
            ]
        );
        assert!(found.not_text.is_empty());
        assert!(found.unresolved.is_empty());
    }

    #[test]
    fn tracked_files_are_never_ignored() {
        let found = changes_of(&[("x.swp", at(1, "a"))], &[("x.swp", text("b"))]);
        assert_eq!(found.changes[0].kind, ChangeKind::Modified);
    }

    #[test]
    fn binary_and_unresolved_changes_are_held_back() {
        let conflicted = FileRecord {
            theirs: Some(Theirs::Deleted),
            ..at(1, "a")
        };
        let restored = FileRecord {
            base: Base::Unknown { hash: "u".into() },
            theirs: None,
        };
        let found = changes_of(
            &[
                ("c.md", conflicted.clone()),
                ("r.md", restored),
                ("clean-c.md", conflicted),
            ],
            &[
                ("bin.png", LocalContent::NotText),
                ("c.md", text("b")),
                ("r.md", text("v")),
                ("clean-c.md", text("a")),
            ],
        );
        assert!(found.changes.is_empty());
        assert_eq!(found.not_text, ["bin.png"]);
        assert_eq!(found.unresolved, ["c.md", "r.md"]);
    }

    #[test]
    fn a_conflicting_addition_cannot_be_pushed_before_resolve() {
        let record = FileRecord {
            base: Base::Absent,
            theirs: Some(Theirs::Live {
                version: 2,
                hash: "t".into(),
            }),
        };
        let found = changes_of(&[("n.md", record)], &[("n.md", text("mine"))]);
        assert_eq!(found.unresolved, ["n.md"]);
    }

    // --- check_change

    #[test]
    fn push_checks_against_the_server() {
        let modified = LocalChange {
            path: "a".into(),
            kind: ChangeKind::Modified,
            expect: Expect::Version(3),
        };
        let mine = text("mine");
        assert_eq!(
            check_change(&modified, Some(&mine), Some(&server(3, "old"))),
            PushCheck::Send
        );
        assert_eq!(
            check_change(&modified, Some(&mine), Some(&server(4, "theirs"))),
            PushCheck::Conflict(Some(server(4, "theirs")))
        );
        assert_eq!(
            check_change(&modified, Some(&mine), None),
            PushCheck::Conflict(None)
        );
        assert_eq!(
            check_change(&modified, Some(&mine), Some(&server(4, "mine"))),
            PushCheck::AlreadyThere(Some(server(4, "mine")))
        );

        let added = LocalChange {
            path: "n".into(),
            kind: ChangeKind::Added,
            expect: Expect::Absent,
        };
        assert_eq!(check_change(&added, Some(&mine), None), PushCheck::Send);
        assert_eq!(
            check_change(&added, Some(&mine), Some(&server(1, "x"))),
            PushCheck::Conflict(Some(server(1, "x")))
        );

        let deleted = LocalChange {
            path: "d".into(),
            kind: ChangeKind::Deleted,
            expect: Expect::Version(2),
        };
        assert_eq!(
            check_change(&deleted, None, Some(&server(2, "d"))),
            PushCheck::Send
        );
        assert_eq!(
            check_change(&deleted, None, None),
            PushCheck::AlreadyThere(None)
        );
        assert_eq!(
            check_change(&deleted, None, Some(&server(3, "d2"))),
            PushCheck::Conflict(Some(server(3, "d2")))
        );
    }

    // --- pull_action

    #[test]
    fn clean_files_follow_the_server() {
        let record = at(1, "a");
        assert_eq!(
            pull_action(
                Some(&record),
                Some(&text("a")),
                Some(&server(1, "a")),
                false
            ),
            PullAction::Keep
        );
        assert_eq!(
            pull_action(
                Some(&record),
                Some(&text("a")),
                Some(&server(2, "b")),
                false
            ),
            PullAction::Write(server(2, "b"))
        );
        assert_eq!(
            pull_action(Some(&record), Some(&text("a")), None, false),
            PullAction::Delete
        );
        assert_eq!(
            pull_action(None, None, Some(&server(5, "n")), false),
            PullAction::Write(server(5, "n"))
        );
    }

    #[test]
    fn dirty_files_are_kept_and_conflict_only_when_the_server_moved() {
        let record = at(1, "a");
        let mine = text("mine");
        assert_eq!(
            pull_action(Some(&record), Some(&mine), Some(&server(1, "a")), false),
            PullAction::Keep
        );
        assert_eq!(
            pull_action(Some(&record), Some(&mine), Some(&server(2, "b")), false),
            PullAction::Conflict(Some(server(2, "b")))
        );
        assert_eq!(
            pull_action(Some(&record), Some(&mine), None, false),
            PullAction::Conflict(None)
        );
        // Deleted locally, changed on the server.
        assert_eq!(
            pull_action(Some(&record), None, Some(&server(2, "b")), false),
            PullAction::Conflict(Some(server(2, "b")))
        );
        // Deleted locally, unchanged on the server: waits for push.
        assert_eq!(
            pull_action(Some(&record), None, Some(&server(1, "a")), false),
            PullAction::Keep
        );
        // Untracked local file, same path created on the server.
        assert_eq!(
            pull_action(None, Some(&mine), Some(&server(1, "x")), false),
            PullAction::Conflict(Some(server(1, "x")))
        );
        assert_eq!(
            pull_action(None, Some(&mine), None, false),
            PullAction::Keep
        );
        assert_eq!(
            pull_action(
                None,
                Some(&LocalContent::NotText),
                Some(&server(1, "x")),
                false
            ),
            PullAction::Conflict(Some(server(1, "x")))
        );
    }

    #[test]
    fn matching_content_is_recorded_without_touching_the_file() {
        let record = at(1, "a");
        assert_eq!(
            pull_action(
                Some(&record),
                Some(&text("b")),
                Some(&server(3, "b")),
                false
            ),
            PullAction::Record(server(3, "b"))
        );
        assert_eq!(
            pull_action(Some(&record), None, None, false),
            PullAction::Forget
        );
        assert_eq!(pull_action(None, None, None, false), PullAction::Keep);
        let stale_conflict = conflict_record(Some(&record), Some(&server(2, "b")), false);
        assert_eq!(
            pull_action(
                Some(&stale_conflict),
                Some(&text("b")),
                Some(&server(2, "b")),
                false
            ),
            PullAction::Record(server(2, "b"))
        );
    }

    #[test]
    fn after_a_restore_bases_are_compared_by_content() {
        let record = at(7, "a");
        // Same content at another version: rebased, file untouched.
        assert_eq!(
            pull_action(
                Some(&record),
                Some(&text("mine")),
                Some(&server(2, "a")),
                true
            ),
            PullAction::Record(server(2, "a"))
        );
        // Same version number, other content: a conflict, never a keep.
        assert_eq!(
            pull_action(
                Some(&record),
                Some(&text("mine")),
                Some(&server(7, "z")),
                true
            ),
            PullAction::Conflict(Some(server(7, "z")))
        );
        assert_eq!(
            pull_action(Some(&record), Some(&text("a")), Some(&server(7, "z")), true),
            PullAction::Write(server(7, "z"))
        );
        let saved = conflict_record(Some(&record), Some(&server(7, "z")), true);
        assert_eq!(saved.base, Base::Unknown { hash: "a".into() });
    }

    #[test]
    fn conflict_records_keep_the_base_and_resolve_moves_it() {
        let saved = conflict_record(Some(&at(1, "a")), Some(&server(2, "b")), false);
        assert_eq!(saved.base, at(1, "a").base);
        let theirs = saved.theirs.clone().unwrap();
        assert_eq!(resolved_record(&theirs), Some(at(2, "b")));
        assert_eq!(resolved_record(&Theirs::Deleted), None);
        let added = conflict_record(None, Some(&server(1, "x")), false);
        assert_eq!(added.base, Base::Absent);
        // A conflicting addition whose server file went away again.
        assert_eq!(
            pull_action(Some(&added), Some(&text("mine")), None, false),
            PullAction::Forget
        );
    }
}
