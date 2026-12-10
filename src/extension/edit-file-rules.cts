import { parseWriteFileInput } from "./write-file-rules.cjs";
import type { InsertionPosition } from "./edit-file-position.cjs";

export const MAX_EDIT_FILE_BYTES = 1024 * 1024;
export const editFileErrors = [
  "invalid_input",
  "invalid_position",
  "file_unavailable",
  "file_changed",
  "no_match",
  "multiple_matches",
  "file_too_large_or_invalid",
  "file_has_unsaved_changes",
  "unsupported_platform",
] as const;
export type EditFileResult =
  | { edited: true; bytesInserted: number }
  | { error: (typeof editFileErrors)[number] };

/** Applies the same path, size, and text rules on the hub and on the device. */
export function parseEditFileInput(raw: unknown) {
  const write = parseWriteFileInput(raw);
  if (
    !write ||
    !write.bytes ||
    !raw ||
    typeof raw !== "object" ||
    !("position" in raw)
  )
    return undefined;
  const p = raw.position;
  if (!p || typeof p !== "object" || !("at" in p)) return undefined;
  let position: InsertionPosition;
  if (p.at === "start" || p.at === "end") {
    if (Object.keys(p).length !== 1) return undefined;
    position = { at: p.at };
  } else if (
    p.at === "position" &&
    "line" in p &&
    "column" in p &&
    Object.keys(p).length === 3 &&
    typeof p.line === "number" &&
    Number.isSafeInteger(p.line) &&
    p.line > 0 &&
    typeof p.column === "number" &&
    Number.isSafeInteger(p.column) &&
    p.column > 0
  ) {
    position = { at: "position", line: p.line, column: p.column };
  } else return undefined;
  return { ...write, position };
}
export type EditFileInput = NonNullable<ReturnType<typeof parseEditFileInput>>;
