import { createHash, randomUUID } from "node:crypto";
import {
  constants,
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { loadRunnerCredential } from "./background-runner-credential.cjs";
import {
  inspectDirectLinuxManifest,
  makeNodeBuildGrant,
} from "./background-runner-project-profile.cjs";

type Key = { projectId: string; folderGrantId: string };
const name = "node-project-approval.json";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
function privatePath(path: string, dir: boolean) {
  const stat = lstatSync(path);
  return (
    (dir ? stat.isDirectory() : stat.isFile() && stat.nlink === 1) &&
    stat.uid === process.getuid?.() &&
    (stat.mode & 0o077) === 0 &&
    realpathSync(path) === path
  );
}
export async function saveNodeProjectApproval(
  storage: string,
  key: Key,
  root: string,
  toolchain: string,
  origin: string,
  current: () => boolean,
  mode: "isolated" | "direct-linux-v1" = "isolated",
) {
  if (
    process.platform !== "linux" ||
    !privatePath(storage, true) ||
    !uuid.test(key.projectId) ||
    !uuid.test(key.folderGrantId) ||
    !isAbsolute(toolchain)
  )
    return false;
  const credentialFile = join(storage, "runner-credential.json");
  const connection = await loadRunnerCredential(credentialFile);
  if (connection.origin !== origin) return false;
  const grant = await makeNodeBuildGrant(root);
  if (!grant || !current()) return false;
  const manifestHash =
    mode === "direct-linux-v1"
      ? await inspectDirectLinuxManifest(grant.root)
      : undefined;
  if (mode === "direct-linux-v1" && !manifestHash) return false;
  const tmp = join(storage, "node-grant-" + randomUUID());
  try {
    await writeFile(
      tmp,
      JSON.stringify({
        ...key,
        mode,
        manifestHash,
        root: grant.root,
        device: String(grant.device),
        inode: String(grant.inode),
        credentialHash: digest(connection.credential),
        toolchain: realpathSync(toolchain),
        credentialRevision: lstatSync(credentialFile).mtimeMs,
        expiresAt: Date.now() + 86_400_000,
      }),
      { mode: 0o600, flag: "wx" },
    );
    if (!current()) return false;
    await rename(tmp, join(storage, name));
    return true;
  } finally {
    await rm(tmp, { force: true });
  }
}

export function readNodeProjectApproval(
  storage: string,
  key: Key,
  credential: string,
) {
  try {
    if (!privatePath(storage, true)) return;
    const file = join(storage, name);
    const fd = openSync(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let entry;
    try {
      const info = fstatSync(fd);
      if (
        !info.isFile() ||
        info.uid !== process.getuid?.() ||
        info.nlink !== 1 ||
        (info.mode & 0o077) !== 0 ||
        info.size > 8192
      )
        return;
      entry = JSON.parse(readFileSync(fd, "utf8"));
    } finally {
      closeSync(fd);
    }
    if (
      entry?.projectId !== key.projectId ||
      entry.folderGrantId !== key.folderGrantId ||
      entry.credentialHash !== digest(credential) ||
      !Number.isSafeInteger(entry.expiresAt) ||
      entry.expiresAt <= Date.now() ||
      !isAbsolute(entry.root) ||
      !isAbsolute(entry.toolchain) ||
      !/^\d{1,20}$/.test(entry.device) ||
      !/^[1-9]\d{0,19}$/.test(entry.inode)
    )
      return;
    const connection = join(storage, "runner-credential.json");
    if (
      !privatePath(connection, false) ||
      lstatSync(connection).mtimeMs !== entry.credentialRevision
    )
      return;
    const common = {
      grant: {
        root: entry.root as string,
        device: BigInt(entry.device),
        inode: BigInt(entry.inode),
      },
      toolchain: entry.toolchain as string,
    };
    if (
      entry.mode === "direct-linux-v1" &&
      typeof entry.manifestHash === "string" &&
      /^[a-f0-9]{64}$/.test(entry.manifestHash)
    )
      return {
        ...common,
        mode: "direct-linux-v1" as const,
        manifestHash: entry.manifestHash as string,
      };
    if (entry.mode !== undefined && entry.mode !== "isolated") return;
    return { ...common, mode: "isolated" as const, manifestHash: undefined };
  } catch {
    return;
  }
}
