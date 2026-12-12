import { execFile } from "node:child_process";
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { lstatSync, realpathSync, readFileSync } from "node:fs";
import { lstat, open, realpath, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, parse } from "node:path";
import {
  isBroadDeviceFolder,
  isProtectedDevicePath,
} from "./device-work-folder.cjs";
import { loadRunnerCredential } from "./background-runner-credential.cjs";
import type { NodeBuildResult } from "./background-runner-project-profile.cjs";

type Key = { projectId: string; folderGrantId: string };
type Project = {
  root: string;
  device: string;
  inode: string;
  manifestHash: string;
};
type Approval = Key & Project & { revision: number; expiresAt: number };
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const isKey = (key: Key) =>
  uuid.test(key.projectId) && uuid.test(key.folderGrantId);
const approvalName = "windows-project-approval.json";
const samePath = (a: string, b: string) =>
  process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
const mac = (token: string, value: string) =>
  createHmac("sha256", token).update(value).digest("hex");

async function exactFile(path: string) {
  const info = await lstat(path, { bigint: true });
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.nlink !== 1n ||
    !samePath(path, await realpath(path))
  )
    throw Error("unsafe_windows_build_file");
  return info;
}

// Pin both the selected directory identity and the package manifest the user reviews.
export async function inspectWindowsBuildProject(
  selectedRoot: string,
): Promise<Project | undefined> {
  try {
    if (
      !isAbsolute(selectedRoot) ||
      samePath(selectedRoot, parse(selectedRoot).root)
    )
      return;
    if (process.platform === "win32" && !/^[a-z]:\\/i.test(selectedRoot))
      return;
    const root = await realpath(selectedRoot);
    if (
      !samePath(root, selectedRoot) ||
      isProtectedDevicePath(root) ||
      (await isBroadDeviceFolder(root))
    )
      return;
    const directory = await lstat(root, { bigint: true });
    if (
      !directory.isDirectory() ||
      directory.isSymbolicLink() ||
      directory.ino < 1n
    )
      return;
    const manifest = join(root, "package.json");
    const info = await exactFile(manifest);
    if (info.size > 65_536n) return;
    const fd = await open(manifest, "r");
    try {
      const current = await fd.stat({ bigint: true });
      if (
        current.ino !== info.ino ||
        current.dev !== info.dev ||
        current.size !== info.size
      )
        return;
      const bytes = Buffer.alloc(65_537);
      const { bytesRead } = await fd.read(bytes, 0, bytes.length, 0);
      if (BigInt(bytesRead) !== info.size) return;
      const payload = bytes.subarray(0, bytesRead);
      const data = JSON.parse(payload.toString("utf8"));
      if (
        !data ||
        !["build", "test"].every(
          (name) =>
            typeof data.scripts?.[name] === "string" &&
            data.scripts[name].trim(),
        )
      )
        return;
      return {
        root,
        device: String(directory.dev),
        inode: String(directory.ino),
        manifestHash: createHash("sha256").update(payload).digest("hex"),
      };
    } finally {
      await fd.close();
    }
  } catch {
    return;
  }
}

function credentialInfo(storage: string) {
  const dir = lstatSync(storage);
  if (
    !dir.isDirectory() ||
    dir.isSymbolicLink() ||
    !samePath(storage, realpathSync(storage))
  )
    throw Error("unsafe_windows_runner_storage");
  const file = join(storage, "runner-credential.json");
  const info = lstatSync(file);
  if (
    !info.isFile() ||
    info.nlink !== 1 ||
    info.isSymbolicLink() ||
    !samePath(file, realpathSync(file))
  )
    throw Error("unsafe_windows_runner_credential");
  return { file, revision: info.mtimeMs };
}

