//! `.follia-clone/ignore`: local files `push` never sends, such as editor
//! swap files and `.DS_Store`.
//!
//! One pattern per line, in the syntax of token path globs (`*` within a
//! name, `**` across folders, everything else literal); `#` starts a
//! comment. A pattern without `/` matches a name at any depth; a trailing
//! `/` matches a folder and everything in it; a leading `/` anchors the
//! pattern at the root of the clone.
//!
//! Like git, ignoring applies to untracked files only: a file that is on
//! the server is always cloned, pulled and pushed, whatever the patterns.

use follia_core::{glob_matches, normalize_glob};

/// Written by `clone`; the user edits it as they like.
pub const DEFAULT_IGNORE: &str = "\
# Local files `follia push` never sends: one pattern per line. `*` matches
# within a name, `**` across folders. A pattern without `/` matches a name at
# any depth, a trailing `/` a folder, a leading `/` anchors it at the root.
# Files that are on the server are always tracked, whatever this file says.
.DS_Store
Thumbs.db
desktop.ini
*.swp
*.swo
*~
.#*
.git/
";

#[derive(Debug, Default)]
pub struct IgnoreRules {
    globs: Vec<String>,
}

impl IgnoreRules {
    /// Parses the ignore file. Lines that are not valid patterns are skipped
    /// with a warning on stderr.
    pub fn parse(text: &str) -> IgnoreRules {
        let mut globs = Vec::new();
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            match pattern_to_glob(line) {
                Some(glob) => globs.push(glob),
                None => eprintln!("follia: ignore file: skipping the pattern `{line}`"),
            }
        }
        IgnoreRules { globs }
    }

    /// True when a local path (normalized, relative to the clone) is ignored.
    pub fn matches(&self, path: &str) -> bool {
        self.globs.iter().any(|glob| glob_matches(glob, path))
    }
}

fn pattern_to_glob(pattern: &str) -> Option<String> {
    let (anchored, rest) = match pattern.strip_prefix('/') {
        Some(rest) => (true, rest),
        None => (false, pattern),
    };
    let (folder, rest) = match rest.strip_suffix('/') {
        Some(rest) => (true, rest),
        None => (false, rest),
    };
    let mut glob = String::new();
    if !anchored && !rest.contains('/') {
        glob.push_str("**/");
    }
    glob.push_str(rest);
    if folder {
        glob.push_str("/**");
    }
    normalize_glob(&glob).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_ignore_editor_junk_at_any_depth() {
        let rules = IgnoreRules::parse(DEFAULT_IGNORE);
        for path in [
            ".DS_Store",
            "talks/.DS_Store",
            "talks/.a.md.swp",
            "a.md~",
            "deep/er/.#a.md",
            ".git/config",
            "sub/.git/HEAD",
        ] {
            assert!(rules.matches(path), "{path}");
        }
        for path in ["a.md", "talks/swp.md", "git/config", ".gitignore"] {
            assert!(!rules.matches(path), "{path}");
        }
    }

    #[test]
    fn slashes_anchor_and_name_folders() {
        let rules = IgnoreRules::parse("/build/\ndrafts/*.tmp\n# comment\n\n  node_modules/  \n");
        assert!(rules.matches("build/out.js"));
        assert!(!rules.matches("src/build/out.js"));
        assert!(rules.matches("drafts/x.tmp"));
        assert!(!rules.matches("talks/drafts/x.tmp"));
        assert!(rules.matches("web/node_modules/a/b.js"));
        assert!(!rules.matches("comment"));
    }

    #[test]
    fn invalid_patterns_are_skipped() {
        let rules = IgnoreRules::parse("../x\na/**b\nok.md\n");
        assert!(rules.matches("ok.md"));
        assert_eq!(rules.globs.len(), 1);
    }
}
