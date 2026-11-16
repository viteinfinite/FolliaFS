//! Command-line arguments.

use std::ffi::OsString;
use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};
use follia_core::Expect;

use crate::exit::EXIT_CODES_HELP;

#[derive(Debug, Parser)]
#[command(
    name = "follia",
    version,
    about = "Read, list, commit and audit files in a Follia namespace; manage its tokens.",
    long_about = "Read, list, commit and audit files in a Follia namespace; manage its tokens.\n\n\
        Set FOLLIA_TOKEN and FOLLIA_NS (and FOLLIA_URL, default ws://localhost:8787). \
        With FOLLIA_SESSION set to a file path, the CLI records the version of every file \
        you read and every folder you list, uses them as the base of your writes, and \
        attaches them to each commit as preconditions. Multi-line text goes on stdin.\n\n\
        `clone`, `pull`, `push`, `status` and `resolve` work on a local folder edited in any \
        editor; they take the namespace from `clone`'s argument and then from the clone.",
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
    /// Replace one exact occurrence of `old` with `new`. While people
    /// co-edit the file live, the edit merges into their text when `old`
    /// matches once; the result lists it under "live_merged" and the file
    /// becomes unseen: read it before the next write.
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
    /// Issue, list and revoke the namespace's tokens (admin tokens only).
    #[command(subcommand)]
    Token(TokenCommand),
    /// Create the namespace (static admin token only).
    #[command(subcommand)]
    Namespace(NamespaceCommand),
    /// Take or renew an advisory lease on a path ("I am editing this").
    /// Never blocks commits; held by someone else → "granted": false (exit 0).
    Lease(LeaseArgs),
    /// Release a lease (its holder, or an admin).
    Release(ReleaseArgs),
    /// List the live leases under a prefix (default: the whole namespace).
    Leases(LeasesArgs),
    /// Print one JSON line per commit under a prefix, live, until stopped.
    /// Reconnects on its own without gaps or duplicates; exits 3 on resync
    /// or epoch_changed (read again), 5 when the token is refused.
    Watch(WatchArgs),
    /// Copy a namespace, or a folder of it, into a new local folder to edit
    /// in any editor; `push` sends your changes back, `pull` brings theirs.
    Clone(CloneArgs),
    /// Commit every local change of a clone in one commit, based on the
    /// versions you pulled. The server wins: if any of those files changed
    /// there, nothing is committed (exit 3) and the files are listed.
    Push(PushArgs),
    /// Bring the server's changes into a clone. Files you did not change
    /// are updated; files you changed are never overwritten: when the
    /// server changed them too, they are listed as conflicts (exit 3) and
    /// the server's copy is saved under .follia-clone/theirs/.
    Pull(WorkingCopyArgs),
    /// Show the local changes of a clone that `push` would send (no network).
    Status(WorkingCopyArgs),
    /// Mark conflicts as resolved: the local file (merged by you) is now
    /// based on the server's copy that `pull` saved, so `push` can send it.
    Resolve(ResolveArgs),
    /// Serve the commands as MCP tools over stdio (JSON-RPC, one message per
    /// line), for hosts that give the model no shell (Claude Desktop,
    /// Claude Code, Cursor). Uses FOLLIA_URL, FOLLIA_TOKEN and FOLLIA_NS
    /// (or --ns); keeps its session in memory, not in FOLLIA_SESSION.
    Mcp,
}

#[derive(Debug, Subcommand)]
pub enum TokenCommand {
    /// Issue a token and print it once, with its secret, as JSON on stdout.
    Create(TokenCreateArgs),
    /// List the namespace's tokens (never their secrets).
    List,
    /// Revoke a token; its open connections are closed.
    Revoke(TokenRevokeArgs),
}

#[derive(Debug, Subcommand)]
pub enum NamespaceCommand {
    /// Create FOLLIA_NS; succeeds with "created": false when it exists.
    Create,
}

/// Who a token is for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, ValueEnum)]
pub enum TokenKind {
    Agent,
    Human,
    Backend,
}

