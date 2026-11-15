//! A clone's metadata, in `<root>/.follia-clone/`:
//!
//! - `state.json`: the server, namespace, prefix and epoch, and per local
//!   path the server version the local file is based on and its hash;
//! - `ignore`: local files `push` never sends (see `ignore.rs`);
//! - `theirs/<path>`: the server's copy of each file in conflict;
//! - `lock`: held while a command runs, so two commands never interleave.
//!
//! ```json
//! { "format": 1, "url": "ws://localhost:8787", "namespace": "demo",
//!   "prefix": "talks/", "epoch": 1, "pulled_seq": 42,
//!   "files": {
//!     "a.md": { "base": { "state": "version", "version": 3, "hash": "…" } },
//!     "b.md": { "base": { "state": "version", "version": 1, "hash": "…" },
//!               "theirs": { "state": "live", "version": 2, "hash": "…" } } } }
//! ```
//!
//! Keys of `files` are local paths: the server path without the prefix.
//! The folder is named `.follia-clone` (not `.follia`, a namespace path
//! for rules and schemas) and a server file under it is never cloned.

use std::collections::BTreeMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use fs4::FileExt;
use serde::{Deserialize, Serialize};

use crate::exit::CliError;

/// The metadata folder at the root of every clone.
pub const META_DIR: &str = ".follia-clone";
const STATE_FILE: &str = "state.json";
const LOCK_FILE: &str = "lock";
pub const IGNORE_FILE: &str = "ignore";
pub const THEIRS_DIR: &str = "theirs";
const FORMAT: u32 = 1;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CloneState {
    pub format: u32,
    pub url: String,
    pub namespace: String,
    /// The cloned folder: "" for the whole namespace, else ending in `/`.
    pub prefix: String,
    /// The epoch every recorded version belongs to.
    pub epoch: u64,
    /// The head seq the last `clone` or `pull` brought the copy up to.
    pub pulled_seq: u64,
    /// By local path.
    pub files: BTreeMap<String, FileRecord>,
}

/// What a local file is based on, and the server's copy when they conflict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRecord {
    pub base: Base,
    /// Set by `pull` when the server changed a file you changed too.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub theirs: Option<Theirs>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Base {
    /// The server's version `version`, whose content has hash `hash`.
    Version { version: u64, hash: String },
    /// Nothing on the server: the local file is new. Recorded only while
    /// it conflicts with a server file of the same path.
    Absent,
    /// Content with hash `hash` from before the namespace was restored
    /// (epoch change), edited locally: the version it maps to is unknown,
    /// so it cannot be pushed until resolved.
    Unknown { hash: String },
}

/// The server's side of a conflict.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum Theirs {
    Live { version: u64, hash: String },
    Deleted,
}

impl FileRecord {
    pub fn at_version(version: u64, hash: impl Into<String>) -> FileRecord {
        FileRecord {
            base: Base::Version {
                version,
                hash: hash.into(),
            },
            theirs: None,
        }
    }
}

impl CloneState {
    pub fn new(url: &str, namespace: &str, prefix: &str, epoch: u64) -> CloneState {
        CloneState {
            format: FORMAT,
            url: url.to_string(),
            namespace: namespace.to_string(),
            prefix: prefix.to_string(),
            epoch,
            pulled_seq: 0,
            files: BTreeMap::new(),
        }
    }

    /// The server path of a local path.
    pub fn server_path(&self, local: &str) -> String {
        format!("{}{local}", self.prefix)
    }

    /// The local path of a server path under the prefix.
    pub fn local_path<'a>(&self, server: &'a str) -> Option<&'a str> {
        server
            .strip_prefix(self.prefix.as_str())
            .filter(|local| !local.is_empty())
    }
}

/// An open clone: its root, its locked metadata and its state.
pub struct WorkingCopy {
    pub root: PathBuf,
    pub state: CloneState,
    /// Held until the command ends; closing the handle releases the lock.
    _lock: File,
}

impl WorkingCopy {
    /// Creates the metadata folder of a new clone, with the default ignore
    /// file, and saves `state`.
    pub fn create(root: &Path, state: CloneState, ignore: &str) -> Result<WorkingCopy, CliError> {
        let meta = root.join(META_DIR);
        fs::create_dir_all(&meta).map_err(|error| io_error("cannot create", &meta, error))?;
        let ignore_path = meta.join(IGNORE_FILE);
        fs::write(&ignore_path, ignore)
            .map_err(|error| io_error("cannot write", &ignore_path, error))?;
        let copy = WorkingCopy {
            root: root.to_path_buf(),
            state,
            _lock: lock(&meta)?,
        };
        copy.save()?;
        Ok(copy)
    }

