import { mutateViaNativeHelper } from "./native-file-mutation-bridge.cjs";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
  unlinkSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  parseDeleteFileInput,
  type DeleteFileResult,
} from "../shared/delete-file-rules.cjs";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { formatJobLog } from "./job-log.cjs";

const fdPath = (fd: number) => "/proc/self/fd/" + fd;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const maxJobAgeMs = 30_000;

function sameVersion(a: BigIntStats, b: BigIntStats) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.ino !== 0n &&
    a.mode === b.mode &&
    a.nlink === b.nlink &&
    a.ctimeNs === b.ctimeNs &&
    a.mtimeNs === b.mtimeNs &&
    a.size === b.size
  );
}

/** Permanently removes one existing file from the active approved folder. */
export function deleteApprovedFile(
  approvedFolder: string,
  raw: unknown,
  canWrite: () => boolean,
  hasUnsavedChanges: (path: string) => boolean = () => false,
  expiresAt = Date.now() + maxJobAgeMs,
): DeleteFileResult {
  const started = Date.now();
  const input = parseDeleteFileInput(raw);
  if (!input) return { error: "invalid_input" };
  if (process.platform !== "linux") return { error: "unsupported_platform" };
  if (
    !Number.isSafeInteger(expiresAt) ||
    expiresAt <= started ||
    expiresAt - started > maxJobAgeMs + 5_000
  )
    return { error: "request_expired" };
  if (!canWrite() || !isAbsolute(approvedFolder))
    return { error: "file_unavailable" };
  const handles: number[] = [];
  const openHandle = (path: string, flags: number) => {
    const fd = openSync(path, flags);
    handles.push(fd);
    return fd;
  };
  try {
    const root = realpathSync(approvedFolder);
    if (root !== approvedFolder || isProtectedDevicePath(root))
      return { error: "file_unavailable" };
    const target = join(root, ...input.segments);
    if (isProtectedDevicePath(target)) return { error: "file_unavailable" };
    let parent = openHandle(root, directoryFlags);
    if (realpathSync(fdPath(parent)) !== root)
      return { error: "file_unavailable" };
    for (const part of input.segments.slice(0, -1))
      parent = openHandle(join(fdPath(parent), part), directoryFlags);
    const parentPath = join(root, ...input.segments.slice(0, -1));
    if (realpathSync(fdPath(parent)) !== parentPath || !canWrite())
      return { error: "file_unavailable" };
    const destination = join(fdPath(parent), input.segments.at(-1)!);
    const version = lstatSync(destination, { bigint: true });
    if (
      !version.isFile() ||
      version.nlink !== 1n ||
      version.uid !== BigInt(process.getuid!()) ||
      (version.mode & 0o7111n) !== 0n
    )
      return { error: "file_unavailable" };
    const fd = openHandle(
      destination,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
    if (!sameVersion(version, fstatSync(fd, { bigint: true })))
      return { error: "file_changed" };
    if (hasUnsavedChanges(target)) return { error: "file_has_unsaved_changes" };
    if (Date.now() >= expiresAt) return { error: "request_expired" };
    if (realpathSync(fdPath(parent)) !== parentPath || !canWrite())
      return { error: "file_unavailable" };
    if (hasUnsavedChanges(target)) return { error: "file_has_unsaved_changes" };
    if (!sameVersion(version, lstatSync(destination, { bigint: true })))
      return { error: "file_changed" };
    // unlink removes only the directory entry; it never follows a link or removes a directory.
    if (Date.now() >= expiresAt) return { error: "request_expired" };
    unlinkSync(destination);
    return { deleted: true };
  } catch {
    return { error: "file_unavailable" };
  } finally {
    for (const fd of handles.reverse())
      try {
        closeSync(fd);
      } catch {
        /* No result changes during cleanup. */
      }
  }
}

export async function deleteApprovedFileOnDevice(
  root: string,
  raw: unknown,
  canWrite: () => boolean,
  dirty: (path: string) => boolean = () => false,
  deadline: number,
): Promise<DeleteFileResult> {
  if (process.platform !== "darwin" && process.platform !== "win32")
    return deleteApprovedFile(root, raw, canWrite, dirty, deadline);
  const input = parseDeleteFileInput(raw);
  if (!input) return { error: "invalid_input" };
  const now = Date.now();
  if (
    !Number.isSafeInteger(deadline) ||
    deadline <= now ||
    deadline - now > maxJobAgeMs + 5_000
  )
    return { error: "request_expired" };
  let hasDirtyFile = false;
  const status = await mutateViaNativeHelper({
    mode: "delete",
    root,
    input,
    canWrite,
    deadline,
    prepare(_snapshot, path) {
      hasDirtyFile = dirty(path);
      return hasDirtyFile ? undefined : Buffer.alloc(0);
    },
  });
  return status === "DELETED"
    ? { deleted: true }
    : {
        error: hasDirtyFile
          ? "file_has_unsaved_changes"
          : status === "CHANGED"
            ? "file_changed"
            : Date.now() >= deadline
              ? "request_expired"
              : status === "INVALID"
                ? "invalid_input"
                : "file_unavailable",
      };
}

export const deleteFileDeviceJob: DeviceJobHandler = {
  name: "delete_file",
  enabled: ({ workFolder }) => !!workFolder,
  async run(job, context) {
    if (!context.workFolder) return undefined;
    const raw = job.operation.input;
    const fields =
      raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const input = parseDeleteFileInput({ path: fields.path });
    const path = input?.path ?? "[invalid path]";
    const started = Date.now();
    const log = (label: string, elapsed?: number) =>
      context.log(
        formatJobLog(
          "delete_file",
          label,
          job.id,
          "file",
          path,
          undefined,
          elapsed,
        ),
      );
    log("Request received from ChatGPT via the hub");
    const result = await deleteApprovedFileOnDevice(
      context.workFolder,
      { path: fields.path },
      context.canWrite ?? (() => false),
      context.hasUnsavedChanges,
      typeof fields.expiresAt === "number" ? fields.expiresAt : 0,
    );
    log(
      "error" in result
        ? "File not deleted: " + result.error
        : "File permanently deleted",
      Date.now() - started,
    );
    return {
      result,
      delivery(stage) {
        log(
          stage === "sent"
            ? "Result accepted by the hub for ChatGPT"
            : stage === "not_sent"
              ? "Result not sent"
              : "Hub did not confirm receipt of result",
        );
      },
    };
  },
};