export async function saveWindowsBuildApproval(
  storage: string,
  key: Key,
  root: string,
  origin: string,
  current: () => boolean,
) {
  if (process.platform !== "win32" || !isKey(key)) return false;
  const { file, revision } = credentialInfo(storage);
  const connection = await loadRunnerCredential(file);
  const project = await inspectWindowsBuildProject(root);
  if (
    !project ||
    connection.origin !== origin ||
    !current() ||
    credentialInfo(storage).revision !== revision
  )
    return false;
  const data = JSON.stringify({
    ...key,
    ...project,
    revision,
    expiresAt: Date.now() + 86_400_000,
  } satisfies Approval);
  const temp = join(storage, "windows-grant-" + randomUUID());
  try {
    await writeFile(
      temp,
      JSON.stringify({ data, mac: mac(connection.credential, data) }),
      { flag: "wx" },
    );
    if (!current() || credentialInfo(storage).revision !== revision)
      return false;
    await rename(temp, join(storage, approvalName));
    return true;
  } finally {
    await rm(temp, { force: true });
  }
}

export function readWindowsBuildApproval(
  storage: string,
  key: Key,
  token: string,
): Approval | undefined {
  try {
    if (process.platform !== "win32" || !isKey(key)) return;
    const { revision } = credentialInfo(storage);
    const file = join(storage, approvalName);
    const info = lstatSync(file);
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.isSymbolicLink() ||
      info.size > 8192 ||
      !samePath(file, realpathSync(file))
    )
      return;
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (
      typeof value.data !== "string" ||
      typeof value.mac !== "string" ||
      !/^[a-f0-9]{64}$/.test(value.mac) ||
      !timingSafeEqual(
        Buffer.from(value.mac, "hex"),
        Buffer.from(mac(token, value.data), "hex"),
      )
    )
      return;
    const entry: Approval = JSON.parse(value.data);
    if (
      entry.projectId !== key.projectId ||
      entry.folderGrantId !== key.folderGrantId ||
      entry.revision !== revision ||
      !Number.isSafeInteger(entry.expiresAt) ||
      entry.expiresAt <= Date.now()
    )
      return;
    return entry;
  } catch {
    return;
  }
}

export async function runWindowsProjectBuild(
  approval: Approval,
  node: string,
  cli: string,
  launcher: string,
  signal: AbortSignal,
  allowed: () => boolean,
): Promise<NodeBuildResult> {
  const running = () => !signal.aborted && allowed();
  const interrupted: NodeBuildResult = {
    status: "interrupted",
    percent: 0,
    output: "Project build and test interrupted",
  };
  const failed = (output: string): NodeBuildResult => ({
    status: "failed",
    percent: 0,
    output,
  });
  if (process.platform !== "win32")
    return failed("Windows build runtime unavailable");
  if (!running()) return interrupted;
  try {
    for (const executable of [node, cli, launcher]) await exactFile(executable);
    const project = await inspectWindowsBuildProject(approval.root);
    if (
      !project ||
      project.device !== approval.device ||
      project.inode !== approval.inode ||
      project.manifestHash !== approval.manifestHash
    )
      return failed(
        "Project or npm scripts changed; approve the project again",
      );
    if (!running()) return interrupted;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(600_000)]);
    const ended = await new Promise<boolean>((resolve) => {
      // The helper uses a Windows Job Object to stop descendants when its handle closes.
      // Keep project stdout and stderr out of the hub and do not accept remote command arguments.
      execFile(
        launcher,
        [node, cli, approval.root],
        {
          cwd: approval.root,
          windowsHide: true,
          signal: deadline,
          maxBuffer: 8 * 1024,
        },
        (error) => resolve(!error),
      );
    });
    if (!running()) return interrupted;
    if (ended)
      return {
        status: "complete",
        percent: 100,
        output: "Project build and tests passed",
      };
    return failed(
      deadline.aborted
        ? "Project build timed out"
        : "Project build or tests failed",
    );
  } catch {
    return running()
      ? failed("Windows project build prerequisites unavailable")
      : interrupted;
  }
}
