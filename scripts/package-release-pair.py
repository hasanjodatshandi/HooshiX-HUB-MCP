#!/usr/bin/env python3
"""Build a pair of deployment VSIX files from one clean HooshiX commit."""
import argparse
import hashlib
import json
from pathlib import Path, PurePosixPath
import shutil
import stat
import subprocess
import tempfile
import xml.etree.ElementTree as ET
import zipfile


SEEDS = {
    "linux-x64": "99e89202c3b8a464129dbf25bd0328b2dbf0767d86bc2de334c55fa8047bcd1a",
    "win32-x64": "3622dd2641433b9f9bf96072143bfe11e00fd047c8f45a389e0aacf12ae343fa",
}


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def extract_file(src, member, folder, relative):
    name = PurePosixPath(relative)
    if name.is_absolute() or ".." in name.parts:
        raise ValueError(f"Unexpected asset path: {relative}")
    info = src.getinfo(member)
    mode = info.external_attr >> 16
    if stat.S_ISLNK(mode):
        raise ValueError(f"Unexpected symlink asset: {member}")
    path = folder / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    with src.open(info) as origin, path.open("xb") as target:
        shutil.copyfileobj(origin, target)
    if mode & 0o111:
        path.chmod(0o755)


def install_assets(stage, target, seeds, native):
    runtime = "out/extension/runtime/"
    with zipfile.ZipFile(seeds[target]) as src:
        node = "node" if target == "linux-x64" else "node.exe"
        for name in (node, "node.sha256", "NODE-LICENSE.txt"):
            extract_file(src, "extension/" + runtime + name, stage, runtime + name)
        expected = (stage / runtime / "node.sha256").read_text().strip()
        if digest(stage / runtime / node) != expected:
            raise ValueError("Bundled Node checksum mismatch")
        extract_file(src, "extension/out/device-job-config.json", stage, "out/device-job-config.json")
    with zipfile.ZipFile(seeds["linux-x64"]) as src:
        root = "extension/dev-tools/"
        npm = root + "lib/node_modules/npm/"
        for entry in src.namelist():
            if entry.endswith("/"):
                continue
            if target == "linux-x64" and entry.startswith(root):
                extract_file(src, entry, stage, entry.removeprefix("extension/"))
            if target == "win32-x64" and entry.startswith(npm):
                extract_file(src, entry, stage, "out/extension/windows-build-v1/npm/" + entry.removeprefix(npm))
    folder = stage / "out/extension/native"
    folder.mkdir()
    required = ("hooshix-native-file-writer",) if target == "linux-x64" else (
        "hooshix-native-file-writer.exe", "hooshix-runner-launcher.exe",
    )
    for name in required:
        shutil.copy2(native / name, folder / name)
    if target == "win32-x64":
        name = "hooshix-host-node-build.exe"
        folder = stage / "out/extension/windows-build-v1"
        shutil.copy2(native / name, folder / name)


def build(root, output, target, version, commit, seeds, native, vsce):
    filename = f"hooshix-{version}-{target}.vsix"
    final = output / filename
    if final.exists():
        raise FileExistsError(final)
    with tempfile.TemporaryDirectory(prefix="vsix-", dir=output) as temp:
        stage = Path(temp)
        manifest = json.loads((root / "package.json").read_text())
        manifest.update(version=version, description="Connect VS Code to HooshiX Hub and work with files in an approved folder.")
        (stage / "package.json").write_text(json.dumps(manifest, indent=2) + "\n")
        (stage / "release-source.json").write_text(json.dumps({"commit": commit, "version": version, "target": target}) + "\n")
        for directory in ("extension", "shared"):
            for module in (root / "src" / directory).rglob("*.cts"):
                name = module.relative_to(root / "src").with_suffix(".cjs")
                destination = stage / "out" / name
                destination.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / "out" / name, destination)
        orm_dependencies = "out/extension/runner/node_modules"
        shutil.copytree(root / orm_dependencies, stage / orm_dependencies)
        shutil.copyfile(root / "out/extension.cjs", stage / "out/extension.cjs")
        install_assets(stage, target, seeds, native)
        subprocess.run(["node", str(root / "scripts/verify-runner-worker.ts"),
                        str(stage), target.split("-", 1)[0]], check=True)
        config_path = root / "out/connection-config.json"
        config = json.loads(config_path.read_text())
        if config != {
            "origin": "https://hub.hooshix.com",
            "issuer": "https://hub.hooshix.com/oauth",
            "clientId": "hooshix-device",
            "discoverEndpoints": True,
        }:
            raise ValueError("Release requires the production HooshiX native OAuth settings")
        shutil.copyfile(config_path, stage / "out/connection-config.json")
        staged = stage / filename
        subprocess.run(["node", str(vsce), "package", "--target", target, "--no-dependencies",
                        "--allow-missing-repository", "--skip-license", "--out", str(staged)], cwd=stage, check=True)
        with zipfile.ZipFile(staged) as archive:
            if archive.testzip() is not None:
                raise ValueError("Corrupt VSIX")
            if archive.read("extension/out/connection-config.json") != config_path.read_bytes():
                raise ValueError("Mismatch in packaged HooshiX connection settings")
            metadata = json.loads(archive.read("extension/release-source.json"))
            identity = next(x for x in ET.fromstring(archive.read("extension.vsixmanifest")).iter()
                            if x.tag.split("}")[-1] == "Identity")
            if metadata["commit"] != commit or identity.get("TargetPlatform") != target or identity.get("Version") != version:
                raise ValueError("Wrong artifact metadata")
            if any("windows-sandbox-session" in item or "hooshix-node-build.exe" in item for item in archive.namelist()):
                raise ValueError("Retired experiment was packaged")
            for package in ("@mikro-orm/core", "@mikro-orm/sql", "kysely"):
                manifest_path = f"{orm_dependencies}/{package}/package.json"
                if archive.read("extension/" + manifest_path) != (stage / manifest_path).read_bytes():
                    raise ValueError(f"Mismatch in packaged Runner dependency: {package}")
            for cjs in (stage / "out").rglob("*.cjs"):
                if archive.read("extension/" + cjs.relative_to(stage).as_posix()) != cjs.read_bytes():
                    raise ValueError("Mismatch in packaged source output")
        final.write_bytes(staged.read_bytes())
    print(digest(final), final, flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--linux-seed", type=Path, required=True)
    parser.add_argument("--windows-seed", type=Path, required=True)
    parser.add_argument("--native", type=Path, required=True, help="directory with freshly built native binaries")
    parser.add_argument("--vsce", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    root = Path.cwd()
    if subprocess.check_output(["git", "status", "--porcelain"], text=True).strip():
        raise ValueError("Commit or move unrelated edits before building a release")
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    version = json.loads((root / "package.json").read_text())["version"]
    seeds = {"linux-x64": args.linux_seed.resolve(), "win32-x64": args.windows_seed.resolve()}
    for target, path in seeds.items():
        if digest(path) != SEEDS[target]:
            raise ValueError(f"Wrong pinned 0.6.3 asset seed for {target}")
    output = args.out.resolve()
    output.mkdir(parents=True, exist_ok=True)
    subprocess.run(["npm", "run", "build:extension"], check=True)
    for target in seeds:
        build(root, output, target, version, commit, seeds, args.native.resolve(), args.vsce.resolve())


if __name__ == "__main__":
    main()
