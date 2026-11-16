//! Notifications to agents (spec "Clients"): never pushed into the model's
//! context, but shown at its next tool call, only for files it has read,
//! coalesced into one line, e.g.
//! `Changed since you read: talks/x.md (v12 by alice-ui).`
//!
//! Changes come from the connection's change stream. A change is worth a
//! notice when its version is newer than the one the model saw: the
//! model's own commits are already recorded as seen at their version, and
//! files it never read (or that became unseen after a merge) are skipped.

use std::collections::BTreeMap;

use follia_client::Change;
use follia_core::Expect;

/// Most files named in one notice.
const MAX_LISTED: usize = 20;

#[derive(Debug, Default)]
pub struct Notices {
    /// The latest change of each path since the last notice.
    changes: BTreeMap<String, Latest>,
    /// The stream skipped commits (a `resync`): changes may be missing.
    gap: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Latest {
    version: u64,
    deleted: bool,
    /// Distinct authors, in order.
    authors: Vec<String>,
}

impl Notices {
    pub fn record(&mut self, change: &Change) {
        for file in &change.files {
            let latest = self.changes.entry(file.path.clone()).or_insert(Latest {
                version: 0,
                deleted: false,
                authors: Vec::new(),
            });
            if file.version >= latest.version {
                latest.version = file.version;
                latest.deleted = file.deleted;
            }
            if !latest.authors.contains(&change.author) {
                latest.authors.push(change.author.clone());
            }
        }
    }

    pub fn record_gap(&mut self) {
        self.gap = true;
    }

    /// The line for the files in `seen` that changed after the version the
    /// model saw, or None. Everything recorded so far is then forgotten.
    pub fn take_line(&mut self, seen: &BTreeMap<String, Expect>) -> Option<String> {
        let changes = std::mem::take(&mut self.changes);
        let gap = std::mem::take(&mut self.gap);
        let mut listed: Vec<String> = changes
            .iter()
            .filter(|(path, latest)| is_newer_than_seen(seen.get(*path), latest))
            .map(|(path, latest)| describe(path, latest))
            .collect();

        let mut parts = Vec::new();
        if !listed.is_empty() {
            let more = listed.len().saturating_sub(MAX_LISTED);
            listed.truncate(MAX_LISTED);
            let mut line = format!("Changed since you read: {}", listed.join(", "));
            if more > 0 {
                line.push_str(&format!(" and {more} more"));
            }
            line.push_str(". Read them again before changing them.");
            parts.push(line);
        }
        if gap {
            parts.push(
                "Some change notifications were missed: files you read may have changed."
                    .to_string(),
            );
        }
        (!parts.is_empty()).then(|| parts.join(" "))
    }
}

fn is_newer_than_seen(seen: Option<&Expect>, latest: &Latest) -> bool {
    match seen {
        Some(Expect::Version(version)) => latest.version > *version,
        // Seen as absent: any later version means it exists now (or was
        // created and deleted again, which is also news).
        Some(Expect::Absent) => true,
        None => false,
    }
}

fn describe(path: &str, latest: &Latest) -> String {
    let authors = latest.authors.join(", ");
    if latest.deleted {
        format!("{path} (deleted by {authors})")
    } else {
        format!("{path} (v{} by {authors})", latest.version)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use follia_client::ChangedFile;

    fn change(seq: u64, author: &str, files: &[(&str, u64, bool)]) -> Change {
        Change {
            subscriptions: vec!["s".into()],
            seq,
            epoch: 1,
            author: author.into(),
            kind: "human".into(),
            message: String::new(),
            created_at: 0,
            reverts_seq: None,
            files: files
                .iter()
                .map(|(path, version, deleted)| ChangedFile {
                    path: path.to_string(),
                    version: *version,
                    deleted: *deleted,
                    content_hash: None,
                })
                .collect(),
            files_truncated: false,
        }
    }

    #[test]
    fn only_read_files_newer_than_seen_are_listed_once() {
        let mut seen = BTreeMap::new();
        seen.insert("talks/x.md".to_string(), Expect::Version(11));
        seen.insert("mine.md".to_string(), Expect::Version(4));
        seen.insert("gone.md".to_string(), Expect::Version(2));
        let mut notices = Notices::default();
        notices.record(&change(20, "claude-agent", &[("mine.md", 4, false)]));
        notices.record(&change(21, "alice-ui", &[("talks/x.md", 12, false)]));
        notices.record(&change(22, "bob", &[("unread.md", 3, false)]));
        notices.record(&change(23, "bob", &[("gone.md", 3, true)]));
        assert_eq!(
            notices.take_line(&seen).as_deref(),
            Some(
                "Changed since you read: gone.md (deleted by bob), talks/x.md (v12 by alice-ui). \
                 Read them again before changing them."
            )
        );
        assert_eq!(notices.take_line(&seen), None);
    }

    #[test]
    fn several_changes_to_one_file_are_coalesced() {
        let mut seen = BTreeMap::new();
        seen.insert("a.md".to_string(), Expect::Version(1));
        let mut notices = Notices::default();
        notices.record(&change(5, "alice-ui", &[("a.md", 2, false)]));
        notices.record(&change(6, "bob", &[("a.md", 3, false)]));
        notices.record(&change(7, "alice-ui", &[("a.md", 4, false)]));
        let line = notices.take_line(&seen).unwrap();
        assert!(line.starts_with("Changed since you read: a.md (v4 by alice-ui, bob)."));
    }

    #[test]
    fn a_file_read_after_the_change_is_not_listed() {
        let mut seen = BTreeMap::new();
        seen.insert("a.md".to_string(), Expect::Version(3));
        let mut notices = Notices::default();
        notices.record(&change(5, "alice-ui", &[("a.md", 3, false)]));
        assert_eq!(notices.take_line(&seen), None);
    }

    #[test]
    fn a_gap_is_reported() {
        let mut notices = Notices::default();
        notices.record_gap();
        let line = notices.take_line(&BTreeMap::new()).unwrap();
        assert!(line.contains("missed"));
    }
}
