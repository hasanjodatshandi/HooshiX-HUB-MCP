use super::{bad_input, open_ancestors, parse_path};
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{DirBuilder, Metadata, OpenOptions};
use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_EDIT_BYTES: usize = 1024 * 1024;

fn conflict() -> io::Error {
    io::Error::from(io::ErrorKind::WouldBlock)
}
fn unavailable() -> io::Error {
    io::Error::from(io::ErrorKind::PermissionDenied)
}
fn same_entry(a: &Metadata, b: &Metadata) -> bool {
    a.ino() != 0 && a.ino() == b.ino() && a.dev() == b.dev()
}
fn same_version(a: &Metadata, b: &Metadata) -> bool {
    same_entry(a, b)
        && a.is_file()
        && b.is_file()
        && a.nlink() == 1
        && b.nlink() == 1
        && a.len() == b.len()
        && a.modified()
            .ok()
            .zip(b.modified().ok())
            .is_some_and(|(x, y)| x == y)
        && a.permissions().readonly() == b.permissions().readonly()
}
fn allowed_file(m: &Metadata) -> bool {
    #[cfg(unix)]
    {
        if cap_std::fs::MetadataExt::mode(m) & 0o7111 != 0 {
            return false;
        }
    }
    m.is_file() && m.nlink() == 1 && !m.permissions().readonly()
}
fn remaining(deadline_ms: u128) -> bool {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .is_ok_and(|now| now.as_millis() < deadline_ms)
}
fn valid_text(bytes: &[u8]) -> bool {
    std::str::from_utf8(bytes).is_ok_and(|text| {
        !text.trim_start_matches('\u{feff}').starts_with("#!")
            && !text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
    })
}

/// Uses the same handle-relative, no-follow traversal as the create-only helper.
pub fn run(
    command: &str,
    root: &Path,
    path: &str,
    stage_name: &str,
    deadline_ms: u128,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> io::Result<&'static str> {
    let edit = match command {
        "edit" => true,
        "delete" => false,
        _ => return Err(bad_input()),
    };
    let segments = parse_path(path)?;
    if !root.is_absolute()
        || !remaining(deadline_ms)
        || !stage_name
            .strip_prefix(".hooshix-mutation-")
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
    {
        return Err(bad_input());
    }
    let parents = &segments[..segments.len() - 1];
    let dirs = open_ancestors(root, parents)?;
    let parent = dirs.last().ok_or_else(bad_input)?;
    let name = *segments.last().ok_or_else(bad_input)?;
    let named = parent.symlink_metadata(name)?;
    if !allowed_file(&named) {
        return Err(unavailable());
    }
    let mut opts = OpenOptions::new();
    opts.read(true).follow(FollowSymlinks::No);
    let mut file = parent.open_with(name, &opts)?;
    let original = file.metadata()?;
    if !allowed_file(&original) || !same_version(&named, &original) {
        return Err(conflict());
    }
    let mut snapshot = Vec::new();
    if edit {
        (&mut file)
            .take((MAX_EDIT_BYTES + 1) as u64)
            .read_to_end(&mut snapshot)?;
        if snapshot.len() > MAX_EDIT_BYTES || !valid_text(&snapshot) {
            return Err(bad_input());
        }
        if !same_version(&original, &file.metadata()?) {
            return Err(conflict());
        }
    }

    // An edit snapshot is framed and remains in the child process pipes.
    writeln!(output, "READY {}", snapshot.len())?;
    output.write_all(&snapshot)?;
    output.flush()?;
    let mut command_line = String::new();
    (&mut *input).take(32).read_line(&mut command_line)?;
    let len = command_line
        .strip_prefix("COMMIT ")
        .and_then(|v| v.strip_suffix('\n'))
        .and_then(|v| v.parse::<usize>().ok())
        .filter(|&n| n <= MAX_EDIT_BYTES && (edit || n == 0))
        .ok_or_else(unavailable)?;
    let mut replacement = vec![0; len];
    input.read_exact(&mut replacement)?;
    if edit && !valid_text(&replacement) {
        return Err(bad_input());
    }
    if !remaining(deadline_ms) {
        return Err(unavailable());
    }
    if !same_version(&original, &file.metadata()?) {
        return Err(conflict());
    }
    drop(file);

    let recheck = || -> io::Result<()> {
        if !remaining(deadline_ms) {
            return Err(unavailable());
        }
        let current = open_ancestors(root, parents)?;
        if current.len() != dirs.len() {
            return Err(conflict());
        }
        for (old, new) in dirs.iter().zip(current.iter()) {
            if !same_entry(&old.dir_metadata()?, &new.dir_metadata()?) {
                return Err(conflict());
            }
        }
        let current_named = parent.symlink_metadata(name)?;
        if !allowed_file(&current_named) || !same_version(&original, &current_named) {
            return Err(conflict());
        }
        Ok(())
    };

    if !edit {
        recheck()?;
        parent.remove_file(name)?;
        return Ok("DELETED");
    }
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    parent.create_dir_with(stage_name, &builder)?;
    let stage = parent.open_dir_nofollow(stage_name)?;
    let result = (|| {
        let mut stage_opts = OpenOptions::new();
        stage_opts
            .write(true)
            .create_new(true)
            .follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            stage_opts.mode(0o600);
        }
        let mut next = stage.open_with("content", &stage_opts)?;
        next.write_all(&replacement)?;
        next.set_permissions(original.permissions())?;
        next.sync_all()?;
        drop(next);
        recheck()?;
        stage.rename("content", parent, name)?;
        Ok("EDITED")
    })();
    let _ = stage.remove_file("content");
    drop(stage);
    let _ = parent.remove_dir(stage_name);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Cursor, path::PathBuf};

    struct Fixture(PathBuf);
    impl Fixture {
        fn new() -> Self {
            let time = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos();
            let root =
                std::env::temp_dir().join(format!("hooshix-mutate-{}-{time}", std::process::id()));
            fs::create_dir(&root).unwrap();
            Self(root.canonicalize().unwrap())
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn deadline() -> u128 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_millis()
            + 10_000
    }

    #[test]
    fn native_edit_delete_and_abort_are_handle_relative() {
        let root = Fixture::new();
        let file = root.0.join("fixture.txt");
        fs::write(&file, b"before").unwrap();
        let stage = ".hooshix-mutation-0123456789abcdef0123456789abcdef";
        let mut output = Vec::new();
        assert_eq!(
            run(
                "edit",
                &root.0,
                "fixture.txt",
                stage,
                deadline(),
                &mut Cursor::new(b"COMMIT 5\nafter"),
                &mut output
            )
            .unwrap(),
            "EDITED"
        );
        assert_eq!(output, b"READY 6\nbefore");
        assert_eq!(fs::read(&file).unwrap(), b"after");
        output.clear();
        assert!(run(
            "delete",
            &root.0,
            "fixture.txt",
            stage,
            deadline(),
            &mut Cursor::new(b"ABORT\n"),
            &mut output
        )
        .is_err());
        assert_eq!(fs::read(&file).unwrap(), b"after");
        assert_eq!(
            run(
                "delete",
                &root.0,
                "fixture.txt",
                stage,
                deadline(),
                &mut Cursor::new(b"COMMIT 0\n"),
                &mut output
            )
            .unwrap(),
            "DELETED"
        );
        assert!(!file.exists());
    }
}
