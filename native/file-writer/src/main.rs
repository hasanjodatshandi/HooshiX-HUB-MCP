mod mutation;
mod path_ops;

use cap_fs_ext::{DirExt, FollowSymlinks, MetadataExt, OpenOptionsFollowExt};
use cap_std::{
    ambient_authority,
    fs::{Dir, DirBuilder, OpenOptions},
};
use std::io::{self, BufRead, Read, Write};
use std::path::{Component, Path};

const MAX_BYTES: usize = 100 * 1024 * 1024;

fn bad_input() -> io::Error {
    io::Error::from(io::ErrorKind::InvalidInput)
}

fn parse_path(path: &str) -> io::Result<Vec<&str>> {
    let parts: Vec<_> = path.split('/').collect();
    if path.len() > 480 || parts.len() > 32 {
        return Err(bad_input());
    }
    for part in &parts {
        if part.is_empty()
            || part.starts_with('.')
            || part.ends_with(['.', ' '])
            || part.len() > 240
            || part
                .chars()
                .any(|c| c.is_control() || r#"\:<>"|?*"#.contains(c))
            || !matches!(
                Path::new(part).components().collect::<Vec<_>>().as_slice(),
                [Component::Normal(_)]
            )
        {
            return Err(bad_input());
        }
    }
    Ok(parts)
}

fn open_ancestors(root: &Path, segments: &[&str]) -> io::Result<Vec<Dir>> {
    let path: Vec<_> = root.ancestors().collect();
    let top = path.last().ok_or_else(bad_input)?;
    let mut dirs = vec![Dir::open_ambient_dir(top, ambient_authority())?];
    for entry in path.iter().rev().skip(1) {
        let name = entry.file_name().ok_or_else(bad_input)?;
        dirs.push(dirs.last().unwrap().open_dir_nofollow(name)?);
    }
    for part in segments {
        dirs.push(dirs.last().unwrap().open_dir_nofollow(part)?);
    }
    Ok(dirs)
}

// The extension validates sensitive names and system paths before invoking
// this helper. The helper never traverses an absolute destination or a link.
fn create(
    root: &Path,
    path: &str,
    stage_name: &str,
    input: &mut impl BufRead,
    output: &mut impl Write,
) -> io::Result<()> {
    let segments = parse_path(path)?;
    if !root.is_absolute()
        || !stage_name.starts_with(".hooshix-write-")
        || stage_name.len() != ".hooshix-write-".len() + 32
        || !stage_name[".hooshix-write-".len()..]
            .bytes()
            .all(|b| b.is_ascii_hexdigit())
    {
        return Err(bad_input());
    }

    let mut length_line = String::new();
    (&mut *input).take(12).read_line(&mut length_line)?;
    let len = length_line
        .strip_suffix('\n')
        .and_then(|n| n.parse::<usize>().ok())
        .filter(|&n| n <= MAX_BYTES)
        .ok_or_else(bad_input)?;
    let mut bytes = vec![0; len];
    input.read_exact(&mut bytes)?;
    let text = std::str::from_utf8(&bytes).map_err(|_| bad_input())?;
    if text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
        || text.trim_start_matches('\u{feff}').starts_with("#!")
    {
        return Err(bad_input());
    }

    // Open each directory relative to the preceding handle. Keep the handles
    // alive until the operation completes, including on Windows.
    let parents = &segments[..segments.len() - 1];
    let ancestors = open_ancestors(root, parents)?;
    let parent = ancestors.last().unwrap();
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use cap_std::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    parent.create_dir_with(stage_name, &builder)?;
    let stage = parent.open_dir_nofollow(stage_name)?;
    let result = (|| {
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true).follow(FollowSymlinks::No);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = stage.open_with("content", &opts)?;
        let result = (|| {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            // Give the extension a final opportunity to revoke the request.
            writeln!(output, "READY")?;
            output.flush()?;
            let mut decision = String::new();
            (&mut *input).take(8).read_line(&mut decision)?;
            if decision != "COMMIT\n" {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            let current = open_ancestors(root, parents)?;
            let previous = parent.dir_metadata()?;
            let current_parent = current.last().unwrap().dir_metadata()?;
            if previous.ino() == 0
                || previous.ino() != current_parent.ino()
                || previous.dev() != current_parent.dev()
            {
                return Err(io::Error::from(io::ErrorKind::PermissionDenied));
            }
            // Linking on the same filesystem is atomic and refuses an
            // existing destination, including an existing symbolic link.
            stage.hard_link("content", parent, segments.last().unwrap())
        })();
        let _ = stage.remove_file("content");
        result
    })();
    drop(stage);
    let _ = parent.remove_dir(stage_name);
    result
}

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let mut out = io::stdout().lock();
    if let [tag, op, root, path, dest, stage, deadline] = args.as_slice() {
        let status = (|| {
            if tag != "path-op" {
                return Err(bad_input());
            }
            path_ops::run(
                op.to_str().ok_or_else(bad_input)?,
                Path::new(root),
                path.to_str().ok_or_else(bad_input)?,
                dest.to_str().ok_or_else(bad_input)?,
                stage.to_str().ok_or_else(bad_input)?,
                deadline
                    .to_str()
                    .ok_or_else(bad_input)?
                    .parse()
                    .map_err(|_| bad_input())?,
                &mut io::stdin().lock(),
                &mut out,
            )
        })();
        if let Err(ref error) = status {
            if std::env::var_os("HOOSHIX_NATIVE_PATH_DIAGNOSTIC").is_some() {
                eprintln!(
                    "path operation failed: {:?} ({:?})",
                    error.kind(),
                    error.raw_os_error()
                );
            }
        }
        let _ = writeln!(
            out,
            "{}",
            match status {
                Ok(()) => "APPLIED",
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => "EXISTS",
                Err(e) if e.kind() == io::ErrorKind::DirectoryNotEmpty => "NOT_EMPTY",
                Err(e) if e.kind() == io::ErrorKind::Unsupported => "UNSUPPORTED",
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => "INVALID",
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => "CHANGED",
                _ => "UNAVAILABLE",
            }
        );
        return;
    }
    if let [mode, root, path, stage, deadline] = args.as_slice() {
        let status = match (
            mode.to_str(),
            path.to_str(),
            stage.to_str(),
            deadline.to_str(),
        ) {
            (Some(mode), Some(path), Some(stage), Some(deadline)) => deadline
                .parse::<u128>()
                .map_err(|_| bad_input())
                .and_then(|deadline| {
                    mutation::run(
                        mode,
                        Path::new(root),
                        path,
                        stage,
                        deadline,
                        &mut io::stdin().lock(),
                        &mut out,
                    )
                }),
            _ => Err(bad_input()),
        };
        let _ = writeln!(
            out,
            "{}",
            match status {
                Ok(status) => status,
                Err(e) if e.kind() == io::ErrorKind::InvalidInput => "INVALID",
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => "CHANGED",
                _ => "UNAVAILABLE",
            }
        );
        return;
    }
    let outcome = match args.as_slice() {
        [root, path, stage] => match (path.to_str(), stage.to_str()) {
            (Some(path), Some(stage)) => create(
                Path::new(root),
                path,
                stage,
                &mut io::stdin().lock(),
                &mut out,
            ),
            _ => Err(bad_input()),
        },
        _ => Err(bad_input()),
    };
    let _ = writeln!(
        out,
        "{}",
        match outcome {
            Ok(()) => "CREATED",
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => "EXISTS",
            Err(e) if e.kind() == io::ErrorKind::InvalidInput => "INVALID",
            _ => "UNAVAILABLE",
        }
    );
}
