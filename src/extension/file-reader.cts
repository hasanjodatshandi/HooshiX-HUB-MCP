import type { DeviceJobHandler } from "./device-job-handlers.cjs";
import { formatJobLog } from "./job-log.cjs";
import { isProtectedDevicePath } from "./device-work-folder.cjs";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const maxChunkBytes = 32_768;
const executableTypes =
  /\.(?:exe|dll|sys|msi|com|scr|ocx|so(?:\.\d+)*|dylib|bundle|elf|wasm|bin|appimage)$/i;
const binaryHeaders = [
  "7f454c46",
  "feedface",
  "cefaedfe",
  "feedfacf",
  "cffaedfe",
  "cafebabe",
  "bebafeca",
  "cafebabf",
  "bfbafeca",
  "0061736d",
  "504b0304",
  "504b0506",
  "255044462d",
].map((hex) => Buffer.from(hex, "hex"));

/**
 * Decodes UTF-8 bytes and rejects invalid encoding or disallowed control characters.
 * If more bytes follow, leaves any incomplete final character out of this chunk
 * so the next read can start at that character.
 */
export function decodeText(bytes: Buffer, more: boolean) {
  const text = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(bytes, { stream: more });
  if (/[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/.test(text))
    throw new Error("File not allowed");
  return text;
}
// Reject path segments with likely sensitive names, ignoring letter case.
// This checks names only, not the contents of the file.
const privateName = /secret|password|credential|private|token|key/i;

// Checks that the target is strictly inside the approved root, not the root itself.
// Compares paths only; it does not open files or resolve symbolic links.
function inside(root: string, target: string) {
  const suffix = relative(root, target);
  return (
    !!suffix &&
    suffix !== ".." &&
    !suffix.startsWith(".." + sep) &&
    !isAbsolute(suffix)
  );
}

// Use portable path rules so a request has the same meaning on every supported OS.
const reservedWindowsName =
  /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?$/i;

// Compares filesystem and file IDs to detect a replacement at the same path.
// A zero file ID cannot establish identity.
function sameEntry(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}

// Requires a regular file with one hard link and, on Unix, no execute permissions.
// The file contents are checked separately.
function checkRegularTextCandidate(stat: BigIntStats) {
  if (
    !stat.isFile() ||
    stat.nlink !== 1n ||
    (process.platform !== "win32" && (stat.mode & 0o111n) !== 0n)
  )
    throw new Error("File not allowed");
}

/**
 * Walks the path under the approved root, rejecting symbolic links, junctions,
 * and intermediate entries that are not directories.
 * Confirms the resolved path stays inside the root and returns its path and
 * metadata without reading the file contents.
 */
async function checkedTarget(root: string, segments: string[]) {
  let target = root;
  for (const [index, segment] of segments.entries()) {
    target = resolve(target, segment);
    const info = await lstat(target, { bigint: true });
    if (
      info.isSymbolicLink() ||
      (index < segments.length - 1 && !info.isDirectory())
    )
      throw new Error("File not allowed");
  }
  const real = await realpath(target);
  if (
    !inside(root, real) ||
    relative(target, real) !== "" ||
    isProtectedDevicePath(real)
  )
    throw new Error("File not allowed");
  return { path: real, stat: await lstat(real, { bigint: true }) };
}

/**
 * Reads one UTF-8 chunk at the requested byte offset from the folder the user approved.
 * Checks the path and opened file identity, and rejects executable or unsupported data.
 * Returns at most 32 KiB of text and the next byte offset, or null at the end of the file.
 * Always closes the file. It does not modify files or send anything over the network.
 */
export async function readApprovedFile(
  root: string,
  requested: string,
  offset = 0,
  chunkBytes = maxChunkBytes,
) {
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > Number.MAX_SAFE_INTEGER - maxChunkBytes ||
    !Number.isSafeInteger(chunkBytes) ||
    chunkBytes < 4 ||
    chunkBytes > maxChunkBytes
  )
    throw new Error("Invalid read range");
  return withApprovedTextFile(root, requested, async (handle, size) => {
    if (BigInt(offset) > size) throw new Error("File not allowed");
    const bytes = Buffer.alloc(chunkBytes + 1);
    let filled = 0;
    while (filled < bytes.length) {
      const { bytesRead } = await handle.read(
        bytes,
        filled,
        bytes.length - filled,
        offset + filled,
      );
      if (!bytesRead) break;
      filled += bytesRead;
    }
    const more = filled > chunkBytes;
    const text = decodeText(
      bytes.subarray(0, Math.min(filled, chunkBytes)),
      more,
    );
    return { text, nextOffset: more ? offset + Buffer.byteLength(text) : null };
  });
}