    /// Finds the clone that contains `start` (this folder or one above it),
    /// locks it and loads its state.
    pub fn open(start: &Path) -> Result<WorkingCopy, CliError> {
        let root = find_root(start)?;
        let meta = root.join(META_DIR);
        let lock = lock(&meta)?;
        let state_path = meta.join(STATE_FILE);
        let text = fs::read_to_string(&state_path)
            .map_err(|error| io_error("cannot read", &state_path, error))?;
        let state: CloneState = serde_json::from_str(&text).map_err(|error| {
            CliError::Io(format!("cannot parse {}: {error}", state_path.display()))
        })?;
        if state.format != FORMAT {
            return Err(CliError::Io(format!(
                "{} has format {}; this follia reads format {FORMAT}",
                state_path.display(),
                state.format
            )));
        }
        Ok(WorkingCopy {
            root,
            state,
            _lock: lock,
        })
    }

    /// Writes the state back, atomically.
    pub fn save(&self) -> Result<(), CliError> {
        let path = self.root.join(META_DIR).join(STATE_FILE);
        write_state(&path, &self.state).map_err(|error| io_error("cannot write", &path, error))
    }

    pub fn ignore_file(&self) -> PathBuf {
        self.root.join(META_DIR).join(IGNORE_FILE)
    }

    /// The folder holding the server's copies of conflicting files.
    pub fn theirs_root(&self) -> PathBuf {
        self.root.join(META_DIR).join(THEIRS_DIR)
    }
}

fn find_root(start: &Path) -> Result<PathBuf, CliError> {
    let start = start
        .canonicalize()
        .map_err(|error| io_error("cannot open", start, error))?;
    for folder in start.ancestors() {
        if folder.join(META_DIR).join(STATE_FILE).is_file() {
            return Ok(folder.to_path_buf());
        }
    }
    Err(CliError::Usage(format!(
        "{} is not inside a clone (no {META_DIR}/ found); run `follia clone` or pass --dir",
        start.display()
    )))
}

fn lock(meta: &Path) -> Result<File, CliError> {
    let path = meta.join(LOCK_FILE);
    let file = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(&path)
        .map_err(|error| io_error("cannot open", &path, error))?;
    FileExt::lock(&file).map_err(|error| io_error("cannot lock", &path, error))?;
    Ok(file)
}

fn write_state(path: &Path, state: &CloneState) -> io::Result<()> {
    let folder = path.parent().unwrap_or(Path::new("."));
    let mut temporary = tempfile::NamedTempFile::new_in(folder)?;
    serde_json::to_writer_pretty(temporary.as_file_mut(), state)?;
    temporary.write_all(b"\n")?;
    temporary.as_file().sync_all()?;
    temporary.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn io_error(action: &str, path: &Path, error: io::Error) -> CliError {
    CliError::Io(format!("{action} {}: {error}", path.display()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn paths_map_through_the_prefix() {
        let state = CloneState::new("ws://x", "demo", "talks/", 1);
        assert_eq!(state.server_path("a.md"), "talks/a.md");
        assert_eq!(state.local_path("talks/a/b.md"), Some("a/b.md"));
        assert_eq!(state.local_path("data/a.md"), None);
        assert_eq!(state.local_path("talks/"), None);
        let root = CloneState::new("ws://x", "demo", "", 1);
        assert_eq!(root.local_path("a.md"), Some("a.md"));
    }

    #[test]
    fn records_serialize_with_tagged_states() {
        let record = FileRecord {
            base: Base::Version {
                version: 3,
                hash: "h".into(),
            },
            theirs: Some(Theirs::Deleted),
        };
        let value = serde_json::to_value(&record).unwrap();
        assert_eq!(
            value,
            json!({ "base": { "state": "version", "version": 3, "hash": "h" },
                    "theirs": { "state": "deleted" } })
        );
        let plain = serde_json::to_value(FileRecord::at_version(1, "h")).unwrap();
        assert_eq!(plain.get("theirs"), None);
        let back: FileRecord = serde_json::from_value(value).unwrap();
        assert_eq!(back, record);
    }

    #[test]
    fn state_is_found_from_a_subfolder() {
        let dir = tempfile::tempdir().unwrap();
        let state = CloneState::new("ws://x", "demo", "", 7);
        drop(WorkingCopy::create(dir.path(), state.clone(), "").unwrap());
        fs::create_dir_all(dir.path().join("a/b")).unwrap();
        let copy = WorkingCopy::open(&dir.path().join("a/b")).unwrap();
        assert_eq!(copy.state, state);
        assert_eq!(copy.root, dir.path().canonicalize().unwrap());
        drop(copy);
        let elsewhere = tempfile::tempdir().unwrap();
        let error = WorkingCopy::open(elsewhere.path()).err().unwrap();
        assert_eq!(error.exit_code(), 2);
    }
}