impl TokenKind {
    pub fn as_str(self) -> &'static str {
        match self {
            TokenKind::Agent => "agent",
            TokenKind::Human => "human",
            TokenKind::Backend => "backend",
        }
    }
}

#[derive(Debug, Args)]
pub struct TokenCreateArgs {
    /// The identity recorded on every commit made with the token.
    #[arg(long)]
    pub name: String,

    /// Who the token is for: agents cannot opt out of version checks.
    #[arg(long, value_enum)]
    pub kind: TokenKind,

    /// Read and list only; no commits.
    #[arg(long)]
    pub read_only: bool,

    /// A path glob the token covers (repeatable; `*` within a segment, `**`
    /// across segments). Default: every path.
    #[arg(long = "path", value_name = "GLOB")]
    pub paths: Vec<String>,

    /// The token can manage tokens and change `.follia/` (needs every path,
    /// write access).
    #[arg(long, conflicts_with_all = ["read_only", "paths"])]
    pub admin: bool,

    /// Lifetime: N followed by s, m, h or d (at most 365d).
    #[arg(long, value_name = "DURATION", default_value = "30d", value_parser = parse_duration)]
    pub expires_in: u64,
}

#[derive(Debug, Args)]
pub struct TokenRevokeArgs {
    /// The token's id (`tok_…`, see `follia token list`).
    pub id: String,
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

    /// If the file changed since the version you saw only through commits
    /// of your own token (no human, no other identity), apply the edit to
    /// the current content instead of failing; the result lists them under
    /// "rebased" and the file becomes unseen: read it before the next write.
    #[arg(long)]
    pub rebase: bool,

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

    /// Replace in whatever version is current, without a version check
    /// (`expect: "any"`). Refused for agent tokens.
    #[arg(long, conflicts_with = "expect")]
    pub any_version: bool,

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
pub struct LeaseArgs {
    pub path: String,

    /// Seconds until the lease expires unless renewed (at most 3600).
    #[arg(long, value_name = "SECS", default_value_t = 300, value_parser = clap::value_parser!(u64).range(1..=3600))]
    pub ttl: u64,
}

#[derive(Debug, Args)]
pub struct ReleaseArgs {
    pub path: String,
}

#[derive(Debug, Args)]
pub struct LeasesArgs {
    /// Folder prefix (default: the whole namespace).
    pub prefix: Option<String>,
}

#[derive(Debug, Args)]
pub struct WatchArgs {
    /// Folder prefix to watch (default: the whole namespace).
    pub prefix: Option<String>,

    /// Print the commits after seq N first (default: only new commits).
    #[arg(long, value_name = "N")]
    pub since: Option<u64>,
}

#[derive(Debug, Args)]
pub struct CloneArgs {
    /// The namespace, optionally with a folder: `demo` or `demo/talks/`.
    /// FOLLIA_NS is not used.
    pub source: String,

    /// The folder to create (it must not exist, or be empty).
    pub dir: PathBuf,
}

/// Where the clone is: `--dir`, else the current folder or one above it.
#[derive(Debug, Args)]
pub struct WorkingCopyArgs {
    /// A folder inside the clone (default: the current folder).
    #[arg(long, value_name = "DIR")]
    pub dir: Option<PathBuf>,
}

#[derive(Debug, Args)]
pub struct PushArgs {
    /// Commit message (default: "follia push: N files").
    #[arg(short = 'm', long)]
    pub message: Option<String>,

    #[command(flatten)]
    pub working_copy: WorkingCopyArgs,
}

#[derive(Debug, Args)]
pub struct ResolveArgs {
    /// Paths relative to the clone's root, as `pull` and `status` print them.
    #[arg(required = true)]
    pub paths: Vec<String>,

