use super::{bad_input, open_ancestors, parse_path};
use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use std::ffi::OsStr;
use std::io::{self, BufRead, Read, Write};
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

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
fn move_new(
    from: &Dir,
    name: &str,
    to: &Dir,
    dest: &str,
    _: &cap_std::fs::Metadata,
) -> io::Result<()> {
    rustix::fs::renameat_with(from, name, to, dest, rustix::fs::RenameFlags::NOREPLACE)
        .map_err(io::Error::from)
}

#[cfg(windows)]
fn move_new(
    from: &Dir,
    name: &str,
    to: &Dir,
    dest: &str,
    expected: &cap_std::fs::Metadata,
) -> io::Result<()> {
    use cap_std::fs::OpenOptionsExt;
    use std::mem::{offset_of, size_of};
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Wdk::Storage::FileSystem::{
        FileRenameInformation, NtSetInformationFile, FILE_RENAME_INFORMATION,
    };
    use windows_sys::Win32::Foundation::RtlNtStatusToDosError;
    use windows_sys::Win32::Storage::FileSystem::{
        DELETE, FILE_FLAG_BACKUP_SEMANTICS, FILE_READ_ATTRIBUTES, SYNCHRONIZE,
    };
    use windows_sys::Win32::System::IO::IO_STATUS_BLOCK;

    let mut options = OpenOptions::new();
    options
        .read(true)
        .access_mode(DELETE | FILE_READ_ATTRIBUTES | SYNCHRONIZE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS)
        .follow(FollowSymlinks::No);
    let source = from.open_with(name, &options)?;
    let actual = source.metadata()?;
    if actual.ino() != expected.ino()
        || actual.dev() != expected.dev()
        || actual.is_dir() != expected.is_dir()
        || actual.is_file() != expected.is_file()
        || (actual.is_file() && actual.nlink() != 1)
    {
        return Err(io::ErrorKind::WouldBlock.into());
    }

    // Rename the open source relative to the already verified destination
    // directory handle. Keep ReplaceIfExists false in the zeroed buffer.
    let target: Vec<u16> = dest.encode_utf16().collect();
    let name_bytes = target.len() * size_of::<u16>();
    let size = (offset_of!(FILE_RENAME_INFORMATION, FileName) + name_bytes)
        .max(size_of::<FILE_RENAME_INFORMATION>());
    let mut storage = vec![0_usize; size.div_ceil(size_of::<usize>())];
    let info = storage.as_mut_ptr().cast::<FILE_RENAME_INFORMATION>();
    // SAFETY: the aligned buffer covers the header and the trailing UTF-16
    // name, and both handles remain open for the duration of the syscall.
    let mut result = IO_STATUS_BLOCK::default();
    let status = unsafe {
        (*info).RootDirectory = to.as_raw_handle();
        (*info).FileNameLength = name_bytes as u32;
        std::ptr::copy_nonoverlapping(
            target.as_ptr(),
            std::ptr::addr_of_mut!((*info).FileName).cast::<u16>(),
            target.len(),
        );
        NtSetInformationFile(
            source.as_raw_handle(),
            &mut result,
            info.cast(),
            size as u32,
            FileRenameInformation,
        )
    };
    if status < 0 {
        // SAFETY: this conversion accepts any NTSTATUS and does not dereference pointers.
        Err(io::Error::from_raw_os_error(
            unsafe { RtlNtStatusToDosError(status) } as i32,
        ))
    } else {
        Ok(())
    }
}

#[cfg(not(any(target_os = "linux", windows)))]
fn move_new(_: &Dir, _: &str, _: &Dir, _: &str, _: &cap_std::fs::Metadata) -> io::Result<()> {
    Err(io::Error::from(io::ErrorKind::Unsupported))
}
// Never descend into links or cross mounted filesystems while deleting.
fn deletion_dir(parent: &Dir, name: &OsStr, expected: &cap_std::fs::Metadata) -> io::Result<Dir> {
    #[cfg(target_os = "linux")]
    let child = {
        use rustix::fs::{openat2, Mode, OFlags, ResolveFlags};
        let fd = openat2(
            parent,
            name,
            OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC,
            Mode::empty(),
            ResolveFlags::BENEATH | ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_XDEV,
        )
        .map_err(io::Error::from)?;
        Dir::from_std_file(fd.into())
    };
    #[cfg(not(target_os = "linux"))]
    let child = parent.open_dir_nofollow(name)?;
    let opened = child.dir_metadata()?;
    if opened.ino() == 0
        || opened.ino() != expected.ino()
        || opened.dev() != expected.dev()
        || opened.dev() != parent.dir_metadata()?.dev()
    {
        return Err(denied());
    }
    Ok(child)
}

