import { createHash } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { projectDeviceId } from "../../shared/device-binding-id.cjs";
import { isProtectedDevicePath } from "../device-work-folder.cjs";
import {
  publishRunnerGrants,
  readRunnerGrants,
  runnerWorkFolderFile,
} from "./project-grants.cjs";

type Grant = { binding: string; root: string; dev: string; ino: string };

export async function saveRunnerWorkFolder(
  storage: string,
  token: string,
  root: string,
) {
  const checked = await realpath(root);
  const info = await stat(checked, { bigint: true });
  if (checked !== root || !info.isDirectory() || isProtectedDevicePath(root))
    throw new Error("runner_work_folder_unavailable");
  const binding = projectDeviceId(
    createHash("sha256").update(token).digest("hex"),
  );
  await publishRunnerGrants(
    storage,
    JSON.stringify({
      binding,
      root,
      dev: info.dev.toString(),
      ino: info.ino.toString(),
    } satisfies Grant),
    runnerWorkFolderFile,
  );
}

export function forgetRunnerWorkFolder(storage: string) {
  return publishRunnerGrants(storage, "null", runnerWorkFolderFile);
}

export function runnerWorkFolderBinding(storage: string) {
  return read(storage)?.grant.binding;
}

function read(storage: string) {
  const file = join(storage, runnerWorkFolderFile);
  const snapshot = readRunnerGrants(file);
  if (!snapshot) return;
  try {
    const value = JSON.parse(snapshot) as Partial<Grant> | null;
    if (
      !value ||
      typeof value.binding !== "string" ||
      !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.binding) ||
      typeof value.root !== "string" ||
      !isAbsolute(value.root) ||
      typeof value.dev !== "string" ||
      typeof value.ino !== "string"
    )
      return;
    return { file, snapshot, grant: value as Grant };
  } catch {
    return;
  }
}

export async function resolveRunnerWorkFolder(
  storage: string,
  binding: string | undefined,
) {
  const saved = read(storage);
  if (!saved || saved.grant.binding !== binding) return;
  const { root, dev, ino } = saved.grant;
  try {
    const checked = await realpath(root);
    const info = await stat(checked, { bigint: true });
    const current = () => readRunnerGrants(saved.file) === saved.snapshot;
    if (
      checked === root &&
      !isProtectedDevicePath(root) &&
      info.isDirectory() &&
      info.dev.toString() === dev &&
      info.ino.toString() === ino &&
      current()
    )
      return { root, current };
  } catch {
    return;
  }
}
