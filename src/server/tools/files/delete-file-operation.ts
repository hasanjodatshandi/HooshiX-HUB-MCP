import {
  deleteFileErrors,
  type DeleteFileResult,
} from "../../../extension/delete-file-rules.cjs";
import type { DeviceOperation } from "../../device-jobs.js";

const errors: ReadonlySet<string> = new Set(deleteFileErrors);

/** Sends one permanent delete request without recording its path in SQLite. */
export function deleteFileOperation(
  path: string,
  expiresAt: number,
): DeviceOperation<DeleteFileResult> {
  return {
    name: "delete_file",
    input: { path, expiresAt },
    journalInput: {},
    parseResult(raw) {
      if (!raw || typeof raw !== "object") return undefined;
      if (
        "error" in raw &&
        typeof raw.error === "string" &&
        errors.has(raw.error)
      )
        return { error: raw.error as (typeof deleteFileErrors)[number] };
      if ("deleted" in raw && raw.deleted === true) return { deleted: true };
      return undefined;
    },
  };
}
