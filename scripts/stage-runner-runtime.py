#!/usr/bin/env python3
"""Stage the pinned Node runtime for a release VSIX; not used by end users."""
import argparse
import hashlib
from pathlib import Path
import shutil
import tarfile
import tempfile
from urllib.request import urlopen

VERSION = "24.24.0"
BASE = f"https://nodejs.org/dist/v{VERSION}/"
LINUX_ARCHIVE = f"node-v{VERSION}-linux-x64.tar.xz"
# Published in https://nodejs.org/en/blog/release/v24.24.0.
SHA256 = {
    LINUX_ARCHIVE: "e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17",
    "win-x64/node.exe": "48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e",
}


def digest(path):
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def download(name, target):
    with urlopen(BASE + name, timeout=30) as source, target.open("xb") as output:
        shutil.copyfileobj(source, output)
    if digest(target) != SHA256[name]:
        raise ValueError(f"Node checksum mismatch: {name}")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("target", choices=("linux-x64", "win32-x64"))
    args = parser.parse_args()
    output_dir = Path("out/extension/runtime").absolute()
    with tempfile.TemporaryDirectory() as raw:
        temp = Path(raw)
        archive = temp / "node.tar.xz"
        download(LINUX_ARCHIVE, archive)
        runtime = temp / "runtime"
        runtime.mkdir()
        with tarfile.open(archive, "r:xz") as tar:
            paths = [("LICENSE", "NODE-LICENSE.txt")]
            if args.target == "linux-x64":
                paths.append(("bin/node", "node"))
            for member, output in paths:
                item = tar.getmember(f"node-v{VERSION}-linux-x64/{member}")
                if not item.isfile():
                    raise ValueError(f"Expected a regular release file: {member}")
                with tar.extractfile(item) as source, (runtime / output).open("xb") as target:
                    shutil.copyfileobj(source, target)
        binary = runtime / ("node" if args.target == "linux-x64" else "node.exe")
        if args.target == "win32-x64":
            download("win-x64/node.exe", binary)
        else:
            binary.chmod(0o755)
        (runtime / "node.sha256").write_text(digest(binary) + "\n", encoding="ascii")
        shutil.copytree(runtime, output_dir)  # Do not silently mix with a previous target.
        print(f"Staged Node {VERSION} for {args.target} in {output_dir}")


if __name__ == "__main__":
    main()
