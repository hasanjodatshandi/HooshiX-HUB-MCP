import type { DeviceOperation } from "../../device-jobs.js";

export type WriteFileResult =
  | { created: true; bytesWritten: number }
  | {
      error:
        | "invalid_input"
        | "file_exists"
        | "file_unavailable"
        | "unsupported_platform";
    };

export type TransferredWriteSource = "transfer" | "upload";

const errors = new Set([
  "invalid_input",
  "file_exists",
  "file_unavailable",
  "unsupported_platform",
]);

/** Validates the device's reply without keeping file contents in the job database. */
export function writeFileOperation(
  path: string,
  text: string,
  transferred?: TransferredWriteSource,
): DeviceOperation<WriteFileResult> {
  const expected = Buffer.byteLength(text);
  return {
    name: transferred ? "write_transferred_file" : "write_file",
    input: transferred ? { path, text, source: transferred } : { path, text },
    journalInput: {},
    parseResult(raw: unknown) {
      if (!raw || typeof raw !== "object") return undefined;
      if (
        "error" in raw &&
        typeof raw.error === "string" &&
        errors.has(raw.error)
      )
        return {
          error: raw.error as Extract<
            WriteFileResult,
            { error: string }
          >["error"],
        };
      if (
        "created" in raw &&
        raw.created === true &&
        "bytesWritten" in raw &&
        raw.bytesWritten === expected
      )
        return { created: true, bytesWritten: expected };
      return undefined;
    },
  };
}
