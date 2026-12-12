import { mutateViaNativeHelper } from "./native-file-mutation-bridge.cjs";
import { formatJobLog } from "./job-log.cjs";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  type BigIntStats,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { insertAtPosition } from "../shared/edit-file-position.cjs";
import {
  MAX_EDIT_FILE_BYTES,
  parseEditFileInput,
  type EditFileResult,
} from "../shared/edit-file-rules.cjs";
import { parseWriteFileInput } from "../shared/write-file-rules.cjs";
import {
  planProjectPatch,
  type ProjectPatch,
} from "../shared/project-patch-rules.cjs";

type LockedPatch = { patch: ProjectPatch; expected: string };

function updatedText(
  current: string,
  input: NonNullable<ReturnType<typeof parseEditFileInput>>,
  locked?: LockedPatch,
): { text: string } | Extract<EditFileResult, { error: string }> {
  if (locked) return planProjectPatch(current, locked.patch, locked.expected);
  // A UTF-8 BOM is a file marker, not a document column.
  const bom = current.startsWith("\uFEFF") ? "\uFEFF" : "";
  const result = insertAtPosition(
    current.slice(bom.length),
    input.text,
    input.position,
  );
  return "error" in result ? result : { text: bom + result.text };
}

const fdPath = (fd: number) => "/proc/self/fd/" + fd;
const directoryFlags =
  constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
function sameEntry(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.ino !== 0n;
}
function sameVersion(a: BigIntStats, b: BigIntStats) {
  return (
    sameEntry(a, b) &&
    a.size === b.size &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.nlink === b.nlink &&
    a.mtimeNs === b.mtimeNs &&
    a.ctimeNs === b.ctimeNs
  );
}

