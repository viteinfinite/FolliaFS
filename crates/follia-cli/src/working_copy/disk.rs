//! Writing and deleting files of a clone: atomic per file (a temporary
//! file in the same folder, then a rename), and never outside the root.
//!
//! Local paths come from the server, so each one is checked again here: a
//! normalized relative path (no `..`, no absolute path), and no folder on
//! the way that is a symbolic link (which could point outside the clone).

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

use follia_core::normalize_path;

use super::scan::disk_path;

/// Writes `content` to `<root>/<local>`, creating folders as needed. A new
/// file gets mode 0644; a replaced one keeps its mode.
pub fn write_file(root: &Path, local: &str, content: &[u8]) -> io::Result<()> {
    let target = safe_target(root, local)?;
    let folder = target.parent().unwrap_or(root);
    fs::create_dir_all(folder)?;
    let mut temporary = tempfile::NamedTempFile::new_in(folder)?;
    temporary.write_all(content)?;
    keep_or_default_mode(&target, temporary.as_file())?;
    temporary.as_file().sync_all()?;
    temporary.persist(&target).map_err(|error| error.error)?;
    Ok(())
}

/// Deletes `<root>/<local>` if it exists, then the folders it leaves empty
/// (up to the root, never the root).
pub fn remove_file(root: &Path, local: &str) -> io::Result<()> {
    let target = safe_target(root, local)?;
    match fs::remove_file(&target) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error),
    }
    let mut folder = target.parent();
    while let Some(current) = folder {
        if current == root || fs::remove_dir(current).is_err() {
            break;
        }
        folder = current.parent();
    }
    Ok(())
}

/// The disk path of a local path, after checking that it stays inside the root.
fn safe_target(root: &Path, local: &str) -> io::Result<PathBuf> {
    if normalize_path(local).ok().as_deref() != Some(local) {
        return Err(refused(local, "not a valid relative path"));
    }
    let segments: Vec<&str> = local.split('/').collect();
    let mut current = root.to_path_buf();
    for segment in &segments[..segments.len() - 1] {
        current.push(segment);
        match fs::symlink_metadata(&current) {
            Ok(metadata) if metadata.file_type().is_symlink() => {
                return Err(refused(local, "a folder on its path is a symbolic link"));
            }
            Ok(metadata) if !metadata.is_dir() => {
                return Err(refused(local, "a folder on its path is a file"));
            }
            Ok(_) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => break,
            Err(error) => return Err(error),
        }
    }
    Ok(disk_path(root, local))
}

fn refused(local: &str, reason: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidInput, format!("{local}: {reason}"))
}

#[cfg(unix)]
fn keep_or_default_mode(target: &Path, file: &fs::File) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let permissions = match fs::metadata(target) {
        Ok(metadata) => metadata.permissions(),
        Err(_) => fs::Permissions::from_mode(0o644),
    };
    file.set_permissions(permissions)
}

#[cfg(not(unix))]
fn keep_or_default_mode(_target: &Path, _file: &fs::File) -> io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_create_folders_and_replace_files_byte_for_byte() {
        let dir = tempfile::tempdir().unwrap();
        let content = b"a\r\nb\0\xef\xbb\xbfno newline";
        write_file(dir.path(), "x/y/z.md", content).unwrap();
        assert_eq!(fs::read(dir.path().join("x/y/z.md")).unwrap(), content);
        write_file(dir.path(), "x/y/z.md", b"new").unwrap();
        assert_eq!(fs::read(dir.path().join("x/y/z.md")).unwrap(), b"new");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.path().join("x/y/z.md"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o644);
        }
    }

    #[test]
    fn removing_prunes_empty_folders_but_not_the_root() {
        let dir = tempfile::tempdir().unwrap();
        write_file(dir.path(), "a/b/c.md", b"c").unwrap();
        write_file(dir.path(), "a/keep.md", b"k").unwrap();
        remove_file(dir.path(), "a/b/c.md").unwrap();
        assert!(!dir.path().join("a/b").exists());
        assert!(dir.path().join("a/keep.md").exists());
        remove_file(dir.path(), "a/keep.md").unwrap();
        assert!(!dir.path().join("a").exists());
        assert!(dir.path().exists());
        remove_file(dir.path(), "missing.md").unwrap();
    }

    #[test]
    fn paths_outside_the_root_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        for local in ["../x", "/etc/x", "a/../../x", ""] {
            assert!(write_file(dir.path(), local, b"x").is_err(), "{local}");
        }
    }

    #[cfg(unix)]
    #[test]
    fn symbolic_link_folders_are_refused() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), dir.path().join("link")).unwrap();
        let error = write_file(dir.path(), "link/x.md", b"x").unwrap_err();
        assert!(error.to_string().contains("symbolic link"));
        assert!(remove_file(dir.path(), "link/x.md").is_err());
        assert!(!outside.path().join("x.md").exists());
    }
}
