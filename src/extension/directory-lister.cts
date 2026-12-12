import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import {
  lstat,
  open,
  opendir,
  realpath,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { formatJobLog } from "./job-log.cjs";
import {
  isListableName,
  MAX_DIRECTORY_ENTRIES,
  MAX_LIST_PAGE,
  parseListFilesInput,
  type ListedEntry,
  type ListFilesResult,
} from "../shared/list-files-rules.cjs";

const sameEntry = (a: BigIntStats, b: BigIntStats) =>
  a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;

const sameVersion = (a: BigIntStats, b: BigIntStats) =>
  sameEntry(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

function fdPath(fd: FileHandle) {
  return "/proc/self/fd/" + fd.fd;
}

/** Enumerates direct children only, and returns names only after checking the approved path again. */
export async function listApprovedDirectory(
  approvedFolder: string,
  raw: unknown,
  canAccess = () => true,
  options: { scanLimit?: number; includeSize?: boolean } = {},
): Promise<ListFilesResult> {
  const request = parseListFilesInput(raw);
  if (!request) return { error: "invalid_input" };
  if (
    !canAccess() ||
    !isAbsolute(approvedFolder) ||
    (process.platform === "win32" && approvedFolder.startsWith("\\\\"))
  )
    return { error: "directory_unavailable" };
  const handles: FileHandle[] = [];
  try {
    const root = await realpath(approvedFolder);
    if (relative(approvedFolder, root) !== "" || isProtectedDevicePath(root))
      return { error: "directory_unavailable" };
    const seen: Array<{ path: string; stat: BigIntStats }> = [];
    let cursor = root;
    for (const segment of ["", ...request.segments]) {
      if (segment) cursor = join(cursor, segment);
      const stat = await lstat(cursor, { bigint: true });
      if (
        !stat.isDirectory() ||
        stat.isSymbolicLink() ||
        stat.ino === 0n ||
        isProtectedDevicePath(cursor) ||
        relative(cursor, await realpath(cursor)) !== ""
      )
        return { error: "directory_unavailable" };
      seen.push({ path: cursor, stat });
    }
    const target = seen.at(-1)!;
    let scanPath = target.path;
    if (process.platform === "linux") {
      // Keep directory handles open until enumeration and path verification complete.
      for (const [i, entry] of seen.entries()) {
        const name =
          i === 0
            ? root
            : join(fdPath(handles.at(-1)!), request.segments[i - 1]!);
        const dir = await open(
          name,
          constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
        );
        handles.push(dir);
        if (!sameEntry(entry.stat, await dir.stat({ bigint: true })))
          return { error: "directory_changed" };
      }
      scanPath = fdPath(handles.at(-1)!);
    }
    if (!canAccess()) return { error: "directory_unavailable" };
    const dir = await opendir(scanPath);
    const entries: ListedEntry[] = [];
    let count = 0;
    for await (const entry of dir) {
      if (
        ++count >
        Math.min(
          options.scanLimit ?? MAX_DIRECTORY_ENTRIES,
          MAX_DIRECTORY_ENTRIES,
        )
      )
        return { error: "directory_too_large" };
      if (
        !isListableName(entry.name) ||
        entry.isSymbolicLink() ||
        isProtectedDevicePath(join(target.path, entry.name))
      )
        continue;
      if (entry.isFile() || entry.isDirectory()) {
        // Check the named entry as well as the directory entry, including on Windows.
        const candidate = join(scanPath, entry.name);
        let info: BigIntStats;
        try {
          info = await lstat(candidate, { bigint: true });
        } catch {
          continue;
        }
        if (info.isSymbolicLink()) continue;
        if (info.isFile() || info.isDirectory())
          entries.push({
            name: entry.name,
            kind: info.isDirectory() ? "directory" : "file",
            ...(options.includeSize &&
            info.isFile() &&
            info.size <= BigInt(Number.MAX_SAFE_INTEGER)
              ? { size: Number(info.size) }
              : {}),
          });
      }
    }
    for (const entry of seen) {
      if (
        relative(entry.path, await realpath(entry.path)) !== "" ||
        !sameVersion(entry.stat, await lstat(entry.path, { bigint: true }))
      )
        return { error: "directory_changed" };
    }
    if (!canAccess()) return { error: "directory_unavailable" };
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const tag = createHash("sha256")
      .update(
        JSON.stringify([
          target.stat.dev.toString(),
          target.stat.ino.toString(),
          request.path,
          entries,
        ]),
      )
      .digest("hex");
    let offset = 0;
    if (request.cursor) {
      const [providedTag, offsetText] = request.cursor.split(":");
      offset = Number(offsetText);
      if (
        providedTag !== tag ||
        offset >= entries.length ||
        offset % MAX_LIST_PAGE !== 0
      )
        return { error: "invalid_cursor" };
    }
    const next = offset + MAX_LIST_PAGE;
    return {
      entries: entries.slice(offset, next),
      nextCursor: next < entries.length ? tag + ":" + next : null,
    };
  } catch {
    return { error: "directory_unavailable" };
  } finally {
    for (const handle of handles.reverse())
      await handle.close().catch(() => undefined);
  }
}

export const listFilesDeviceJob: DeviceJobHandler = {
  name: "list_files",
  enabled: ({ workFolder }) => !!workFolder,
  async run(job, context) {
    if (!context.workFolder) return undefined;
    const directory =
      parseListFilesInput(job.operation.input)?.path ?? "[invalid path]";
    const started = Date.now();
    const log = (label: string, elapsed?: number) =>
      context.log(
        formatJobLog(
          "list_files",
          label,
          job.id,
          "directory",
          directory,
          undefined,
          elapsed,
        ),
      );
    log("Request received from ChatGPT via the hub");
    const result = await listApprovedDirectory(
      context.workFolder,
      job.operation.input,
      context.canWrite ?? (() => false),
    );
    log(
      "error" in result
        ? "Directory not listed: " + result.error
        : "Directory listed (" + result.entries.length + " entries)",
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