/** Edits an existing regular file via a directory handle, never by following links. */
export function editApprovedFile(
  approvedFolder: string,
  raw: unknown,
  canWrite: () => boolean,
  hasUnsavedChanges: (path: string) => boolean = () => false,
  locked?: LockedPatch,
): EditFileResult {
  const input = parseEditFileInput(raw);
  if (!input) return { error: "invalid_input" };
  if (process.platform !== "linux") return { error: "unsupported_platform" };
  if (!canWrite() || !isAbsolute(approvedFolder))
    return { error: "file_unavailable" };
  const handles: number[] = [];
  let stage: number | undefined;
  let stagePath: string | undefined;
  let temporary: string | undefined;
  const openHandle = (path: string, flags: number, mode?: number) => {
    const fd = openSync(path, flags, mode);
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
    if (hasUnsavedChanges(target)) return { error: "file_has_unsaved_changes" };
    const destination = join(fdPath(parent), input.segments.at(-1)!);
    const named = lstatSync(destination, { bigint: true });
    const acceptable = (stat: BigIntStats) =>
      stat.isFile() &&
      stat.nlink === 1n &&
      stat.uid === BigInt(process.getuid!()) &&
      (stat.mode & 0o7111n) === 0n &&
      (stat.mode & 0o200n) !== 0n &&
      stat.size <= BigInt(MAX_EDIT_FILE_BYTES);
    if (!acceptable(named)) return { error: "file_unavailable" };
    const current = openHandle(
      destination,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const original = fstatSync(current, { bigint: true });
    if (!acceptable(original) || !sameVersion(named, original))
      return { error: "file_changed" };
    const buffer = Buffer.alloc(Number(original.size));
    let bytes = 0;
    while (bytes < buffer.length) {
      const n = readSync(current, buffer, bytes, buffer.length - bytes, bytes);
      if (!n) return { error: "file_changed" };
      bytes += n;
    }
    if (!sameVersion(original, fstatSync(current, { bigint: true })))
      return { error: "file_changed" };
    const currentText = new TextDecoder("utf-8", {
      fatal: true,
      ignoreBOM: true,
    }).decode(buffer);
    if (
      !parseWriteFileInput(
        { path: input.path, text: currentText },
        MAX_EDIT_FILE_BYTES,
      )
    )
      return { error: "file_unavailable" };
    const edit = updatedText(currentText, input, locked);
    if ("error" in edit) return edit;
    const updated = edit.text;
    if (
      !parseWriteFileInput(
        { path: input.path, text: updated },
        MAX_EDIT_FILE_BYTES,
      )
    )
      return { error: "invalid_input" };

    stagePath = mkdtempSync(join(fdPath(parent), ".hooshix-edit-"));
    stage = openHandle(stagePath, directoryFlags);
    const stageInfo = fstatSync(stage);
    if (
      stageInfo.uid !== process.getuid!() ||
      (stageInfo.mode & 0o777) !== 0o700 ||
      realpathSync(fdPath(stage)) !==
        join(parentPath, stagePath.split("/").at(-1)!)
    )
      return { error: "file_unavailable" };
    const stageFile = join(fdPath(stage), "content");
    const replacement = openHandle(
      stageFile,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    temporary = stageFile;
    if (fstatSync(replacement, { bigint: true }).gid !== original.gid)
      return { error: "file_unavailable" };
    writeFileSync(replacement, updated, "utf8");
    fchmodSync(replacement, Number(original.mode & 0o777n));
    fsyncSync(replacement);
    if (realpathSync(fdPath(parent)) !== parentPath || !canWrite())
      return { error: "file_unavailable" };
    if (hasUnsavedChanges(target)) return { error: "file_has_unsaved_changes" };
    // The final identity check detects conflicting changes before atomic publication.
    if (!sameVersion(original, lstatSync(destination, { bigint: true })))
      return { error: "file_changed" };
    renameSync(stageFile, destination);
    temporary = undefined;
    return { edited: true, bytesInserted: input.bytes };
  } catch {
    return { error: "file_unavailable" };
  } finally {
    if (temporary)
      try {
        unlinkSync(temporary);
      } catch {
        /* Cleanup is best effort. */
      }
    if (stage !== undefined && stagePath) {
      try {
        if (
          sameEntry(
            fstatSync(stage, { bigint: true }),
            lstatSync(stagePath, { bigint: true }),
          )
        )
          rmdirSync(stagePath);
      } catch {
        /* Cleanup is best effort. */
      }
    }
    for (const fd of handles.reverse())
      try {
        closeSync(fd);
      } catch {
        /* No result changes during cleanup. */
      }
  }
}

export async function editApprovedFileOnDevice(
  root: string,
  raw: unknown,
  canWrite: () => boolean,
  dirty: (path: string) => boolean = () => false,
  locked?: LockedPatch,
): Promise<EditFileResult> {
  if (process.platform !== "darwin" && process.platform !== "win32")
    return editApprovedFile(root, raw, canWrite, dirty, locked);
  const input = parseEditFileInput(raw);
  if (!input) return { error: "invalid_input" };
  let denied: EditFileResult | undefined;
  const status = await mutateViaNativeHelper({
    mode: "edit",
    root,
    input,
    canWrite,
    deadline: Date.now() + 15_000,
    prepare(snapshot, path) {
      if (dirty(path)) {
        denied = { error: "file_has_unsaved_changes" };
        return;
      }
      const text = new TextDecoder("utf-8", {
        fatal: true,
        ignoreBOM: true,
      }).decode(snapshot);
      if (!parseWriteFileInput({ path: input.path, text }, MAX_EDIT_FILE_BYTES))
        return;
      const result = updatedText(text, input, locked);
      if ("error" in result) {
        denied = result;
        return;
      }
      const updated = result.text;
      if (
        !parseWriteFileInput(
          { path: input.path, text: updated },
          MAX_EDIT_FILE_BYTES,
        )
      ) {
        denied = { error: "invalid_input" };
        return;
      }
      return Buffer.from(updated);
    },
  });
  return (
    denied ??
    (status === "EDITED"
      ? { edited: true, bytesInserted: input.bytes }
      : {
          error:
            status === "CHANGED"
              ? "file_changed"
              : status === "INVALID"
                ? "invalid_input"
                : "file_unavailable",
        })
  );
}

// Only a previously previewed patch takes this path. Ordinary insert jobs cannot set a digest.
export function applyApprovedPatchOnDevice(
  root: string,
  patch: ProjectPatch,
  expected: string,
  canWrite: () => boolean,
  dirty?: (path: string) => boolean,
) {
  const text = patch.text || (patch.type === "replace" ? patch.find : "");
  return editApprovedFileOnDevice(
    root,
    { path: patch.path, text, position: { at: "end" } },
    canWrite,
    dirty,
    { patch, expected },
  );
}

export const editFileDeviceJob: DeviceJobHandler = {
  name: "edit_file",
  enabled: ({ workFolder }) => !!workFolder,
  async run(job, context) {
    if (!context.workFolder) return undefined;
    const raw = job.operation.input;
    const rawPath =
      raw && typeof raw === "object" && "path" in raw ? raw.path : undefined;
    const path =
      parseWriteFileInput({ path: rawPath, text: "" })?.path ??
      "[invalid path]";
    const started = Date.now();
    context.log(
      formatJobLog(
        "edit_file",
        "Request received from ChatGPT via the hub",
        job.id,
        "file",
        path,
      ),
    );
    const result = await editApprovedFileOnDevice(
      context.workFolder,
      job.operation.input,
      context.canWrite ?? (() => false),
      context.hasUnsavedChanges,
    );
    context.log(
      formatJobLog(
        "edit_file",
        "error" in result ? "File not edited: " + result.error : "File edited",
        job.id,
        "file",
        path,
        "error" in result ? undefined : result.bytesInserted,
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
        context.log(formatJobLog("edit_file", label, job.id, "file", path));
      },
    };
  },
};
