//! Command-line arguments.

use std::ffi::OsString;

use clap::{Args, Parser, Subcommand};
use follia_core::Expect;

use crate::exit::EXIT_CODES_HELP;

#[derive(Debug, Parser)]
#[command(
    name = "follia",
    version,
    about = "Read, list, commit and audit files in a Follia namespace.",
    long_about = "Read, list, commit and audit files in a Follia namespace.\n\n\
        Set FOLLIA_TOKEN and FOLLIA_NS (and FOLLIA_URL, default ws://localhost:8787). \
        With FOLLIA_SESSION set to a file path, the CLI records the version of every file \
        you read and every folder you list, uses them as the base of your writes, and \
        attaches them to each commit as preconditions. Multi-line text goes on stdin.",
    after_help = EXIT_CODES_HELP
)]
pub struct Cli {
    /// Server URL (ws:// or wss://).
    #[arg(
        long,
        env = "FOLLIA_URL",
        default_value = "ws://localhost:8787",
        global = true
    )]
    pub url: String,

    /// Namespace.
    #[arg(long = "ns", env = "FOLLIA_NS", global = true)]
    pub namespace: Option<String>,

    /// Session state file recording the versions this session has seen
    /// (empty: no session).
    #[arg(long, env = "FOLLIA_SESSION", global = true, value_parser = clap::value_parser!(OsString))]
    pub session: Option<OsString>,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Read files: content, version and hash of each path.
    Read(ReadArgs),
    /// List live files under a prefix (default: the whole namespace).
    List(ListArgs),
    /// Write a whole file from stdin, byte for byte.
    Write(WriteArgs),
    /// Replace one exact occurrence of `old` with `new`.
    Edit(EditArgs),
    /// Regex replace in a file.
    Regex(RegexArgs),
    /// Apply a JSON Patch (an array on stdin) to a JSON file.
    Patch(PatchArgs),
    /// Move a file.
    Mv(MvArgs),
    /// Move every file under a prefix.
    MvDir(MvDirArgs),
    /// Delete a file.
    Rm(RmArgs),
    /// Commit several operations at once: {"ops", "reads"?, "folders"?, "message"?} on stdin.
    Commit(CommitArgs),
    /// List commits newest first, each with the files it changed.
    Log(LogArgs),
    /// Show each line of a file with the commit that introduced it.
    Blame(BlameArgs),
    /// Undo a commit with a new commit; fails with a conflict if a path
    /// changed after it.
    Revert(RevertArgs),
}

/// Flags shared by the single-path write commands.
#[derive(Debug, Args)]
pub struct WriteFlags {
    /// Commit message.
    #[arg(short = 'm', long)]
    pub message: Option<String>,

    /// Base version for the write (a number, or `absent`), overriding the session.
    #[arg(long, value_parser = parse_expect)]
    pub expect: Option<Expect>,

    /// Do not attach the session's read set to this commit.
    #[arg(long)]
    pub no_read_set: bool,
}

/// Flags of the commands that carry no single base version.
#[derive(Debug, Args)]
pub struct CommitFlags {
    /// Commit message.
    #[arg(short = 'm', long)]
    pub message: Option<String>,

    /// Do not attach the session's read set to this commit.
    #[arg(long)]
    pub no_read_set: bool,
}

#[derive(Debug, Args)]
pub struct ReadArgs {
    #[arg(required = true)]
    pub paths: Vec<String>,

    /// Print the content of one file as is on stdout (or its diff, with
    /// --since), and its {path, version, content_hash, kind} as one JSON
    /// line on stderr; kind is content, delta or not_modified.
    #[arg(long)]
    pub raw: bool,

    /// Read the files as of commit N (a snapshot). Records nothing in the
    /// session: it is history, not the current state.
    #[arg(long, value_name = "N", conflicts_with_all = ["if_hash", "since"])]
    pub at_seq: Option<u64>,

    /// One path: answer not_modified, without content, if its content still
    /// has hash H.
    #[arg(long, value_name = "H")]
    pub if_hash: Option<String>,

    /// One path: answer with a diff from version V when it is small, or
    /// not_modified if the file is still at V.
    #[arg(long, value_name = "V")]
    pub since: Option<u64>,
}

#[derive(Debug, Args)]
pub struct ListArgs {
    pub prefix: Option<String>,
}

#[derive(Debug, Args)]
pub struct WriteArgs {
    pub path: String,

    /// Create the file: expect it to be absent.
    #[arg(long, conflicts_with = "expect")]
    pub create: bool,

    #[command(flatten)]
    pub flags: WriteFlags,
}

#[derive(Debug, Args)]
pub struct EditArgs {
    pub path: String,

    /// Text to replace (single line; use stdin JSON {"old", "new"} for multi-line text).
    #[arg(long, requires = "new")]
    pub old: Option<String>,

    /// Replacement text.
    #[arg(long, requires = "old")]
    pub new: Option<String>,

    #[command(flatten)]
    pub flags: WriteFlags,
}

#[derive(Debug, Args)]
pub struct RegexArgs {
    pub path: String,

    /// Pattern (Rust regex syntax). Without it, stdin holds
    /// {"pattern", "replacement", "expect_matches"?}.
    #[arg(long, requires = "replacement")]
    pub pattern: Option<String>,

    /// Replacement ($1, ${name} refer to groups).
    #[arg(long, requires = "pattern")]
    pub replacement: Option<String>,

    /// Fail with match_count unless the pattern matches exactly N times.
    #[arg(long)]
    pub expect_matches: Option<usize>,

