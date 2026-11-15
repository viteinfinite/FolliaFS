//! Reading the files of a clone from disk.

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use follia_core::{content_hash, normalize_path};
use serde::Serialize;

use super::state::META_DIR;
use crate::exit::CliError;

/// The content of a local file, as far as comparing it goes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LocalContent {
    /// UTF-8 text with this content hash.
    Text { hash: String },
    /// Not UTF-8: Follia stores text files only, so it cannot be pushed.
    NotText,
}

impl LocalContent {
    pub fn of(bytes: &[u8]) -> LocalContent {
        match std::str::from_utf8(bytes) {
            Ok(text) => LocalContent::Text {
                hash: content_hash(text),
            },
            Err(_) => LocalContent::NotText,
        }
    }

    pub fn hash(&self) -> Option<&str> {
        match self {
            LocalContent::Text { hash } => Some(hash),
            LocalContent::NotText => None,
        }
    }
}

/// A path the scan or a transfer left alone, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Skipped {
    pub path: String,
    pub reason: String,
}

impl Skipped {
    pub fn new(path: impl Into<String>, reason: impl Into<String>) -> Skipped {
        Skipped {
            path: path.into(),
            reason: reason.into(),
        }
    }
}

/// Every regular file of a clone, by normalized local path, except the
/// metadata folder. Symbolic links are never followed.
#[derive(Debug, Default)]
pub struct Scan {
    pub files: BTreeMap<String, LocalContent>,
    pub skipped: Vec<Skipped>,
}

pub fn scan(root: &Path) -> Result<Scan, CliError> {
    let mut result = Scan::default();
    scan_folder(root, root, &mut result)
        .map_err(|error| CliError::Io(format!("cannot read {}: {error}", root.display())))?;
    Ok(result)
}

fn scan_folder(root: &Path, folder: &Path, result: &mut Scan) -> io::Result<()> {
    for entry in fs::read_dir(folder)? {
        let entry = entry?;
        let disk_path = entry.path();
        let Some(relative) = relative_name(root, &disk_path) else {
            result.skipped.push(Skipped::new(
                disk_path.display().to_string(),
                "the name is not valid UTF-8",
            ));
            continue;
        };
        if relative == META_DIR {
            continue;
        }
        let file_type = entry.file_type()?;
        if file_type.is_symlink() {
            result
                .skipped
                .push(Skipped::new(relative, "symbolic links are not followed"));
        } else if file_type.is_dir() {
            scan_folder(root, &disk_path, result)?;
        } else if file_type.is_file() {
            add_file(&relative, &disk_path, result)?;
        }
    }
    Ok(())
}

fn add_file(relative: &str, disk_path: &Path, result: &mut Scan) -> io::Result<()> {
    let path = match normalize_path(relative) {
        Ok(path) => path,
        Err(error) => {
            result
                .skipped
                .push(Skipped::new(relative, error.to_string()));
            return Ok(());
        }
    };
    let bytes = fs::read(disk_path)?;
    result.files.insert(path, LocalContent::of(&bytes));
    Ok(())
}

/// The path relative to the root, with `/` separators.
fn relative_name(root: &Path, path: &Path) -> Option<String> {
    let relative = path.strip_prefix(root).ok()?;
    let parts: Option<Vec<&str>> = relative.iter().map(|part| part.to_str()).collect();
    Some(parts?.join("/"))
}

/// The disk path of a local path (always `/`-separated).
pub fn disk_path(root: &Path, local: &str) -> PathBuf {
    let mut path = root.to_path_buf();
    path.extend(local.split('/'));
    path
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_files_with_hashes_and_skips_metadata_and_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        fs::create_dir_all(root.join("talks/deep")).unwrap();
        fs::create_dir_all(root.join(META_DIR)).unwrap();
        fs::write(root.join("a.md"), "a").unwrap();
        fs::write(root.join("talks/deep/b.md"), "b").unwrap();
        fs::write(root.join("bin.dat"), [0xff, 0x00]).unwrap();
        fs::write(root.join(META_DIR).join("state.json"), "{}").unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink("/etc", root.join("link")).unwrap();

        let scanned = scan(root).unwrap();
        let paths: Vec<&str> = scanned.files.keys().map(String::as_str).collect();
        assert_eq!(paths, ["a.md", "bin.dat", "talks/deep/b.md"]);
        assert_eq!(
            scanned.files["a.md"].hash(),
            Some(content_hash("a").as_str())
        );
        assert_eq!(scanned.files["bin.dat"], LocalContent::NotText);
        #[cfg(unix)]
        assert_eq!(
            scanned.skipped,
            [Skipped::new("link", "symbolic links are not followed")]
        );
    }
}
