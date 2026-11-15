//! One test per contract scenario from docs/SPEC.md ("Concurrency and
//! correctness"), run against the pure commit evaluator.

use follia_core::preconditions::content_seq;
use follia_core::{
    content_hash, evaluate_commit, membership_seq, Caller, ChangeKind, CommitInput, CommitPlan,
    ConflictInfo, CurrentState, Expect, FileChange, FileState, FolderPrecondition, FolderSeqKind,
    FolliaError, Kind, Limits, Op, ReadPrecondition, RegexExpect, StateView,
};
use serde_json::json;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn agent() -> Caller {
    Caller {
        identity: "agent-1".into(),
        kind: Kind::Agent,
        admin: false,
        paths: vec!["**".into()],
    }
}

fn human() -> Caller {
    Caller {
        identity: "simone".into(),
        kind: Kind::Human,
        admin: false,
        paths: vec!["**".into()],
    }
}

fn admin() -> Caller {
    Caller {
        identity: "owner".into(),
        kind: Kind::Human,
        admin: true,
        paths: vec!["**".into()],
    }
}

/// A small in-memory namespace that applies plans the way storage will:
/// each commit gets the next seq, created_seq is set when a path becomes live.
#[derive(Default)]
struct Namespace {
    state: StateView,
    seq: u64,
}

impl Namespace {
    fn commit(&mut self, caller: &Caller, input: CommitInput) -> Result<CommitPlan, FolliaError> {
        let plan = evaluate_commit(&input, &self.state, caller, &Limits::default())?;
        self.seq += 1;
        for change in &plan.changes {
            self.apply(change);
        }
        Ok(plan)
    }

    fn apply(&mut self, change: &FileChange) {
        let previous_created = self
            .state
            .files
            .get(&change.path)
            .map(|row| row.created_seq);
        match &change.kind {
            ChangeKind::Upsert {
                content,
                content_hash,
                created,
            } => {
                let created_seq = if *created {
                    self.seq
                } else {
                    previous_created.unwrap_or(self.seq)
                };
                self.state.files.insert(
                    change.path.clone(),
                    FileState {
                        version: change.new_version,
                        deleted: false,
                        content_hash: content_hash.clone(),
                        commit_seq: self.seq,
                        created_seq,
                    },
                );
                self.state
                    .contents
                    .insert(change.path.clone(), content.clone());
            }
            ChangeKind::Tombstone => {
                self.state.files.insert(
                    change.path.clone(),
                    FileState {
                        version: change.new_version,
                        deleted: true,
                        content_hash: String::new(),
                        commit_seq: self.seq,
                        created_seq: previous_created.unwrap_or(self.seq),
                    },
                );
                self.state.contents.remove(&change.path);
            }
        }
    }

    fn row(&self, path: &str) -> &FileState {
        &self.state.files[path]
    }

    fn content(&self, path: &str) -> &str {
        &self.state.contents[path]
    }

    /// Writes a file with `expect: absent` as a human, returning its version.
    fn seed(&mut self, path: &str, content: &str) -> u64 {
        self.commit(&human(), ops(vec![write(path, content, Expect::Absent)]))
            .unwrap();
        self.row(path).version
    }

    fn membership_seq(&self, prefix: &str) -> u64 {
        membership_seq(self.state.entries_under(prefix).map(|(_, row)| row))
    }

    fn content_seq(&self, prefix: &str) -> u64 {
        content_seq(self.state.entries_under(prefix).map(|(_, row)| row))
    }
}

fn ops(ops: Vec<Op>) -> CommitInput {
    CommitInput {
        ops,
        message: "test".into(),
        ..CommitInput::default()
    }
}

fn write(path: &str, content: &str, expect: Expect) -> Op {
    Op::Write {
        path: path.into(),
        content: content.into(),
        expect: Some(expect),
    }
}

fn edit(path: &str, old: &str, new: &str, expect: Expect) -> Op {
    Op::Edit {
        path: path.into(),
        old: old.into(),
        new: new.into(),
        expect: Some(expect),
        rebase: false,
    }
}

fn delete(path: &str, expect: Expect) -> Op {
    Op::Delete {
        path: path.into(),
        expect: Some(expect),
    }
}

fn version(v: u64) -> Expect {
    Expect::Version(v)
}