    #[command(flatten)]
    pub flags: WriteFlags,
}

#[derive(Debug, Args)]
pub struct PatchArgs {
    pub path: String,

    #[command(flatten)]
    pub flags: WriteFlags,
}

#[derive(Debug, Args)]
pub struct MvArgs {
    pub from: String,
    pub to: String,

    /// Replace an existing `to`, at the version this session last saw.
    #[arg(long)]
    pub overwrite: bool,

    #[command(flatten)]
    pub flags: WriteFlags,
}

#[derive(Debug, Args)]
pub struct MvDirArgs {
    pub from_prefix: String,
    pub to_prefix: String,

    /// The source prefix's content_seq; default: the one recorded by `follia list`.
    #[arg(long)]
    pub expect_content_seq: Option<u64>,

    #[command(flatten)]
    pub flags: CommitFlags,
}

#[derive(Debug, Args)]
pub struct RmArgs {
    pub path: String,

    #[command(flatten)]
    pub flags: WriteFlags,
}

#[derive(Debug, Args)]
pub struct CommitArgs {
    #[command(flatten)]
    pub flags: CommitFlags,

    /// Idempotency key for this commit (1 to 128 printable ASCII characters;
    /// default: a fresh random one). Rerunning the same commit with the same
    /// key returns the first result with "replayed": true instead of
    /// committing twice.
    #[arg(long, value_name = "K")]
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Args)]
pub struct LogArgs {
    /// Only commits that changed this file.
    #[arg(conflicts_with = "prefix")]
    pub path: Option<String>,

    /// Only commits that changed a file under this prefix.
    #[arg(long, value_name = "P")]
    pub prefix: Option<String>,

    /// Only commits before seq N (to page: the previous `next_before_seq`).
    #[arg(long = "before", value_name = "N")]
    pub before_seq: Option<u64>,

    /// At most N commits (default 50, at most 500).
    #[arg(long, value_name = "N")]
    pub limit: Option<u64>,
}

#[derive(Debug, Args)]
pub struct BlameArgs {
    pub path: String,

    /// Blame the file as of commit N.
    #[arg(long, value_name = "N")]
    pub at_seq: Option<u64>,

    /// Print `seq author | line` per line instead of JSON.
    #[arg(long)]
    pub text: bool,
}

#[derive(Debug, Args)]
pub struct RevertArgs {
    /// The seq of the commit to undo (see `follia log`).
    pub seq: u64,

    /// Only undo the changes to this path (repeatable).
    #[arg(long = "path", value_name = "P")]
    pub paths: Vec<String>,

    /// Commit message (default: "Revert #SEQ").
    #[arg(short = 'm', long)]
    pub message: Option<String>,

    /// Idempotency key (default: a fresh random one); rerunning the same
    /// revert with the same key replays the first result.
    #[arg(long, value_name = "K")]
    pub idempotency_key: Option<String>,
}

/// `--expect`: a version number or `absent`.
fn parse_expect(value: &str) -> Result<Expect, String> {
    if value == "absent" {
        return Ok(Expect::Absent);
    }
    value
        .parse::<u64>()
        .map(Expect::Version)
        .map_err(|_| format!("`{value}` is not a version number or `absent`"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use clap::CommandFactory;

    #[test]
    fn arguments_are_consistent() {
        Cli::command().debug_assert();
    }

    #[test]
    fn expect_flag_parses() {
        assert_eq!(parse_expect("absent"), Ok(Expect::Absent));
        assert_eq!(parse_expect("7"), Ok(Expect::Version(7)));
        assert!(parse_expect("-1").is_err());
        assert!(parse_expect("latest").is_err());
    }

    #[test]
    fn create_conflicts_with_expect() {
        let parsed = Cli::try_parse_from(["follia", "write", "a.md", "--create", "--expect", "3"]);
        assert!(parsed.is_err());
    }

    #[test]
    fn empty_session_is_accepted() {
        let parsed = Cli::try_parse_from(["follia", "--session", "", "list"]).unwrap();
        assert_eq!(parsed.session, Some(OsString::new()));
    }

    #[test]
    fn at_seq_conflicts_with_conditions() {
        assert!(Cli::try_parse_from(["follia", "read", "a.md", "--at-seq", "3"]).is_ok());
        for flag in [["--if-hash", "h"], ["--since", "2"]] {
            let parsed =
                Cli::try_parse_from(["follia", "read", "a.md", "--at-seq", "3", flag[0], flag[1]]);
            assert!(parsed.is_err(), "{flag:?}");
        }
    }

    #[test]
    fn log_path_conflicts_with_prefix() {
        assert!(Cli::try_parse_from(["follia", "log", "a.md", "--before", "9"]).is_ok());
        assert!(Cli::try_parse_from(["follia", "log", "a.md", "--prefix", "talks"]).is_err());
    }

    #[test]
    fn revert_takes_repeated_paths() {
        let parsed =
            Cli::try_parse_from(["follia", "revert", "7", "--path", "a.md", "--path", "b.md"])
                .unwrap();
        let Command::Revert(args) = parsed.command else {
            panic!("expected revert");
        };
        assert_eq!(args.seq, 7);
        assert_eq!(args.paths, ["a.md", "b.md"]);
    }

    #[test]
    fn help_documents_exit_codes() {
        let help = Cli::command().render_long_help().to_string();
        assert!(help.contains("3  conflict"));
        assert!(help.contains("epoch_changed"));
        assert!(help.contains("snapshot_expired"));
        assert!(help.contains("5  forbidden"));
    }
}
