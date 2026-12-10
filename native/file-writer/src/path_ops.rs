use super::{bad_input, open_ancestors, parse_path};
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

const COPY_LIMIT: u64 = 16 * 1024 * 1024;
fn denied() -> io::Error {
    io::Error::from(io::ErrorKind::PermissionDenied)
}
fn time_ok(deadline: u128) -> bool {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .is_ok_and(|t| t.as_millis() < deadline)
}
fn recheck(root: &Path, parents: &[&str], previous: &Dir) -> io::Result<()> {
    let current = open_ancestors(root, parents)?;
    let a = previous.dir_metadata()?;
    let b = current.last().unwrap().dir_metadata()?;
    if a.ino() == 0 || a.ino() != b.ino() || a.dev() != b.dev() {
        return Err(denied());
    }
    Ok(())
}
#[cfg(target_os = "linux")]
fn move_new(from: &Dir, name: &str, to: &Dir, dest: &str) -> io::Result<()> {
    rustix::fs::renameat_with(from, name, to, dest, rustix::fs::RenameFlags::NOREPLACE)
        .map_err(io::Error::from)
}
#[cfg(not(target_os = "linux"))]
fn move_new(_: &Dir, _: &str, _: &Dir, _: &str) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}
pub fn run(
    op: &str,
    root: &Path,
    path: &str,
    dest: &str,
    stage_name: &str,
    deadline: u128,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> io::Result<()> {
    let moving = matches!(op, "move_file" | "rename_file" | "move_directory");
    let pair = moving || op == "copy_file";
    if !matches!(
        op,
        "mkdir" | "rmdir" | "copy_file" | "move_file" | "rename_file" | "move_directory"
    ) || !root.is_absolute()
        || !time_ok(deadline)
        || !stage_name
            .strip_prefix(".hooshix-path-")
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        || pair == dest.is_empty()
    {
        return Err(bad_input());
    }
    if moving && !cfg!(target_os = "linux") {
        return Err(io::ErrorKind::Unsupported.into());
    }
    let parts = parse_path(path)?;
    let (name, parents) = parts.split_last().ok_or_else(bad_input)?;
    let ancestors = open_ancestors(root, parents)?;
    let from = ancestors.last().unwrap();
    let dst = if pair { parse_path(dest)? } else { Vec::new() };
    let (target, dstparents) = if pair {
        let (n, p) = dst.split_last().ok_or_else(bad_input)?;
        (*n, p)
    } else {
        ("", &[][..])
    };
    if pair
        && (parts == dst
            || (op == "rename_file" && parents != dstparents)
            || (op == "move_directory" && dst.starts_with(&parts)))
    {
        return Err(bad_input());
    }
    let to_dirs = if pair {
        open_ancestors(root, dstparents)?
    } else {
        Vec::new()
    };
    let to = to_dirs.last();
    let before = if op == "mkdir" {
        None
    } else {
        let data = from.symlink_metadata(name)?;
        if data.file_type().is_symlink()
            || (if matches!(op, "rmdir" | "move_directory") {
                !data.is_dir()
            } else {
                !data.is_file() || data.nlink() != 1
            })
        {
            return Err(bad_input());
        }
        Some(data)
    };
    if let Some(to) = to {
        match to.symlink_metadata(target) {
            Ok(_) => return Err(io::ErrorKind::AlreadyExists.into()),
            Err(e) if e.kind() == io::ErrorKind::NotFound => (),
            Err(e) => return Err(e),
        }
    }
    writeln!(output, "READY")?;
    output.flush()?;
    let mut permission = String::new();
    (&mut *input).take(8).read_line(&mut permission)?;
    if permission != "COMMIT\n" || !time_ok(deadline) {
        return Err(denied());
    }
    recheck(root, parents, from)?;
    if let Some(to) = to {
        recheck(root, dstparents, to)?;
    }
    if let Some(before) = before.as_ref() {
        let current = from.symlink_metadata(name)?;
        if current.file_type().is_symlink()
            || before.ino() == 0
            || current.ino() != before.ino()
            || current.dev() != before.dev()
            || current.is_file() != before.is_file()
            || current.is_dir() != before.is_dir()
        {
            return Err(io::ErrorKind::WouldBlock.into());
        }
    }
    if !time_ok(deadline) {
        return Err(denied());
    }
    match op {
        "mkdir" => from.create_dir(name),
        "rmdir" => from.remove_dir(name),
        "move_file" | "rename_file" | "move_directory" => move_new(from, name, to.unwrap(), target),
        "copy_file" => {
            let to = to.unwrap();
            let mut opts = OpenOptions::new();
            opts.read(true).follow(FollowSymlinks::No);
            let mut file = from.open_with(name, &opts)?;
            let info = file.metadata()?;
            if !info.is_file() || info.nlink() != 1 || info.len() > COPY_LIMIT {
                return Err(bad_input());
            }
            // Bind the opened source to the inode checked before approval.
            let expected = before.as_ref().ok_or_else(bad_input)?;
            if info.ino() != expected.ino() || info.dev() != expected.dev() {
                return Err(io::ErrorKind::WouldBlock.into());
            }
            to.create_dir(stage_name)?;
            let stage = match to.open_dir_nofollow(stage_name) {
                Ok(stage) => stage,
                Err(e) => {
                    let _ = to.remove_dir(stage_name);
                    return Err(e);
                }
            };
            let result = (|| {
                let mut opts = OpenOptions::new();
                opts.write(true).create_new(true).follow(FollowSymlinks::No);
                #[cfg(unix)]
                {
                    use cap_std::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                let mut new = stage.open_with("content", &opts)?;
                let written = io::copy((&mut file).take(COPY_LIMIT + 1).by_ref(), &mut new)?;
                if written > COPY_LIMIT || !time_ok(deadline) {
                    return Err(denied());
                }
                let copied = file.metadata()?;
                if copied.len() != info.len() || copied.modified()? != info.modified()? {
                    return Err(io::ErrorKind::WouldBlock.into());
                }
                new.sync_all()?;
                drop(new);
                recheck(root, dstparents, to)?;
                if !time_ok(deadline) {
                    return Err(denied());
                }
                stage.hard_link("content", to, target)
            })();
            let _ = stage.remove_file("content");
            drop(stage);
            let _ = to.remove_dir(stage_name);
            result
        }
        _ => Err(bad_input()),
    }
}