fn assert_file_conflict(err: FolliaError, path: &str) {
    match err {
        FolliaError::Conflict(ConflictInfo::File { path: p, .. }) => assert_eq!(p, path),
        other => panic!("expected a file conflict on {path}, got {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// Contract point 2: strict by default
// ---------------------------------------------------------------------------

#[test]
fn uc1_3_stale_write_conflicts() {
    let mut ns = Namespace::default();
    let v1 = ns.seed("talks/2026-12-my-talk.md", "Abstract: old\n");

    // The human saves first, based on v1.
    ns.commit(
        &human(),
        ops(vec![edit(
            "talks/2026-12-my-talk.md",
            "old",
            "human",
            version(v1),
        )]),
    )
    .unwrap();

    // The agent, also based on v1, is rejected and nothing is overwritten.
    let err = ns
        .commit(
            &agent(),
            ops(vec![write(
                "talks/2026-12-my-talk.md",
                "Abstract: agent\n",
                version(v1),
            )]),
        )
        .unwrap_err();
    assert_eq!(
        err,
        FolliaError::Conflict(ConflictInfo::File {
            path: "talks/2026-12-my-talk.md".into(),
            expected: version(1),
            current: CurrentState {
                version: Some(2),
                deleted: false,
                content_hash: Some(content_hash("Abstract: human\n")),
            },
            rebase_refused: None,
        })
    );
    assert_eq!(ns.content("talks/2026-12-my-talk.md"), "Abstract: human\n");
}

#[test]
fn missing_expect_is_refused() {
    let mut ns = Namespace::default();
    ns.seed("a.md", "x");
    let missing = vec![
        Op::Write {
            path: "a.md".into(),
            content: "y".into(),
            expect: None,
        },
        Op::Edit {
            path: "a.md".into(),
            old: "x".into(),
            new: "y".into(),
            expect: None,
            rebase: false,
        },
        Op::Patch {
            path: "a.md".into(),
            ops: json!([]),
            expect: None,
        },
        Op::Delete {
            path: "a.md".into(),
            expect: None,
        },
        Op::Move {
            from: "a.md".into(),
            to: "b.md".into(),
            expect_from: Some(version(1)),
            expect_to: None,
        },
        Op::RegexReplace {
            path: "a.md".into(),
            pattern: "x".into(),
            replacement: "y".into(),
            expect: None,
            expect_matches: None,
        },
    ];
    for op in missing {
        let err = ns.commit(&human(), ops(vec![op.clone()])).unwrap_err();
        assert_eq!(err.code(), "invalid", "{op:?}");
        assert!(err.to_string().contains("no `expect`"), "{err}");
    }
}

#[test]
fn regex_any_allowed_for_human() {
    let mut ns = Namespace::default();
    ns.seed("deck/index.html", "<h1>Old</h1>\n");
    let plan = ns
        .commit(
            &human(),
            ops(vec![Op::RegexReplace {
                path: "deck/index.html".into(),
                pattern: "<h1>(.*)</h1>".into(),
                replacement: "<h2>$1</h2>".into(),
                expect: Some(RegexExpect::Any),
                expect_matches: Some(1),
            }]),
        )
        .unwrap();
    assert_eq!(plan.changes[0].new_version, 2);
    assert_eq!(ns.content("deck/index.html"), "<h2>Old</h2>\n");
}

#[test]
fn regex_any_refused_for_agent() {
    let mut ns = Namespace::default();
    ns.seed("deck/index.html", "<h1>Old</h1>\n");
    let err = ns
        .commit(
            &agent(),
            ops(vec![Op::RegexReplace {
                path: "deck/index.html".into(),
                pattern: "Old".into(),
                replacement: "New".into(),
                expect: Some(RegexExpect::Any),
                expect_matches: None,
            }]),
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid");
    assert!(err.to_string().contains("expect: \"any\""), "{err}");
}

// ---------------------------------------------------------------------------
// Contract point 4: create and delete
// ---------------------------------------------------------------------------

#[test]
fn create_with_absent_succeeds() {
    let mut ns = Namespace::default();
    let plan = ns
        .commit(&agent(), ops(vec![write("new.md", "hi\n", Expect::Absent)]))
        .unwrap();
    assert_eq!(
        plan.changes,
        vec![FileChange {
            path: "new.md".into(),
            new_version: 1,
            kind: ChangeKind::Upsert {
                content: "hi\n".into(),
                content_hash: content_hash("hi\n"),
                created: true,
            },
        }]
    );
}

#[test]
fn create_over_live_file_conflicts() {
    let mut ns = Namespace::default();
    ns.seed("new.md", "first\n");
    let err = ns
        .commit(
            &agent(),
            ops(vec![write("new.md", "second\n", Expect::Absent)]),
        )
        .unwrap_err();
    assert_file_conflict(err, "new.md");
}

#[test]
fn delete_leaves_tombstone_and_recreate_continues_versions() {
    let mut ns = Namespace::default();
    ns.seed("a.md", "v1\n");

    let plan = ns
        .commit(&human(), ops(vec![delete("a.md", version(1))]))
        .unwrap();
    assert_eq!(plan.changes[0].kind, ChangeKind::Tombstone);
    assert_eq!(ns.row("a.md").version, 2);
    assert!(ns.row("a.md").deleted);

    // A stale writer still based on v1 fails against the tombstone.
    let err = ns
        .commit(&agent(), ops(vec![write("a.md", "stale\n", version(1))]))
        .unwrap_err();
    assert_file_conflict(err, "a.md");

    // Recreating continues the sequence instead of resetting to 1.
    let plan = ns
        .commit(
            &human(),
            ops(vec![write("a.md", "again\n", Expect::Absent)]),
        )
        .unwrap();
    assert_eq!(plan.changes[0].new_version, 3);
    assert!(matches!(
        plan.changes[0].kind,
        ChangeKind::Upsert { created: true, .. }
    ));
}

#[test]
fn delete_of_tombstone_is_invalid_or_conflict() {
    let mut ns = Namespace::default();
    ns.seed("a.md", "x");
    ns.commit(&human(), ops(vec![delete("a.md", version(1))]))
        .unwrap();

    let err = ns
        .commit(&human(), ops(vec![delete("a.md", Expect::Absent)]))
        .unwrap_err();
    assert_eq!(err.code(), "invalid");

    let err = ns
        .commit(&human(), ops(vec![delete("a.md", version(2))]))
        .unwrap_err();
    assert_file_conflict(err, "a.md");
}

// ---------------------------------------------------------------------------
// Contract point 3: read-set and folder preconditions
// ---------------------------------------------------------------------------

#[test]
fn stale_read_precondition_fails_whole_commit() {
    let mut ns = Namespace::default();
    ns.seed("data/catalog.json", "{}\n");
    ns.seed("notes.md", "draft\n");

    // Someone changes the catalog after the agent read it at v1.
    ns.commit(
        &human(),
        ops(vec![write("data/catalog.json", "{\"a\":1}\n", version(1))]),
    )
    .unwrap();

    let input = CommitInput {
        ops: vec![edit("notes.md", "draft", "final", version(1))],
        reads: vec![ReadPrecondition {
            path: "data/catalog.json".into(),
            version: version(1),
        }],
        ..CommitInput::default()
    };
    let err = ns.commit(&agent(), input).unwrap_err();
    assert_file_conflict(err, "data/catalog.json");
    assert_eq!(ns.content("notes.md"), "draft\n");
}

#[test]
fn membership_seq_ignores_edits_but_catches_add_delete_move() {
    let mut ns = Namespace::default();
    ns.seed("talks/a.md", "a\n");
    ns.seed("talks/b.md", "b\n");
    let listed = ns.membership_seq("talks/");
    let folder = |seq| FolderPrecondition {
        prefix: "talks".into(),
        membership_seq: Some(seq),
        content_seq: None,
    };
    let guarded = |seq| CommitInput {
        ops: vec![write("index.md", "x", Expect::Absent)],
        folders: vec![folder(seq)],
        ..CommitInput::default()
    };

    // A content edit does not move membership_seq.
    ns.commit(
        &human(),
        ops(vec![edit("talks/a.md", "a", "A", version(1))]),
    )
    .unwrap();
    assert_eq!(ns.membership_seq("talks/"), listed);
    let plan = evaluate_commit(&guarded(listed), &ns.state, &agent(), &Limits::default());
    assert!(plan.is_ok());

    // An add does.
    ns.seed("talks/c.md", "c\n");
    let err =
        evaluate_commit(&guarded(listed), &ns.state, &agent(), &Limits::default()).unwrap_err();
    assert!(matches!(
        err,
        FolliaError::Conflict(ConflictInfo::Folder {
            kind: FolderSeqKind::Membership,
            ..
        })
    ));

    // A delete does.
    let listed = ns.membership_seq("talks/");
    ns.commit(&human(), ops(vec![delete("talks/c.md", version(1))]))
        .unwrap();
    assert!(ns.membership_seq("talks/") > listed);

    // A move out of the folder does (the source is tombstoned).
    let listed = ns.membership_seq("talks/");
    ns.commit(
        &human(),
        ops(vec![Op::Move {
            from: "talks/b.md".into(),
            to: "archive/b.md".into(),
            expect_from: Some(version(1)),
            expect_to: Some(Expect::Absent),
        }]),
    )
    .unwrap();
    assert!(ns.membership_seq("talks/") > listed);
}

#[test]
fn content_seq_catches_edits() {
    let mut ns = Namespace::default();
    ns.seed("talks/a.md", "a\n");
    let listed = ns.content_seq("talks/");
    ns.commit(
        &human(),
        ops(vec![edit("talks/a.md", "a", "A", version(1))]),
    )
    .unwrap();

    let input = CommitInput {
        ops: vec![write("index.md", "x", Expect::Absent)],
        folders: vec![FolderPrecondition {
            prefix: "talks/".into(),
            membership_seq: None,
            content_seq: Some(listed),
        }],
        ..CommitInput::default()
    };
    let err = ns.commit(&agent(), input).unwrap_err();
    assert!(matches!(
        err,
        FolliaError::Conflict(ConflictInfo::Folder {
            kind: FolderSeqKind::Content,
            ..
        })
    ));
}

// ---------------------------------------------------------------------------
// UC2: atomic multi-file commits
// ---------------------------------------------------------------------------

#[test]
fn uc2_prices_and_catalog_commit_atomically() {
    let mut ns = Namespace::default();
    ns.seed("data/prices.json", "{\"p1\": 10}\n");
    ns.seed("data/catalog.json", "{\"p1\": \"Mug\"}\n");

    let both = |price_base, catalog_base| {
        ops(vec![
            Op::Patch {
                path: "data/prices.json".into(),
                ops: json!([{"op": "add", "path": "/p2", "value": 20}]),
                expect: Some(version(price_base)),
            },
            Op::Patch {
                path: "data/catalog.json".into(),
                ops: json!([{"op": "add", "path": "/p2", "value": "Cup"}]),
                expect: Some(version(catalog_base)),
            },
        ])
    };

    // A teammate fixes a description meanwhile: catalog is now v2.
    ns.commit(
        &human(),
        ops(vec![edit(
            "data/catalog.json",
            "Mug",
            "Big mug",
            version(1),
        )]),
    )
    .unwrap();

    // The agent's commit based on catalog v1 fails whole: prices untouched.
    let err = ns.commit(&agent(), both(1, 1)).unwrap_err();
    assert_file_conflict(err, "data/catalog.json");
    assert_eq!(ns.row("data/prices.json").version, 1);
    assert_eq!(ns.content("data/prices.json"), "{\"p1\": 10}\n");

    // Rebased on the current versions, both land in one commit.
    let plan = ns.commit(&agent(), both(1, 2)).unwrap();
    assert_eq!(plan.changes.len(), 2);
    assert!(ns.content("data/prices.json").contains("\"p2\": 20"));
    assert!(ns.content("data/catalog.json").contains("\"p2\": \"Cup\""));
    assert_eq!(
        ns.row("data/prices.json").commit_seq,
        ns.row("data/catalog.json").commit_seq
    );
}

// ---------------------------------------------------------------------------
// Structural rules
// ---------------------------------------------------------------------------

#[test]
fn follia_dir_write_forbidden_for_non_admin() {
    let mut ns = Namespace::default();
    let input = ops(vec![write(".follia/schema.json", "{}", Expect::Absent)]);
    let err = ns.commit(&agent(), input.clone()).unwrap_err();
    assert_eq!(err.code(), "forbidden");
    let err = ns.commit(&human(), input.clone()).unwrap_err();
    assert_eq!(err.code(), "forbidden");
    assert!(ns.commit(&admin(), input).is_ok());
}

#[test]
fn duplicate_path_in_one_commit_is_invalid() {
    let mut ns = Namespace::default();
    let err = ns
        .commit(
            &human(),
            ops(vec![
                write("caf\u{e9}.md", "1", Expect::Absent),
                // The same path once normalized to NFC.
                write("cafe\u{301}.md", "2", Expect::Absent),
            ]),
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid");

    // A move touches both its paths.
    ns.seed("b.md", "b");
    let err = ns
        .commit(
            &human(),
            ops(vec![
                Op::Move {
                    from: "b.md".into(),
                    to: "c.md".into(),
                    expect_from: Some(version(1)),
                    expect_to: Some(Expect::Absent),
                },
                write("c.md", "x", Expect::Absent),
            ]),
        )
        .unwrap_err();
    assert_eq!(err.code(), "invalid");
}

#[test]
fn path_traversal_is_rejected() {
    let mut ns = Namespace::default();
    for bad in ["../etc/passwd", "a/../../b", "/abs.md", "a\\b", "a\0b"] {
        let err = ns
            .commit(&human(), ops(vec![write(bad, "x", Expect::Absent)]))
            .unwrap_err();
        assert_eq!(err.code(), "invalid", "{bad:?}");
    }
}

// ---------------------------------------------------------------------------
// Contract point 12: moves
// ---------------------------------------------------------------------------

#[test]
fn move_tombstones_source_and_creates_target() {
    let mut ns = Namespace::default();
    ns.seed("drafts/talk.md", "abstract\n");
    let plan = ns
        .commit(
            &human(),
            ops(vec![Op::Move {
                from: "drafts/talk.md".into(),
                to: "talks/talk.md".into(),
                expect_from: Some(version(1)),
                expect_to: Some(Expect::Absent),
            }]),
        )
        .unwrap();
    assert_eq!(
        plan.changes,
        vec![
            FileChange {
                path: "drafts/talk.md".into(),
                new_version: 2,
                kind: ChangeKind::Tombstone,
            },
            FileChange {
                path: "talks/talk.md".into(),
                new_version: 1,
                kind: ChangeKind::Upsert {
                    content: "abstract\n".into(),
                    content_hash: content_hash("abstract\n"),
                    created: true,
                },
            },
        ]
    );
    assert!(ns.row("drafts/talk.md").deleted);
    assert_eq!(ns.content("talks/talk.md"), "abstract\n");
}

#[test]
fn move_dir_expands_per_file() {
    let mut ns = Namespace::default();
    ns.seed("old/a.md", "a");
    ns.seed("old/sub/b.md", "b");
    ns.seed("old/gone.md", "g");
    ns.commit(&human(), ops(vec![delete("old/gone.md", version(1))]))
        .unwrap();
    let seq = ns.content_seq("old/");

    let plan = ns
        .commit(
            &human(),
            ops(vec![Op::MoveDir {
                from_prefix: "old/".into(),
                to_prefix: "new/".into(),
                expect_content_seq: seq,
            }]),
        )
        .unwrap();
    let summary: Vec<(&str, bool)> = plan
        .changes
        .iter()
        .map(|c| (c.path.as_str(), c.kind == ChangeKind::Tombstone))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("old/a.md", true),
            ("new/a.md", false),
            ("old/sub/b.md", true),
            ("new/sub/b.md", false),
        ]
    );
    assert_eq!(ns.content("new/sub/b.md"), "b");
}

#[test]
fn move_dir_onto_live_file_conflicts() {
    let mut ns = Namespace::default();
    ns.seed("old/a.md", "a");
    ns.seed("new/a.md", "already here");
    let seq = ns.content_seq("old/");
    let err = ns
        .commit(
            &human(),
            ops(vec![Op::MoveDir {
                from_prefix: "old/".into(),
                to_prefix: "new/".into(),
                expect_content_seq: seq,
            }]),
        )
        .unwrap_err();
    match err {
        FolliaError::Conflict(ConflictInfo::File { path, expected, .. }) => {
            assert_eq!(path, "new/a.md");
            assert_eq!(expected, Expect::Absent);
        }
        other => panic!("unexpected {other:?}"),
    }
}

// ---------------------------------------------------------------------------
// A path is never both a live file and a folder
// ---------------------------------------------------------------------------

fn assert_collision(err: FolliaError, path: &str, existing: &str) {
    assert_eq!(
        err,
        FolliaError::Conflict(ConflictInfo::PathCollision {
            path: path.into(),
            existing: existing.into(),
        })
    );
    assert_eq!(err.code(), "conflict");
}

#[test]
fn file_over_existing_folder_collides() {
    let mut ns = Namespace::default();
    ns.seed("talks/x.md", "x");
    let err = ns
        .commit(&human(), ops(vec![write("talks", "f", Expect::Absent)]))
        .unwrap_err();
    assert_collision(err, "talks", "talks/x.md");
}

#[test]
fn file_under_existing_file_collides() {
    let mut ns = Namespace::default();
    ns.seed("talks/x.md", "x");
    let err = ns
        .commit(
            &human(),
            ops(vec![write("talks/x.md/y", "y", Expect::Absent)]),
        )
        .unwrap_err();
    assert_collision(err, "talks/x.md/y", "talks/x.md");
}

#[test]
fn delete_then_recreate_as_folder_in_one_commit_passes() {
    let mut ns = Namespace::default();
    ns.seed("talks", "a file for now");
    let plan = ns
        .commit(
            &human(),
            ops(vec![
                delete("talks", version(1)),
                write("talks/x.md", "x", Expect::Absent),
            ]),
        )
        .unwrap();
    assert_eq!(plan.changes.len(), 2);
    assert!(ns.row("talks").deleted);
    assert_eq!(ns.content("talks/x.md"), "x");
}

#[test]
fn colliding_creates_in_one_commit_fail() {
    let mut ns = Namespace::default();
    let err = ns
        .commit(
            &human(),
            ops(vec![
                write("a", "file", Expect::Absent),
                write("a/b", "nested", Expect::Absent),
            ]),
        )
        .unwrap_err();
    assert_collision(err, "a/b", "a");

    // Same in the other order: the folder first, then a file over it.
    let err = ns
        .commit(
            &human(),
            ops(vec![
                write("a/b", "nested", Expect::Absent),
                write("a", "file", Expect::Absent),
            ]),
        )
        .unwrap_err();
    assert_collision(err, "a", "a/b");
    assert!(ns.state.files.is_empty());
}

#[test]
fn move_target_collision() {
    let mut ns = Namespace::default();
    ns.seed("drafts/talk.md", "t");
    ns.seed("talks", "a file");
    let err = ns
        .commit(
            &human(),
            ops(vec![Op::Move {
                from: "drafts/talk.md".into(),
                to: "talks/talk.md".into(),
                expect_from: Some(version(1)),
                expect_to: Some(Expect::Absent),
            }]),
        )
        .unwrap_err();
    assert_collision(err, "talks/talk.md", "talks");

    // move_dir targets are checked the same way.
    let seq = ns.content_seq("drafts/");
    let err = ns
        .commit(
            &human(),
            ops(vec![Op::MoveDir {
                from_prefix: "drafts/".into(),
                to_prefix: "talks/".into(),
                expect_content_seq: seq,
            }]),
        )
        .unwrap_err();
    assert_collision(err, "talks/talk.md", "talks");
}

#[test]
fn tombstoned_ancestor_does_not_collide() {
    let mut ns = Namespace::default();
    ns.seed("talks", "a file");
    ns.commit(&human(), ops(vec![delete("talks", version(1))]))
        .unwrap();
    assert!(ns
        .commit(
            &human(),
            ops(vec![write("talks/x.md", "x", Expect::Absent)])
        )
        .is_ok());

    // And a tombstoned descendant does not block a file at the folder path.
    ns.commit(&human(), ops(vec![delete("talks/x.md", version(1))]))
        .unwrap();
    assert!(ns
        .commit(
            &human(),
            ops(vec![write("talks", "file again", Expect::Absent)])
        )
        .is_ok());
}

// ---------------------------------------------------------------------------
// Edits: match counts and JSON Patch tests
// ---------------------------------------------------------------------------

#[test]
fn str_replace_match_count() {
    let mut ns = Namespace::default();
    ns.seed("a.md", "one two one\n");
    let err = ns
        .commit(&agent(), ops(vec![edit("a.md", "one", "1", version(1))]))
        .unwrap_err();
    assert_eq!(
        err,
        FolliaError::MatchCount {
            path: "a.md".into(),
            expected: Some(1),
            found: 2,
        }
    );
}

#[test]
fn regex_match_count() {
    let mut ns = Namespace::default();
    ns.seed("deck/index.html", "<li>a</li><li>b</li>");
    let err = ns
        .commit(
            &agent(),
            ops(vec![Op::RegexReplace {
                path: "deck/index.html".into(),
                pattern: "<li>".into(),
                replacement: "<li class=x>".into(),
                expect: Some(RegexExpect::Expect(version(1))),
                expect_matches: Some(3),
            }]),
        )
        .unwrap_err();
    assert_eq!(
        err,
        FolliaError::MatchCount {
            path: "deck/index.html".into(),
            expected: Some(3),
            found: 2,
        }
    );
}

#[test]
fn json_patch_test_failure_is_conflict() {
    let mut ns = Namespace::default();
    ns.seed("data/prices.json", "{\"p1\": 10}\n");
    let err = ns
        .commit(
            &agent(),
            ops(vec![Op::Patch {
                path: "data/prices.json".into(),
                ops: json!([
                    {"op": "test", "path": "/p1", "value": 9},
                    {"op": "replace", "path": "/p1", "value": 11}
                ]),
                expect: Some(version(1)),
            }]),
        )
        .unwrap_err();
    assert_eq!(
        err,
        FolliaError::Conflict(ConflictInfo::PatchTest {
            path: "data/prices.json".into(),
            pointer: "/p1".into(),
        })
    );
}

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

#[test]
fn too_large_file() {
    let mut ns = Namespace::default();
    let big = "x".repeat(Limits::default().max_file_bytes + 1);
    let err = ns
        .commit(&agent(), ops(vec![write("big.txt", &big, Expect::Absent)]))
        .unwrap_err();
    assert_eq!(err.code(), "too_large");
}

#[test]
fn too_large_op_count() {
    let mut ns = Namespace::default();
    let many: Vec<Op> = (0..=Limits::default().max_ops)
        .map(|n| write(&format!("f/{n}.md"), "x", Expect::Absent))
        .collect();
    assert_eq!(many.len(), 501);
    let err = ns.commit(&agent(), ops(many)).unwrap_err();
    assert_eq!(err.code(), "too_large");

    let ok: Vec<Op> = (0..Limits::default().max_ops)
        .map(|n| write(&format!("f/{n}.md"), "x", Expect::Absent))
        .collect();
    assert!(ns.commit(&agent(), ops(ok)).is_ok());
}

// ---------------------------------------------------------------------------
// Contract point 6: conflict response shape
// ---------------------------------------------------------------------------

#[test]
fn conflict_json_shape() {
    let mut ns = Namespace::default();
    ns.seed("a.md", "x\n");
    let err = ns
        .commit(&agent(), ops(vec![write("a.md", "y\n", Expect::Absent)]))
        .unwrap_err();
    let value = serde_json::to_value(&err).unwrap();
    assert_eq!(
        value,
        json!({
            "status": "conflict",
            "scope": "file",
            "path": "a.md",
            "expected": "absent",
            "current": {
                "version": 1,
                "deleted": false,
                "content_hash": content_hash("x\n"),
            }
        })
    );
}

// ---------------------------------------------------------------------------
// Token scopes ("Security, permissions and tenancy" → path globs)
// ---------------------------------------------------------------------------

fn scoped_agent(globs: &[&str]) -> Caller {
    Caller {
        paths: globs.iter().map(|glob| glob.to_string()).collect(),
        ..agent()
    }
}

#[test]
fn writes_outside_the_globs_are_forbidden() {
    let mut ns = Namespace::default();
    ns.seed("talks/a.md", "a");
    ns.seed("deck/index.html", "d");
    let caller = scoped_agent(&["talks/**"]);

    let outside = [
        write("deck/x.html", "x", Expect::Absent),
        delete("deck/index.html", version(1)),
        Op::Move {
            from: "talks/a.md".into(),
            to: "deck/a.md".into(),
            expect_from: Some(version(1)),
            expect_to: Some(Expect::Absent),
        },
    ];
    for op in outside {
        let err = ns.commit(&caller, ops(vec![op.clone()])).unwrap_err();
        assert_eq!(err.code(), "forbidden", "{op:?}");
    }
    assert!(ns
        .commit(&caller, ops(vec![write("talks/b.md", "b", Expect::Absent)]))
        .is_ok());
}

#[test]
fn move_dir_over_files_outside_the_globs_is_forbidden_without_naming_them() {
    let mut ns = Namespace::default();
    ns.seed("notes/top.md", "t");
    ns.seed("notes/sub/secret.md", "s");
    let caller = scoped_agent(&["notes/*.md", "talks/**"]);
    let err = ns
        .commit(
            &caller,
            ops(vec![Op::MoveDir {
                from_prefix: "notes/".into(),
                to_prefix: "talks/".into(),
                expect_content_seq: 9,
            }]),
        )
        .unwrap_err();
    assert_eq!(err.code(), "forbidden");
    assert!(!err.to_string().contains("secret"), "{err}");
}

#[test]
fn read_preconditions_outside_the_globs_are_forbidden() {
    let mut ns = Namespace::default();
    ns.seed("deck/index.html", "d");
    let mut input = ops(vec![write("talks/a.md", "a", Expect::Absent)]);
    input.reads = vec![ReadPrecondition {
        path: "deck/index.html".into(),
        version: version(1),
    }];
    let err = ns.commit(&scoped_agent(&["talks/**"]), input).unwrap_err();
    assert_eq!(err.code(), "forbidden");
}

#[test]
fn folder_preconditions_only_see_the_callers_paths() {
    let mut ns = Namespace::default();
    ns.seed("talks/a.md", "a");
    let caller = scoped_agent(&["talks/**"]);
    let seen = ns.membership_seq("talks/");
    // A change outside the globs, under the same (root) prefix.
    ns.seed("deck/index.html", "d");

    let mut input = ops(vec![write("talks/b.md", "b", Expect::Absent)]);
    input.folders = vec![FolderPrecondition {
        prefix: "".into(),
        membership_seq: Some(seen),
        content_seq: None,
    }];
    assert!(ns.commit(&caller, input.clone()).is_ok());
    // The same precondition fails for a token that sees everything.
    let mut again = input;
    again.ops = vec![write("talks/c.md", "c", Expect::Absent)];
    let err = ns.commit(&agent(), again).unwrap_err();
    assert_eq!(err.code(), "conflict");
}

// ---------------------------------------------------------------------------
// Contract point 9: validation
// ---------------------------------------------------------------------------

#[test]
fn schema_rules_reject_invalid_json_files_at_commit() {
    let mut ns = Namespace::default();
    let schema = r#"{"type": "object", "properties": {"p1": {"type": "number"}}}"#;
    let rules =
        r#"{"rules": [{"paths": ["data/*.json"], "schema": ".follia/prices.schema.json"}]}"#;
    ns.commit(
        &admin(),
        ops(vec![
            write(".follia/prices.schema.json", schema, Expect::Absent),
            write(".follia/rules.json", rules, Expect::Absent),
        ]),
    )
    .unwrap();

    let err = ns
        .commit(
            &agent(),
            ops(vec![write(
                "data/prices.json",
                r#"{"p1": "ten"}"#,
                Expect::Absent,
            )]),
        )
        .unwrap_err();
    match err {
        FolliaError::SchemaInvalid { errors, .. } => {
            assert_eq!(errors.len(), 1);
            assert_eq!(errors[0].instance_path, "/p1");
        }
        other => panic!("expected schema errors, got {other:?}"),
    }
    assert!(ns
        .commit(
            &agent(),
            ops(vec![write(
                "data/prices.json",
                r#"{"p1": 10}"#,
                Expect::Absent
            )]),
        )
        .is_ok());
}

// ---------------------------------------------------------------------------
// Contract point 7: explicit rebase of an `edit`
// ---------------------------------------------------------------------------

fn rebase_edit_op(path: &str, old: &str, new: &str, expect: Expect) -> Op {
    Op::Edit {
        path: path.into(),
        old: old.into(),
        new: new.into(),
        expect: Some(expect),
        rebase: true,
    }
}

/// `talks/a.md` at v1 (seq 1, by the human seed), then two edits by `by`
/// (seq 2 and 3, v2 and v3), with the intervening commits after v1 loaded
/// into the state view the way the writer loads them.
fn namespace_edited_by(by: &Caller) -> Namespace {
    let mut ns = Namespace::default();
    ns.seed("talks/a.md", "title\nintro\nbody\n");
    ns.commit(
        by,
        ops(vec![edit("talks/a.md", "intro", "Intro", version(1))]),
    )
    .unwrap();
    ns.commit(
        by,
        ops(vec![edit("talks/a.md", "title", "Title", version(2))]),
    )
    .unwrap();
    ns.state.rebase.insert(
        "talks/a.md".into(),
        follia_core::RebaseHistory {
            expected_seq: Some(1),
            commits: [(2, 2), (3, 3)]
                .into_iter()
                .map(|(seq, version)| follia_core::InterveningCommit {
                    seq,
                    version,
                    author: Some(by.identity.clone()),
                    kind: Some(by.kind),
                    deleted: false,
                    live_session: false,
                })
                .collect(),
        },
    );
    ns
}

#[test]
fn rebase_over_own_commits_applies_to_current_content() {
    let mut ns = namespace_edited_by(&agent());
    let plan = ns
        .commit(
            &agent(),
            ops(vec![rebase_edit_op(
                "talks/a.md",
                "body",
                "Body",
                version(1),
            )]),
        )
        .unwrap();
    assert_eq!(ns.content("talks/a.md"), "Title\nIntro\nBody\n");
    assert_eq!(ns.row("talks/a.md").version, 4);
    assert_eq!(
        plan.rebased,
        vec![follia_core::Rebased {
            path: "talks/a.md".into(),
            from_version: 1,
            to_version: 3,
            over: vec![2, 3],
        }]
    );
}

#[test]
fn rebase_over_a_human_commit_conflicts() {
    let mut ns = namespace_edited_by(&human());
    let err = ns
        .commit(
            &human(),
            ops(vec![rebase_edit_op(
                "talks/a.md",
                "body",
                "Body",
                version(1),
            )]),
        )
        .unwrap_err();
    match err {
        FolliaError::Conflict(ConflictInfo::File { rebase_refused, .. }) => {
            assert!(rebase_refused.unwrap().contains("human"));
        }
        other => panic!("expected a file conflict, got {other:?}"),
    }
}

#[test]
fn rebase_over_another_agent_conflicts() {
    let mut ns = namespace_edited_by(&agent());
    let other = Caller {
        identity: "agent-2".into(),
        ..agent()
    };
    let err = ns
        .commit(
            &other,
            ops(vec![rebase_edit_op(
                "talks/a.md",
                "body",
                "Body",
                version(1),
            )]),
        )
        .unwrap_err();
    assert_file_conflict(err, "talks/a.md");
}

#[test]
fn rebase_keeps_other_ops_and_reads_strict() {
    let mut ns = namespace_edited_by(&agent());
    ns.seed("talks/b.md", "b");
    // The rebased edit would apply, but the stale write next to it does not.
    let err = ns
        .commit(
            &agent(),
            ops(vec![
                rebase_edit_op("talks/a.md", "body", "Body", version(1)),
                write("talks/b.md", "B", version(0)),
            ]),
        )
        .unwrap_err();
    assert_file_conflict(err, "talks/b.md");

    // A stale read of the same file fails before any op runs.
    let mut input = ops(vec![rebase_edit_op(
        "talks/a.md",
        "body",
        "Body",
        version(1),
    )]);
    input.reads = vec![ReadPrecondition {
        path: "talks/a.md".into(),
        version: version(1),
    }];
    assert_file_conflict(ns.commit(&agent(), input).unwrap_err(), "talks/a.md");
}

#[test]
fn validation_runs_after_a_rebase() {
    let mut ns = Namespace::default();
    ns.commit(
        &admin(),
        ops(vec![
            write(
                ".follia/rules.json",
                r#"{"rules":[{"paths":["data/*.json"],"schema":".follia/price.schema.json"}]}"#,
                Expect::Absent,
            ),
            write(
                ".follia/price.schema.json",
                r#"{"type":"object","properties":{"price":{"type":"number"}}}"#,
                Expect::Absent,
            ),
        ]),
    )
    .unwrap();
    let ops_by_agent =
        |old: &str, new: &str, expect| ops(vec![edit("data/p.json", old, new, expect)]);
    ns.commit(
        &agent(),
        ops(vec![write(
            "data/p.json",
            r#"{"price": 1, "n": "a"}"#,
            Expect::Absent,
        )]),
    )
    .unwrap();
    ns.commit(&agent(), ops_by_agent(r#""a""#, r#""b""#, version(1)))
        .unwrap();
    ns.state.rebase.insert(
        "data/p.json".into(),
        follia_core::RebaseHistory {
            expected_seq: Some(2),
            commits: vec![follia_core::InterveningCommit {
                seq: 3,
                version: 2,
                author: Some("agent-1".into()),
                kind: Some(Kind::Agent),
                deleted: false,
                live_session: false,
            }],
        },
    );
    let err = ns
        .commit(
            &agent(),
            ops(vec![rebase_edit_op(
                "data/p.json",
                "1",
                r#""one""#,
                version(1),
            )]),
        )
        .unwrap_err();
    assert!(matches!(err, FolliaError::SchemaInvalid { .. }), "{err:?}");
}

// ---------------------------------------------------------------------------
// Contract point 4: tombstones removed below the history floor
// ---------------------------------------------------------------------------

#[test]
fn a_path_whose_tombstone_was_pruned_never_reuses_a_version() {
    let mut ns = Namespace::default();
    ns.seed("talks/a.md", "one");
    ns.commit(&human(), ops(vec![delete("talks/a.md", version(1))]))
        .unwrap();
    // Pruning removes the tombstone (v2) and leaves a mark on its folder.
    ns.state.files.remove("talks/a.md");
    ns.state.pruned.insert(
        "talks/".into(),
        follia_core::PrunedFolder {
            max_seq: 2,
            max_child_version: 2,
        },
    );

    // A writer still holding v1 or v2 conflicts; a create continues at v3.
    let stale = ns
        .commit(&human(), ops(vec![write("talks/a.md", "x", version(1))]))
        .unwrap_err();
    assert_file_conflict(stale, "talks/a.md");
    ns.commit(
        &human(),
        ops(vec![write("talks/a.md", "two", Expect::Absent)]),
    )
    .unwrap();
    assert_eq!(ns.row("talks/a.md").version, 3);

    // A listing taken before the delete still sees the folder as changed.
    let mut input = ops(vec![write("talks/b.md", "b", Expect::Absent)]);
    input.folders = vec![FolderPrecondition {
        prefix: "talks/".into(),
        membership_seq: Some(1),
        content_seq: None,
    }];
    let err = ns.commit(&human(), input).unwrap_err();
    assert!(matches!(
        err,
        FolliaError::Conflict(ConflictInfo::Folder { .. })
    ));
}
