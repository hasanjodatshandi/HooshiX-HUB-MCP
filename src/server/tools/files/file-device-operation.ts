import type { DeviceOperation } from "../../device-jobs.js";

export type FileResult =
  | { text: string; nextOffset: number | null }
  | { error: "file_unavailable" | "device_unavailable" };

// Keep the file-specific payload and result checks out of the device queue.
/**
 * Defines the device request for reading one file chunk: path, byte offset, and size.
 * Validates the returned text and continuation offset, or accepts a known file error.
 * It does not open files or dispatch jobs.
 */
export function readFileOperation(
  path: string,
  offset: number,
  chunkBytes: number,
): DeviceOperation<FileResult> {
  return {
    name: "read_file",
    input: { path, offset, chunkBytes },
    parseResult(raw: unknown) {
      if (!raw || typeof raw !== "object") return undefined;
      if ("error" in raw && raw.error === "file_unavailable")
        return { error: "file_unavailable" };
      if (
        !("text" in raw) ||
        typeof raw.text !== "string" ||
        !("nextOffset" in raw)
      )
        return undefined;
      const bytes = Buffer.byteLength(raw.text);
      if (bytes > chunkBytes || bytes > 32_768) return undefined;
      if (
        raw.nextOffset !== null &&
        (typeof raw.nextOffset !== "number" ||
          !Number.isSafeInteger(raw.nextOffset) ||
          bytes === 0 ||
          raw.nextOffset !== offset + bytes)
      )
        return undefined;
      return { text: raw.text, nextOffset: raw.nextOffset };
    },
  };
}
