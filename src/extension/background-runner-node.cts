import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  realpath,
} from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";

function samePath(a: string, b: string) {
  return process.platform === "win32"
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

async function hashFile(path: string) {
  const file = await lstat(path);
  if (
    !file.isFile() ||
    file.isSymbolicLink() ||
    file.size < 1 ||
    file.size > 200 * 1024 * 1024
  )
    throw new Error("invalid_runner_runtime");
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest();
}

async function privateDirectory(path: string) {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const dir = await lstat(path);
  if (
    !dir.isDirectory() ||
    dir.isSymbolicLink() ||
    !samePath(await realpath(path), path) ||
    (process.platform !== "win32" &&
      (dir.uid !== process.getuid?.() || (dir.mode & 0o077) !== 0))
  )
    throw new Error("unsafe_runner_runtime_directory");
}

// Copy the packaged runtime outside the extension directory so an extension update cannot remove it.
export async function installBundledRunnerNode(
  storage: string,
  bundle = join(__dirname, "runtime"),
) {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "win32")
    throw new Error("unsupported_platform");
  const filename = platform === "win32" ? "node.exe" : "node";
  const digest = (await readFile(join(bundle, "node.sha256"), "utf8")).trim();
  if (!/^[a-f0-9]{64}$/.test(digest))
    throw new Error("invalid_runner_runtime_manifest");
  const expected = Buffer.from(digest, "hex");
  const source = join(bundle, filename);
  if (!timingSafeEqual(await hashFile(source), expected))
    throw new Error("invalid_bundled_runner_runtime");
  await privateDirectory(storage);
  const runtimes = join(storage, "runtime");
  await privateDirectory(runtimes);
  const version = join(runtimes, digest);
  await privateDirectory(version);
  const executable = join(version, filename);
  try {
    await copyFile(source, executable, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!timingSafeEqual(await hashFile(executable), expected))
    throw new Error("invalid_installed_runner_runtime");
  if (platform === "linux") await chmod(executable, 0o700);
  return executable;
}