// Share the same path, file identity, and header checks with project line reads.
export async function withApprovedTextFile<T>(
  root: string,
  requested: string,
  read: (handle: Awaited<ReturnType<typeof open>>, size: bigint) => Promise<T>,
): Promise<T> {
  const segments = requested.split("/");
  if (
    !requested ||
    requested.length > 240 ||
    /[\\:\x00-\x1f]/.test(requested) ||
    segments.some(
      (part) =>
        !part ||
        part.startsWith(".") ||
        /[ .]$/.test(part) ||
        /[<>|?*"]/.test(part) ||
        reservedWindowsName.test(part) ||
        privateName.test(part),
    ) ||
    executableTypes.test(requested)
  )
    throw new Error("File not allowed");
  if (
    !isAbsolute(root) ||
    (process.platform === "win32" && root.startsWith("\\\\"))
  )
    throw new Error("File not allowed");
  const canonicalRoot = await realpath(root);
  const rootStat = await lstat(canonicalRoot, { bigint: true });
  if (!rootStat.isDirectory()) throw new Error("File not allowed");
  const target = await checkedTarget(canonicalRoot, segments);
  checkRegularTextCandidate(target.stat);
  // Windows does not support POSIX open flags. All platforms verify the opened file identity.
  const flags =
    process.platform === "win32"
      ? constants.O_RDONLY
      : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const handle = await open(target.path, flags);
  try {
    const stat = await handle.stat({ bigint: true });
    checkRegularTextCandidate(stat);
    async function verifyOpenedPath() {
      const currentRoot = await realpath(root);
      if (
        relative(canonicalRoot, currentRoot) !== "" ||
        !sameEntry(rootStat, await lstat(currentRoot, { bigint: true }))
      )
        throw new Error("File not allowed");
      const current = await checkedTarget(canonicalRoot, segments);
      if (!sameEntry(target.stat, stat) || !sameEntry(current.stat, stat))
        throw new Error("File not allowed");
      checkRegularTextCandidate(current.stat);
      if (process.platform === "linux") {
        const actual = await realpath("/proc/self/fd/" + handle.fd);
        if (!inside(canonicalRoot, actual) || actual !== current.path)
          throw new Error("File not allowed");
      }
    }
    await verifyOpenedPath();
    // Check the header even on continuation requests.
    const header = Buffer.alloc(4096);
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    const prefix = header.subarray(0, bytesRead);
    if (
      binaryHeaders.some((signature) =>
        prefix.subarray(0, signature.length).equals(signature),
      )
    )
      throw new Error("File not allowed");
    decodeText(prefix, BigInt(bytesRead) < stat.size);
    const result = await read(handle, stat.size);
    await verifyOpenedPath();
    return result;
  } finally {
    await handle.close();
  }
}

type Stage =
  | "received"
  | "read"
  | "unavailable"
  | "sent"
  | "not_sent"
  | "unconfirmed";
const fileJobLabels: Record<Stage, string> = {
  received: "Request received from ChatGPT via the hub",
  read: "File read",
  unavailable: "File unavailable",
  sent: "Result accepted by the hub for ChatGPT",
  not_sent: "Result not sent",
  unconfirmed: "Hub did not confirm receipt of result",
};

// Keep tool-specific messages with the file reader.
export function fileJobLog(
  stage: Stage,
  job: { id: string; path: string },
  bytes?: number,
  elapsedMs?: number,
  at?: Date,
) {
  return formatJobLog(
    "read_file",
    fileJobLabels[stage],
    job.id,
    "file",
    job.path,
    bytes,
    elapsedMs,
    at,
  );
}

// Keep file input validation, execution, and logging with the file operation.
export const readFileDeviceJob: DeviceJobHandler = {
  name: "read_file",
  enabled: ({ workFolder }) => !!workFolder,
  async run(job, { workFolder, log }) {
    const input = job.operation.input;
    if (
      !workFolder ||
      !input ||
      typeof input !== "object" ||
      !("path" in input) ||
      typeof input.path !== "string" ||
      !("offset" in input) ||
      typeof input.offset !== "number" ||
      !("chunkBytes" in input) ||
      typeof input.chunkBytes !== "number"
    )
      return undefined;
    const file = { id: job.id, path: input.path };
    const started = Date.now();
    log(fileJobLog("received", file));
    let result:
      | { text: string; nextOffset: number | null }
      | { error: "file_unavailable" };
    try {
      result = await readApprovedFile(
        workFolder,
        file.path,
        input.offset,
        input.chunkBytes,
      );
    } catch {
      result = { error: "file_unavailable" };
    }
    log(
      "text" in result
        ? fileJobLog(
            "read",
            file,
            Buffer.byteLength(result.text),
            Date.now() - started,
          )
        : fileJobLog("unavailable", file, undefined, Date.now() - started),
    );
    return { result, delivery: (stage) => log(fileJobLog(stage, file)) };
  },
};