    #[command(flatten)]
    pub working_copy: WorkingCopyArgs,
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

/// `--expires-in`: a number of seconds, minutes, hours or days (`30d`).
fn parse_duration(value: &str) -> Result<u64, String> {
    let usage = || format!("`{value}` is not a duration such as 90s, 30m, 12h or 30d");
    let split = value.len().checked_sub(1).ok_or_else(usage)?;
    let (number, unit) = value.split_at(split);
    let count: u64 = number.parse().map_err(|_| usage())?;
    let seconds_per_unit = match unit {
        "s" => 1,
        "m" => 60,
        "h" => 3600,
        "d" => 86_400,
        _ => return Err(usage()),
    };
    count.checked_mul(seconds_per_unit).ok_or_else(usage)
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
    fn watch_takes_an_optional_prefix_and_since() {
        let parsed = Cli::try_parse_from(["follia", "watch", "data/", "--since", "12"]).unwrap();
        let Command::Watch(args) = parsed.command else {
            panic!("expected watch");
        };
        assert_eq!(args.prefix.as_deref(), Some("data/"));
        assert_eq!(args.since, Some(12));
        let parsed = Cli::try_parse_from(["follia", "watch"]).unwrap();
        assert!(matches!(
            parsed.command,
            Command::Watch(WatchArgs {
                prefix: None,
                since: None
            })
        ));
    }

    #[test]
    fn lease_ttl_defaults_and_is_bounded() {
        let parsed = Cli::try_parse_from(["follia", "lease", "a.md"]).unwrap();
        let Command::Lease(args) = parsed.command else {
            panic!("expected lease");
        };
        assert_eq!(args.ttl, 300);
        assert!(Cli::try_parse_from(["follia", "lease", "a.md", "--ttl", "3601"]).is_err());
        assert!(Cli::try_parse_from(["follia", "lease", "a.md", "--ttl", "0"]).is_err());
        assert!(Cli::try_parse_from(["follia", "edit", "a.md", "--rebase"]).is_ok());
    }

    #[test]
    fn durations_parse() {
        assert_eq!(parse_duration("90s"), Ok(90));
        assert_eq!(parse_duration("30m"), Ok(1800));
        assert_eq!(parse_duration("12h"), Ok(43_200));
        assert_eq!(parse_duration("30d"), Ok(2_592_000));
        for bad in ["", "d", "30", "3w", "-1d", "1.5h"] {
            assert!(parse_duration(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn token_create_takes_repeated_paths() {
        let parsed = Cli::try_parse_from([
            "follia",
            "token",
            "create",
            "--name",
            "bot",
            "--kind",
            "agent",
            "--path",
            "talks/**",
            "--path",
            "data/*.json",
            "--read-only",
        ])
        .unwrap();
        let Command::Token(TokenCommand::Create(args)) = parsed.command else {
            panic!("expected token create");
        };
        assert_eq!(args.paths, ["talks/**", "data/*.json"]);
        assert!(args.read_only);
        assert_eq!(args.kind, TokenKind::Agent);
        assert_eq!(args.expires_in, 30 * 86_400);
        let admin_with_paths = Cli::try_parse_from([
            "follia", "token", "create", "--name", "x", "--kind", "human", "--admin", "--path", "a",
        ]);
        assert!(admin_with_paths.is_err());
    }

    #[test]
    fn working_copy_commands_parse() {
        let parsed = Cli::try_parse_from(["follia", "clone", "demo/talks", "out"]).unwrap();
        let Command::Clone(args) = parsed.command else {
            panic!("expected clone");
        };
        assert_eq!(args.source, "demo/talks");
        assert_eq!(args.dir, PathBuf::from("out"));
        assert!(Cli::try_parse_from(["follia", "clone", "demo"]).is_err());
        let parsed = Cli::try_parse_from(["follia", "push", "-m", "m", "--dir", "x"]).unwrap();
        let Command::Push(args) = parsed.command else {
            panic!("expected push");
        };
        assert_eq!(args.message.as_deref(), Some("m"));
        assert_eq!(args.working_copy.dir, Some(PathBuf::from("x")));
        assert!(Cli::try_parse_from(["follia", "resolve"]).is_err());
        assert!(Cli::try_parse_from(["follia", "pull"]).is_ok());
    }

    #[test]
    fn mcp_takes_the_namespace_flag() {
        let parsed = Cli::try_parse_from(["follia", "mcp", "--ns", "demo"]).unwrap();
        assert!(matches!(parsed.command, Command::Mcp));
        assert_eq!(parsed.namespace.as_deref(), Some("demo"));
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
