import type { Stats } from "node:fs";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { mkdir, mkdtemp, open, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

export const runnerGrantFile = "project-folders.json";
const maxSnapshotBytes = 256 * 1024;

function isPrivate(info: Stats) {
  return (
    process.platform === "win32" ||
    (info.uid === process.getuid?.() && (info.mode & 0o077) === 0)
  );
}

export const runnerWorkFolderFile = "work-folder.json";

export async function publishRunnerGrants(
  storage: string,
  snapshot: string,
  name: typeof runnerGrantFile | typeof runnerWorkFolderFile = runnerGrantFile,
) {
  if (Buffer.byteLength(snapshot) > maxSnapshotBytes)
    throw new Error("runner_grant_snapshot_too_large");
  await mkdir(storage, { recursive: true, mode: 0o700 });
  const dir = lstatSync(storage);
  if (!dir.isDirectory() || !isPrivate(dir))
    throw new Error("unsafe_runner_grant_directory");
  const scratch = await mkdtemp(join(storage, ".project-folders-"));
  const file = join(scratch, "snapshot");
  try {
    const fd = await open(file, "wx", 0o600);
    try {
      await fd.writeFile(snapshot);
      await fd.sync();
    } finally {
      await fd.close();
    }
    await rename(file, join(storage, name));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function readRunnerGrants(file: string) {
  try {
    const dir = lstatSync(dirname(file));
    const expected = lstatSync(file);
    if (
      !dir.isDirectory() ||
      !isPrivate(dir) ||
      !expected.isFile() ||
      !isPrivate(expected) ||
      expected.size > maxSnapshotBytes ||
      relative(dirname(file), realpathSync(dirname(file))) !== ""
    )
      return;
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const current = fstatSync(fd);
      if (
        current.dev !== expected.dev ||
        current.ino !== expected.ino ||
        current.size !== expected.size ||
        !isPrivate(current)
      )
        return;
      return readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    return;
  }
}
