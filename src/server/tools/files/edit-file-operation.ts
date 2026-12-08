import {
  editFileErrors,
  type EditFileInput,
  type EditFileResult,
} from "../../../extension/edit-file-rules.cjs";
import type { DeviceOperation } from "../../device-jobs.js";

const errors: ReadonlySet<string> = new Set(editFileErrors);

/** Sends a validated edit without persisting its path or contents in the job journal. */
export function editFileOperation(
  input: EditFileInput,
): DeviceOperation<EditFileResult> {
  const { path, text, position, bytes } = input;
  return {
    name: "edit_file",
    input: { path, text, position },
    journalInput: {},
    parseResult(raw) {
      if (!raw || typeof raw !== "object") return undefined;
      if (
        "error" in raw &&
        typeof raw.error === "string" &&
        errors.has(raw.error)
      )
        return { error: raw.error as (typeof editFileErrors)[number] };
      if (
        "edited" in raw &&
        raw.edited === true &&
        "bytesInserted" in raw &&
        raw.bytesInserted === bytes
      )
        return { edited: true, bytesInserted: bytes };
      return undefined;
    },
  };
}
