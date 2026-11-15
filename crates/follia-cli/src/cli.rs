//! Command-line arguments.

use std::ffi::OsString;

use clap::{Args, Parser, Subcommand};
use follia_core::Expect;

use crate::exit::EXIT_CODES_HELP;

#[derive(Debug, Parser)]
#[command(
    name = "follia",
    version,
    about = "Read, list and commit files in a Follia namespace.",
    long_about = "Read, list and commit files in a Follia namespace.\n\n\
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

    /// Print the content of one file as is on stdout, and its
    /// {path, version, content_hash} as one JSON line on stderr.
    #[arg(long)]
    pub raw: bool,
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
    fn help_documents_exit_codes() {
        let help = Cli::command().render_long_help().to_string();
        assert!(help.contains("3  conflict"));
        assert!(help.contains("5  forbidden"));
    }
}
