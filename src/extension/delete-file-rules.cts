import { parseWriteFileInput } from "./write-file-rules.cjs";

export const deleteFileErrors = [
  "invalid_input",
  "file_unavailable",
  "file_changed",
  "file_has_unsaved_changes",
  "request_expired",
  "unsupported_platform",
] as const;
export type DeleteFileResult =
  | { deleted: true }
  | { error: (typeof deleteFileErrors)[number] };

/** Allows one safe relative file path, never a pattern or a recursive request. */
export function parseDeleteFileInput(raw: unknown) {
  if (
    !raw ||
    typeof raw !== "object" ||
    !("path" in raw) ||
    Object.keys(raw).length !== 1
  )
    return undefined;
  return parseWriteFileInput({ path: raw.path, text: "" });
}