fn delete_contents(dir: &Dir, deadline: u128, depth: usize, remove: bool) -> io::Result<()> {
    if depth > 128 || !time_ok(deadline) {
        return Err(denied());
    }
    for entry in dir.entries()? {
        if !time_ok(deadline) {
            return Err(denied());
        }
        let name = entry?.file_name();
        let data = dir.symlink_metadata(&name)?;
        if data.file_type().is_symlink() {
            return Err(denied());
        }
        if data.is_dir() {
            let child = deletion_dir(dir, &name, &data)?;
            delete_contents(&child, deadline, depth + 1, remove)?;
            if remove {
                // Windows requires closing the enumerated handle before removing its directory.
                drop(child);
                let current = dir.symlink_metadata(&name)?;
                if !current.is_dir()
                    || current.file_type().is_symlink()
                    || current.ino() != data.ino()
                    || current.dev() != data.dev()
                    || !time_ok(deadline)
                {
                    return Err(denied());
                }
                dir.remove_dir(&name)?;
            }
        } else if data.is_file() {
            if remove {
                dir.remove_file(&name)?;
            }
        } else {
            return Err(denied());
        }
    }
    Ok(())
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
        "mkdir"
            | "rmdir"
            | "rmdir_tree"
            | "copy_file"
            | "move_file"
            | "rename_file"
            | "move_directory"
    ) || !root.is_absolute()
        || !time_ok(deadline)
        || !stage_name
            .strip_prefix(".hooshix-path-")
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        || pair == dest.is_empty()
    {
        return Err(bad_input());
    }
    if moving && !cfg!(any(target_os = "linux", windows)) {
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
            || (if matches!(op, "rmdir" | "rmdir_tree" | "move_directory") {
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
        "rmdir_tree" => {
            let expected = before.as_ref().ok_or_else(bad_input)?;
            let child = deletion_dir(from, OsStr::new(name), expected)?;
            // Reject unsupported entries before touching any contents.
            delete_contents(&child, deadline, 1, false)?;
            recheck(root, parents, from)?;
            let current = from.symlink_metadata(name)?;
            if current.ino() != expected.ino() || current.dev() != expected.dev() {
                return Err(denied());
            }
            delete_contents(&child, deadline, 1, true)?;
            drop(child);
            recheck(root, parents, from)?;
            let current = from.symlink_metadata(name)?;
            if !current.is_dir()
                || current.file_type().is_symlink()
                || current.ino() != expected.ino()
                || current.dev() != expected.dev()
                || !time_ok(deadline)
            {
                return Err(denied());
            }
            from.remove_dir(name)
        }
        "move_file" | "rename_file" | "move_directory" => move_new(
            from,
            name,
            to.unwrap(),
            target,
            before.as_ref().ok_or_else(bad_input)?,
        ),
        "copy_file" => {
            let to = to.unwrap();
            let mut opts = OpenOptions::new();
            opts.read(true).follow(FollowSymlinks::No);
            let mut file = from.open_with(name, &opts)?;
            let info = file.metadata()?;
            if !info.is_file() || info.nlink() != 1 {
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
                // Stream the inspected source length; do not follow a growing file indefinitely.
                let mut source = (&mut file).take(info.len());
                let mut buffer = vec![0_u8; 128 * 1024];
                let mut written = 0_u64;
                loop {
                    if !time_ok(deadline) {
                        return Err(denied());
                    }
                    let n = source.read(&mut buffer)?;
                    if n == 0 {
                        break;
                    }
                    new.write_all(&buffer[..n])?;
                    written += n as u64;
                }
                if written != info.len() {
                    return Err(io::ErrorKind::WouldBlock.into());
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
