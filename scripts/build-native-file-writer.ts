/**
 * Builds the native file-writing helper for the current platform with Cargo.
 * Run via npm run build:native-writer. The release executable is copied to
 * out/extension/native/ for packaging; the Windows executable ends in .exe.
 * This build script neither runs the helper nor writes user files. At runtime,
 * native-file-write-bridge.cts launches the packaged helper for write requests.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";

const target = resolve("out/native-writer-target");
const build = spawnSync(
  "cargo",
  [
    "build",
    "--release",
    "--manifest-path",
    "native/file-writer/Cargo.toml",
    "--target-dir",
    target,
    "--locked",
  ],
  { stdio: "inherit" },
);
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
const binary =
  process.platform === "win32"
    ? "hooshix-native-file-writer.exe"
    : "hooshix-native-file-writer";
const destination = resolve("out/extension/native");
mkdirSync(destination, { recursive: true });
copyFileSync(join(target, "release", binary), join(destination, binary));
