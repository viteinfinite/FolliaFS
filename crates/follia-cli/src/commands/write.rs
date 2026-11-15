//! The single-operation write commands: each builds one op whose base
//! version comes from the session (see `SessionState::resolve_expect`).

use follia_core::{normalize_prefix, Expect, Op, RegexExpect};

use super::commit::PlannedCommit;
use crate::cli::{
    EditArgs, MvArgs, MvDirArgs, PatchArgs, RegexArgs, RmArgs, WriteArgs, WriteFlags,
};
use crate::exit::CliError;
use crate::input;
use crate::session::SessionState;

/// `follia write <path>`: whole content from stdin, byte for byte.
pub fn write(args: WriteArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let explicit = args.flags.expect.or(args.create.then_some(Expect::Absent));
    let expect = state.resolve_expect(&args.path, explicit)?;
    let content = input::read_stdin()?;
    let op = Op::Write {
        path: args.path.clone(),
        content,
        expect: Some(expect),
    };
    Ok(single(
        op,
        args.flags,
        format!("follia write {}", args.path),
    ))
}

/// `follia edit <path>`: `--old/--new`, or `{"old", "new"}` on stdin.
pub fn edit(args: EditArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let expect = state.resolve_expect(&args.path, args.flags.expect)?;
    let (old, new) = match (args.old, args.new) {
        (Some(old), Some(new)) => (old, new),
        _ => {
            let edit = input::parse_edit(&input::read_stdin()?)?;
            (edit.old, edit.new)
        }
    };
    let op = Op::Edit {
        path: args.path.clone(),
        old,
        new,
        expect: Some(expect),
    };
    Ok(single(op, args.flags, format!("follia edit {}", args.path)))
}

/// `follia regex <path>`: flags, or `{"pattern", "replacement", "expect_matches"?}` on stdin.
pub fn regex(args: RegexArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let expect = if args.any_version {
        RegexExpect::Any
    } else {
        RegexExpect::Expect(state.resolve_expect(&args.path, args.flags.expect)?)
    };
    let (pattern, replacement, stdin_matches) = match (args.pattern, args.replacement) {
        (Some(pattern), Some(replacement)) => (pattern, replacement, None),
        _ => {
            let regex = input::parse_regex(&input::read_stdin()?)?;
            (regex.pattern, regex.replacement, regex.expect_matches)
        }
    };
    let op = Op::RegexReplace {
        path: args.path.clone(),
        pattern,
        replacement,
        expect: Some(expect),
        expect_matches: args.expect_matches.or(stdin_matches),
    };
    Ok(single(
        op,
        args.flags,
        format!("follia regex {}", args.path),
    ))
}

/// `follia patch <path>`: a JSON Patch array on stdin.
pub fn patch(args: PatchArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let expect = state.resolve_expect(&args.path, args.flags.expect)?;
    let ops = input::parse_patch(&input::read_stdin()?)?;
    let op = Op::Patch {
        path: args.path.clone(),
        ops,
        expect: Some(expect),
    };
    Ok(single(
        op,
        args.flags,
        format!("follia patch {}", args.path),
    ))
}

/// `follia mv <from> <to>`: `to` must be absent, unless `--overwrite`
/// replaces it at the version this session saw.
pub fn mv(args: MvArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let expect_from = state.resolve_expect(&args.from, args.flags.expect)?;
    let expect_to = if args.overwrite {
        state.resolve_expect(&args.to, None)?
    } else {
        Expect::Absent
    };
    let op = Op::Move {
        from: args.from.clone(),
        to: args.to.clone(),
        expect_from: Some(expect_from),
        expect_to: Some(expect_to),
    };
    let message = format!("follia mv {} {}", args.from, args.to);
    Ok(single(op, args.flags, message))
}

/// `follia mv-dir <from_prefix> <to_prefix>`: based on the source's
/// `content_seq` from `--expect-content-seq` or the session's last `list`.
pub fn mv_dir(args: MvDirArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    normalize_prefix(&args.from_prefix)
        .map_err(|error| CliError::Rejected { error, hint: None })?;
    let Some(expect_content_seq) = args
        .expect_content_seq
        .or_else(|| state.listed_content_seq(&args.from_prefix))
    else {
        return Err(CliError::Rejected {
            error: follia_core::FolliaError::invalid(format!(
                "no content_seq known for {} in this session; run `follia list {}` first (or use --expect-content-seq)",
                args.from_prefix, args.from_prefix
            )),
            hint: Some(format!(
                "list the folder first: follia list {} (or use --expect-content-seq)",
                args.from_prefix
            )),
        });
    };
    let op = Op::MoveDir {
        from_prefix: args.from_prefix.clone(),
        to_prefix: args.to_prefix.clone(),
        expect_content_seq,
    };
    Ok(PlannedCommit {
        ops: vec![op],
        reads: Vec::new(),
        folders: Vec::new(),
        message: args
            .flags
            .message
            .unwrap_or_else(|| format!("follia mv-dir {} {}", args.from_prefix, args.to_prefix)),
        attach_read_set: !args.flags.no_read_set,
        idempotency_key: None,
    })
}

/// `follia rm <path>`.
pub fn rm(args: RmArgs, state: &SessionState) -> Result<PlannedCommit, CliError> {
    let expect = state.resolve_expect(&args.path, args.flags.expect)?;
    let op = Op::Delete {
        path: args.path.clone(),
        expect: Some(expect),
    };
    Ok(single(op, args.flags, format!("follia rm {}", args.path)))
}

fn single(op: Op, flags: WriteFlags, default_message: String) -> PlannedCommit {
    PlannedCommit {
        ops: vec![op],
        reads: Vec::new(),
        folders: Vec::new(),
        message: flags.message.unwrap_or(default_message),
        attach_read_set: !flags.no_read_set,
        idempotency_key: None,
    }
}
