import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdtemp,
  open,
  realpath,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { formatJobLog } from "./job-log.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import { writeViaNativeHelper } from "./native-file-write-bridge.cjs";
import {
  MAX_TRANSFER_BYTES,
  MAX_WRITE_BYTES,
  parseWriteFileInput,
} from "../shared/write-file-rules.cjs";

type WriteResult =
  | { created: true; bytesWritten: number }
  | {
      error:
        | "invalid_input"
        | "file_exists"
        | "file_unavailable"
        | "unsupported_platform";
    };

const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (fd: FileHandle) => "/proc/self/fd/" + fd.fd;

function inside(root: string, target: string) {
  const part = relative(root, target);
  return (
    part === "" ||
    (part !== ".." && !part.startsWith(".." + sep) && !isAbsolute(part))
  );
}

/**
 * Creates one new file under the approved folder. Directory handles keep every
 * path component anchored and reject symlinks. A hard-link publishes the
 * completed temporary file atomically and never replaces an existing entry.
 * macOS and Windows use the packaged native helper for equivalent checks.
 */
export async function writeApprovedFile(
  approvedFolder: string,
  raw: unknown,
  canWrite: () => boolean = () => true,
  maxBytes = MAX_WRITE_BYTES,
): Promise<WriteResult> {
  const input = parseWriteFileInput(raw, maxBytes);
  if (!input) return { error: "invalid_input" };
  if (process.platform === "darwin" || process.platform === "win32") {
    const outcome = await writeViaNativeHelper(approvedFolder, input, canWrite);
    if (outcome === "CREATED")
      return { created: true, bytesWritten: input.bytes };
    return {
      error:
        outcome === "EXISTS"
          ? "file_exists"
          : outcome === "INVALID"
            ? "invalid_input"
            : "file_unavailable",
    };
  }
  if (process.platform !== "linux") return { error: "unsupported_platform" };
  if (!canWrite() || !isAbsolute(approvedFolder))
    return { error: "file_unavailable" };
  const handles: FileHandle[] = [];
  let stage: FileHandle | undefined;
  let stagePath: string | undefined;
  let ownsTemporary = false;
  try {
    const root = await realpath(approvedFolder);
    if (root !== approvedFolder || isProtectedDevicePath(root))
      return { error: "file_unavailable" };
    const target = join(root, ...input.segments);
    if (!inside(root, target) || isProtectedDevicePath(target))
      return { error: "file_unavailable" };
    let parent = await open(root, directoryFlags);
    handles.push(parent);
    if ((await realpath(fdPath(parent))) !== root)
      return { error: "file_unavailable" };
    for (const part of input.segments.slice(0, -1)) {
      parent = await open(join(fdPath(parent), part), directoryFlags);
      handles.push(parent);
    }
    const parentPath = join(root, ...input.segments.slice(0, -1));
    if ((await realpath(fdPath(parent))) !== parentPath || !canWrite())
      return { error: "file_unavailable" };
    stagePath = await mkdtemp(join(fdPath(parent), ".hooshix-write-"));
    stage = await open(stagePath, directoryFlags);
    const stageInfo = await stage.stat();
    if (
      stageInfo.uid !== process.getuid?.() ||
      (stageInfo.mode & 0o777) !== 0o700 ||
      (await realpath(fdPath(stage))) !==
        join(parentPath, stagePath.split("/").at(-1)!)
    )
      return { error: "file_unavailable" };
    const temporary = join(fdPath(stage), "content");
    const file = await open(
      temporary,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    ownsTemporary = true;
    try {
      await file.writeFile(input.text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    if ((await realpath(fdPath(parent))) !== parentPath || !canWrite())
      return { error: "file_unavailable" };
    try {
      await link(temporary, join(fdPath(parent), input.segments.at(-1)!));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST")
        return { error: "file_exists" };
      throw error;
    }
    return { created: true, bytesWritten: input.bytes };
  } catch {
    return { error: "file_unavailable" };
  } finally {
    if (stage && stagePath) {
      if (ownsTemporary)
        await unlink(join(fdPath(stage), "content")).catch(() => undefined);
      try {
        const [opened, named] = await Promise.all([
          stage.stat({ bigint: true }),
          lstat(stagePath, { bigint: true }),
        ]);
        if (
          opened.ino !== 0n &&
          named.ino === opened.ino &&
          named.dev === opened.dev
        )
          await rmdir(stagePath);
      } catch {
        // Cleanup failure cannot change the result of a completed write.
      }
      await stage.close().catch(() => undefined);
    }
    for (const handle of handles.reverse())
      await handle.close().catch(() => undefined);
  }
}

function makeWriteFileDeviceJob(
  name: string,
  maxBytes: number,
): DeviceJobHandler {
  return {
    name,
    enabled: ({ workFolder }) => !!workFolder,
    async run(job, context) {
      if (!context.workFolder) return undefined;
      const raw = job.operation.input;
      const fields =
        raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
      const path =
        parseWriteFileInput({ path: fields.path, text: "" })?.path ??
        "[invalid path]";
      const tool =
        name === "write_file"
          ? name
          : fields.source === "upload"
            ? "write_uploaded_file"
            : "write_file_transfer";
      const started = Date.now();
      context.log(
        formatJobLog(
          tool,
          "Request received from ChatGPT via the hub",
          job.id,
          "file",
          path,
        ),
      );
      const result = await writeApprovedFile(
        context.workFolder,
        raw,
        context.canWrite,
        maxBytes,
      );
      context.log(
        formatJobLog(
          tool,
          "error" in result
            ? "File not created: " + result.error
            : "File created",
          job.id,
          "file",
          path,
          "error" in result ? undefined : result.bytesWritten,
          Date.now() - started,
        ),
      );
      return {
        result,
        delivery(stage) {
          const label =
            stage === "sent"
              ? "Result accepted by the hub for ChatGPT"
              : stage === "not_sent"
                ? "Result not sent"
                : "Hub did not confirm receipt of result";
          context.log(formatJobLog(tool, label, job.id, "file", path));
        },
      };
    },
  };
}

export const writeFileDeviceJob = makeWriteFileDeviceJob(
  "write_file",
  MAX_WRITE_BYTES,
);
export const writeTransferredFileDeviceJob = makeWriteFileDeviceJob(
  "write_transferred_file",
  MAX_TRANSFER_BYTES,
);
